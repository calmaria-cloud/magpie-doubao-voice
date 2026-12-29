import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { check, deadline, diagnosis, Fault, httpFault, TTS, TTS_2, TTS_2_ICL } from './common.mjs'

const endpoint = 'https://voice.cn-beijing.volces.com/api/v3/text-to-speech/'
const legacyEndpoint = 'https://openspeech.bytedance.com/api/v3/tts/unidirectional'
const defaultVoice = 'multi_female_tuanzi_v3_uranus_bigtts'
const defaultLegacyVoice = 'zh_female_vv_uranus_bigtts'
const formats = new Map([
  ['mp3', ['mp3', 'audio/mpeg']],
  ['pcm', ['pcm', 'audio/pcm']],
  ['opus', ['ogg_opus', 'audio/ogg']],
  ['wav', ['pcm', 'audio/wav']]
])

export function options(data) {
  check([TTS, TTS_2, TTS_2_ICL].includes(data?.model), 'Select a supported Doubao Voice TTS model.')
  check(typeof data.input === 'string' && data.input.trim() && [...data.input].length <= 10000,
    'Provide 1–10000 characters in input.')
  const legacy = data.model !== TTS
  const voice = data.voice || (legacy ? defaultLegacyVoice : defaultVoice)
  if (data.model === TTS_2_ICL) check(data.voice, 'A cloned voice ID is required for doubao-seed-icl-2.0.')
  check(typeof voice === 'string' && /^[a-zA-Z0-9_-]{1,256}$/.test(voice), 'Use a Doubao Voice ID.')
  check(legacy ? !/_v3_.*bigtts$/.test(voice) : !/^[a-z]{2}_.+_uranus_bigtts$/.test(voice) || voice.includes('_v3_'),
    'Voice ID does not match this TTS version.')
  const type = data.response_format ?? 'mp3'
  check(formats.has(type), 'Choose mp3, pcm, opus or wav.')
  check(!data.stream_format || data.stream_format === 'audio', 'Only stream_format=audio is supported.')
  const [format, mime] = formats.get(type)
  const rate = data.sample_rate ?? (type === 'opus' ? 48000 : 24000)
  check((type === 'opus' ? [48000] : [8000, 16000, 22050, 24000, 32000, 44100, 48000]).includes(rate),
    'Invalid sample_rate for this format.')
  const speed = data.speed ?? 1
  check(Number.isFinite(speed) && speed >= 0.5 && speed <= 2, 'speed must be between 0.5 and 2.')
  const volume = data.volume ?? 1, pitch = data.pitch ?? 0
  check(Number.isFinite(volume) && volume >= 0.5 && volume <= 2, 'volume must be between 0.5 and 2.')
  check(Number.isInteger(pitch) && Math.abs(pitch) <= 12, 'pitch must be an integer from -12 to 12.')
  const directions = [data.emotion, data.style, data.instructions].filter(x => x != null)
  check(directions.every(x => typeof x === 'string' && x.length <= 1000), 'Invalid expression instructions.')
  const instruction = directions.map(x => x.trim()).filter(Boolean).join('，')
  const body = legacy
    ? { req_params: { text: data.input, speaker: voice,
        audio_params: { format, sample_rate: rate, speech_rate: Math.round((speed - 1) * 100),
          loudness_rate: Math.round((volume - 1) * 100) } } }
    : { model_id: TTS, text: data.input, voice_settings: { speed, pitch, volume },
        output_format: { format, sample_rate: rate },
        enable_inline_tag: data.enable_inline_tag === true }
  if (legacy && (pitch || instruction)) body.req_params.additions = JSON.stringify({
    ...(pitch ? { post_process: { pitch } } : {}), ...(instruction ? { context_texts: [instruction] } : {})
  })
  if (!legacy && instruction) body.voice_settings.instructions = [instruction]
  if (data.language_code) {
    check(typeof data.language_code === 'string' && /^[a-zA-Z0-9-]{1,50}$/.test(data.language_code), 'Invalid language_code.')
    if (legacy) body.req_params.language = data.language_code
    else body.language_code = data.language_code
  }
  return { voice, mime, body, type, rate, legacy, resource: data.model === TTS_2_ICL ? 'seed-icl-2.0' : 'seed-tts-2.0' }
}

function invalid() {
  return new Fault(502, 'Incomplete or invalid Doubao Voice audio stream.')
}

