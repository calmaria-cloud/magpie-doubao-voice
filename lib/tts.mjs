import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { check, deadline, Fault, TTS } from './common.mjs'

const endpoint = 'https://voice.cn-beijing.volces.com/api/v3/text-to-speech/'
const defaultVoice = 'multi_female_tuanzi_v3_uranus_bigtts'
const formats = new Map([
  ['mp3', ['mp3', 'audio/mpeg']],
  ['pcm', ['pcm', 'audio/pcm']],
  ['opus', ['ogg_opus', 'audio/ogg']],
  ['wav', ['pcm', 'audio/wav']]
])

function options(data) {
  check(data?.model === TTS, 'Select doubao-seed-tts-3.0.')
  check(typeof data.input === 'string' && data.input.trim() && [...data.input].length <= 10000,
    'Provide 1–10000 characters in input.')
  const voice = data.voice || defaultVoice
  check(typeof voice === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(voice), 'Use a Doubao Voice 3.0 voice ID.')
  const type = data.response_format ?? 'mp3'
  check(formats.has(type), 'Choose mp3, pcm, opus or wav.')
  check(!data.stream_format || data.stream_format === 'audio', 'Only stream_format=audio is supported.')
  const [format, mime] = formats.get(type)
  const rate = data.sample_rate ?? (type === 'opus' ? 48000 : 24000)
  check((type === 'opus' ? [48000] : [8000, 16000, 22050, 24000, 32000, 44100, 48000]).includes(rate),
    'Invalid sample_rate for this format.')
  const speed = data.speed ?? 1
  check(Number.isFinite(speed) && speed >= 0.5 && speed <= 2, 'speed must be between 0.5 and 2.')
  const body = {
    model_id: TTS, text: data.input, speed,
    output_format: { format, sample_rate: rate },
    enable_inline_tag: data.enable_inline_tag === true
  }
  if (data.instructions != null) {
    check(typeof data.instructions === 'string', 'instructions must be a string.')
    if (data.instructions.trim()) body.instructions = [data.instructions]
  }
  if (data.language_code) {
    check(typeof data.language_code === 'string' && /^[a-zA-Z0-9-]{1,50}$/.test(data.language_code), 'Invalid language_code.')
    body.language_code = data.language_code
  }
  return { voice, mime, body, type, rate }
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

function wav(pcm, rate) {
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

export async function synthesize(req, key, fetchImpl = globalThis.fetch) {
  const data = await req.json().catch(() => null)
  const { voice, body, mime, type, rate } = options(data)
  const guard = deadline(req.signal, 120000)
  const headers = { 'Content-Type': mime, 'Cache-Control': 'no-store' }
  let handedOff = false
  try {
    const upstream = await fetchImpl(endpoint + voice + '/streaming', {
      method: 'POST', redirect: 'error', signal: guard.signal,
      headers: { 'Content-Type': 'application/json', 'X-Api-Key': key, 'X-Request-Id': randomUUID() },
      body: JSON.stringify(body)
    })
    if (!upstream.ok) {
      await upstream.body?.cancel().catch(() => {})
      throw new Fault(upstream.status, 'Doubao Voice rejected synthesis. Check the key, voice and quota.')
    }
    const chunks = frames(upstream.body, body.output_format.format === 'pcm')
    if (type === 'wav') {
      const parts = []
      for await (const block of chunks) parts.push(block)
      return new Response(wav(Buffer.concat(parts), rate), { headers })
    }
    // Wait only for the first audio frame so an initial error can still be an HTTP error.
    const first = await chunks.next()
    const stream = new ReadableStream({
      start(controller) { controller.enqueue(first.value) },
      async pull(controller) {
        try {
          const part = await chunks.next()
          if (part.done) {
            guard.close()
            controller.close()
          } else controller.enqueue(part.value)
        } catch {
          guard.close()
          controller.error(invalid())
        }
      },
      async cancel() {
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