// HTTP chunks can end anywhere in a line, including inside a UTF-8 sequence.
async function* lines(stream) {
  const reader = stream.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let pending = ''
  try {
    while (true) {
      const { value, done } = await reader.read()
      pending += decoder.decode(value, { stream: !done })
      const rows = pending.split('\n')
      pending = done ? '' : rows.pop()
      if (pending.length > 4 * 1024 * 1024) throw invalid()
      for (const line of rows) {
        if (line.length > 4 * 1024 * 1024) throw invalid()
        if (line.trim()) yield JSON.parse(line)
      }
      if (done) return
    }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

async function* frames(stream, pcm) {
  let ready = false
  let total = 0
  for await (const row of lines(stream)) {
    if (row.event === 'ready' && !ready) {
      ready = true
    } else if (ready && row.event === 'audio') {
      if (typeof row.audio !== 'string' || !row.audio.length) throw invalid()
      const bytes = Buffer.from(row.audio, 'base64')
      if (bytes.toString('base64') !== row.audio || (pcm && bytes.length % 2)) throw invalid()
      total += bytes.length
      if (total > 64 * 1024 * 1024) throw invalid()
      yield bytes
    } else if (row.event === 'error') {
      throw diagnosis(502, row.error?.code ?? row.code)
    } else if (ready && row.event === 'alignment') {
      continue
    } else if (ready && total && row.event === 'final' && row.is_final !== false &&
               row.reason === 'TTS_STREAM_FINAL_REASON_CLOSED') {
      return
    } else {
      throw invalid()
    }
  }
  throw invalid()
}

async function* legacyFrames(stream, pcm) {
  let total = 0
  for await (const row of lines(stream)) {
    if (row.code === 0 && typeof row.data === 'string' && row.data) {
      const bytes = Buffer.from(row.data, 'base64')
      if (bytes.toString('base64') !== row.data || (pcm && bytes.length % 2)) throw invalid()
      total += bytes.length
      if (total > 64 * 1024 * 1024) throw invalid()
      yield bytes
    } else if (row.code === 0 && row.sentence != null && !row.data) {
      // The service may send a metadata-only sentence boundary before the
      // terminal message, even when subtitles were not requested.
      continue
    } else if (row.code === 20000000) {
      if (!total) throw invalid()
      return
    } else if (typeof row.code === 'number' && row.code > 0) {
      throw diagnosis(502, row.code)
    } else throw invalid()
  }
  if (total) return
  throw invalid()
}

export function wav(pcm, rate) {
  const buf = Buffer.alloc(44)
  buf.write('RIFF')
  buf.writeUInt32LE(36 + pcm.length, 4)
  buf.write('WAVEfmt ', 8)
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(rate, 24)
  buf.writeUInt32LE(rate * 2, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36)
  buf.writeUInt32LE(pcm.length, 40)
  return Buffer.concat([buf, pcm])
}

export async function synthesize(req, key, fetchImpl = globalThis.fetch, monitor) {
  const data = await req.json().catch(() => null)
  const { voice, body, mime, type, rate, legacy, resource } = options(data)
  await monitor?.start(data.model, data.input, voice)
  const guard = deadline(req.signal, 120000)
  const headers = { 'Content-Type': mime, 'Cache-Control': 'no-store' }
  let handedOff = false
  try {
    const upstream = await fetchImpl(legacy ? legacyEndpoint : endpoint + voice + '/streaming', {
      method: 'POST', redirect: 'error', signal: guard.signal,
      headers: legacy
        ? { 'Content-Type': 'application/json', 'X-Api-Key': key, 'X-Api-Resource-Id': resource,
            'X-Api-Request-Id': randomUUID() }
        : { 'Content-Type': 'application/json', 'X-Api-Key': key, 'X-Request-Id': randomUUID() },
      body: JSON.stringify(body)
    })
    if (!upstream.ok) throw await httpFault(upstream)
    const pcm = legacy ? body.req_params.audio_params.format === 'pcm' : body.output_format.format === 'pcm'
    const chunks = legacy ? legacyFrames(upstream.body, pcm) : frames(upstream.body, pcm)
    if (type === 'wav') {
      const parts = []
      for await (const block of chunks) {
        if (!parts.length) monitor?.first()
        parts.push(block)
      }
      monitor?.finish('ok')
      return new Response(wav(Buffer.concat(parts), rate), { headers })
    }
    // Wait only for the first audio frame so an initial error can still be an HTTP error.
    const first = await chunks.next()
    monitor?.first()
    const stream = new ReadableStream({
      start(controller) { controller.enqueue(first.value) },
      async pull(controller) {
        try {
          const part = await chunks.next()
          if (part.done) {
            monitor?.finish('ok')
            guard.close()
            controller.close()
          } else controller.enqueue(part.value)
        } catch (e) {
          monitor?.finish(e instanceof Fault ? e.code : 'stream_error')
          guard.close()
          controller.error(invalid())
        }
      },
      async cancel() {
        monitor?.finish('cancelled')
        guard.close()
        await chunks.return().catch(() => {})
      }
    })
    const response = new Response(stream, { headers })
    handedOff = true
    return response
  } finally {
    if (!handedOff) guard.close()
  }
}
