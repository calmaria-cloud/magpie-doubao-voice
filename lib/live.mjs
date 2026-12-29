import { randomUUID } from 'node:crypto'
import { gunzipSync } from 'node:zlib'
import { setTimeout as sleep } from 'node:timers/promises'
import { decode, packet, resources } from './asr.mjs'
import { check, ASR, TTS, TTS_2, TTS_2_ICL, deadline, diagnosis, Fault, recognitionOptions } from './common.mjs'
import { options } from './tts.mjs'
import { monitor, protectedMode, settings } from './activity.mjs'

const ws = 'wss://openspeech.bytedance.com/api/v3/'
const number = n => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b }
const field = b => Buffer.concat([number(b.length), b])
export function frame(event, session, data = {}) {
  const audio = Buffer.isBuffer(data)
  const body = audio ? data : Buffer.from(JSON.stringify(data))
  const header = Buffer.from([0x11, audio ? 0x24 : 0x14, audio ? 0 : 0x10, 0])
  return Buffer.concat([header, number(event), ...(session ? [field(Buffer.from(session))] : []), field(body)])
}

function invalid() { return new Fault(502, 'Invalid speech session frame.') }
export function parseFrame(data) {
  const b = Buffer.from(data)
  if (b.length < 8 || b.length > 8388608 || b[0] !== 0x11) throw invalid()
  const type = b[1] >> 4, flags = b[1] & 15
  if (type === 15) throw diagnosis(502, b.readUInt32BE(4))
  if (!(flags & 4) || ![9, 11].includes(type)) throw invalid()
  let pos = flags & 1 ? 8 : 4
  function int() {
    if (pos + 4 > b.length) throw invalid()
    pos += 4
    return b.readUInt32BE(pos - 4)
  }
  function take(n) {
    if (n > b.length - pos) throw invalid()
    pos += n
    return b.subarray(pos - n, pos)
  }
  const event = int()
  let sid = ''
  const first = int()
  const hasId = event >= 100 || first !== b.length - pos
  if (hasId) sid = take(first).toString()
  let payload = take(hasId ? int() : first)
  if (pos !== b.length) throw invalid()
  if ((b[2] & 15) === 1) payload = gunzipSync(payload, { maxOutputLength: 8388608 })
  if (event === 352) return { event, sid, audio: payload }
  return { event, sid, body: payload.length ? JSON.parse(payload.toString()) : {} }
}

export async function socketFactory() {
  // Node's built-in WebSocket does not pass custom authentication headers.
  if (globalThis.Bun) return (url, opts) => new WebSocket(url, opts)
  let lib
  try { lib = await import('ws') }
  catch { throw new Fault(503, 'Use Bun or install ws@8 alongside the companion for WebSocket support.') }
  return (url, opts) => new lib.WebSocket(url, { ...opts, followRedirects: false, maxPayload: 8388608 })
}

// Keep reading server messages while stdin/LLM output is still arriving.
function inbox(socket, signal) {
  const queue = []
  let wake, error, size = 0
  const fail = e => { error ??= e; wake?.() }
  function add(value, length = 0) {
    size += length
    if (queue.length >= 256 || size > 16777216) return fail(new Fault(503, 'Speech consumer too slow.'))
    queue.push({ value, length })
    wake?.()
  }
  const abort = () => fail(new Fault(504, 'Speech session cancelled or timed out.'))
  signal.addEventListener('abort', abort, { once: true })
  if (signal.aborted) abort()
  socket.binaryType = 'arraybuffer'
  socket.onopen = () => add(null)
  socket.onmessage = e => add(e.data, e.data?.byteLength ?? e.data?.length ?? 0)
  socket.onclose = socket.onerror = () => fail(new Fault(502, 'Speech socket closed before completion.'))
  return {
    fail,
    async next() {
      while (!queue.length && !error) await new Promise(resolve => { wake = resolve })
      if (!queue.length || signal.aborted) throw error
      const item = queue.shift()
      size -= item.length
      return item.value
    }
  }
}

async function* audioPackets(source, length) {
  let rest = Buffer.alloc(0)
  for await (const part of source) {
    const buf = Buffer.concat([rest, Buffer.from(part)])
    let pos = 0
    while (pos + length <= buf.length) {
      yield buf.subarray(pos, pos + length)
      pos += length
    }
    rest = buf.subarray(pos)
  }
  check(rest.length % 2 === 0, 'Use 16-bit little-endian PCM.')
  if (rest.length) yield rest
}

// An asynchronous iterable in, an asynchronous iterable out. No listening port,
// automatic microphone access, audio files or conversation logging.
export async function* live(kind, input, config = {}) {
  check(['tts', 'asr', 'dialog'].includes(kind), 'Use tts, asr or dialog.')
  const prefs = settings()
  if (protectedMode(prefs)) throw new Fault(403, 'Unbounded streams are disabled under spending protection.', 'budget')
  const { key, appId, accessToken, signal = new AbortController().signal } = config
  const credential = v => typeof v === 'string' && /^[!-~]{1,8192}$/.test(v)
  const dialog = kind === 'dialog', asr = kind === 'asr', tts = kind === 'tts'
  const continuous = dialog && config.continuous === true
  check(dialog ? credential(appId) && credential(accessToken) : credential(key), 'Check speech session credentials.')
  const model = dialog ? 'doubao-realtime-dialog' : config.model ?? (asr ? ASR : TTS)
  const modern = tts && model === TTS
  const id = randomUUID(), connectId = randomUUID()
  let url, start, headers
  if (dialog) {
    url = ws + 'realtime/dialogue'
    // Public protocol constant from the dialogue handshake specification.
    headers = { 'X-Api-App-ID': appId, 'X-Api-Access-Key': accessToken, 'X-Api-App-Key': 'PlgvMymc7f3tQnJ6',
      'X-Api-Resource-Id': 'volc.speech.dialog', 'X-Api-Connect-Id': connectId }
    start = { dialog: { extra: { input_mod: continuous ? 'keep_alive' : 'push_to_talk',
      model: '1.2.1.1', enable_music: false } },
      tts: { audio_config: { channel: 1, format: 'pcm_s16le', sample_rate: 24000 } } }
    if (config.voice) start.tts.speaker = config.voice
    if (config.instructions) start.dialog.system_role = config.instructions
  } else if (asr) {
    check(Object.hasOwn(resources, model), 'Select a streaming recognition model.')
    url = ws + 'sauc/bigmodel_async'
    headers = { 'X-Api-Key': key, 'X-Api-Resource-Id': resources[model], 'X-Api-Connect-Id': connectId }
    const audio = { format: 'pcm', rate: 16000, channel: 1, bits: 16 }
    if (config.language) audio.language = config.language
    start = { user: { uid: 'magpie' }, audio,
      request: recognitionOptions([...prefs.hotwords, ...(config.words ?? [])], true, config.speakers) }
  } else {
    check([TTS, TTS_2, TTS_2_ICL].includes(model), 'Select a speech model.')
    const { body, resource, voice } = options({ ...config, model, input: 'init', response_format: 'pcm' })
    if (modern) {
      url = 'wss://voice.cn-beijing.volces.com/api/v3/text-to-speech/' + voice + '/streaming-input'
      headers = { 'X-Api-Key': key, 'X-Request-Id': connectId }
      delete body.text
      start = { event: 'init', ...body }
    } else {
      url = ws + 'tts/bidirection'
      headers = { 'X-Api-Key': key, 'X-Api-Resource-Id': resource, 'X-Api-Connect-Id': connectId }
      delete body.req_params.text
      start = { user: { uid: 'magpie' }, namespace: 'BidirectionalTTS', event: 100, ...body }
    }
  }
  const create = config.connect ?? await socketFactory()
  const tracker = monitor({ key: dialog ? appId : key }, prefs, signal)
  await tracker.start(model, tts ? '' : null)
  const guard = deadline(signal, config.timeout ?? 600000)
  let socket, outcome = 'cancelled', size = 0, generated = false
  try {
    if (guard.signal.aborted) throw new Fault(499, 'Request cancelled.')
    socket = create(url, { headers })
    const inboxQueue = inbox(socket, guard.signal)
    const receive = inboxQueue.next
    const send = data => {
      if (guard.signal.aborted) throw new Fault(499, 'Session closed.')
      socket.send(data)
    }
    const json = value => send(JSON.stringify(value))
    const wait = async () => {
      while (socket.bufferedAmount > 512000) await sleep(10, undefined, { signal: guard.signal })
    }
    const event = async () => {
      const r = parseFrame(await receive())
      if (r.event >= 100 && r.sid !== id) throw invalid()
      if ([51, 151, 153, 599].includes(r.event)) throw diagnosis(502, r.body?.status_code)
      return r
    }
    const line = async () => {
      const raw = await receive()
      const msg = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw).toString())
      if (msg.event === 'error') throw diagnosis(502, msg.error?.code ?? msg.code)
      return msg
    }
    if (await receive() !== null) throw invalid()
    if (asr) send(packet(0x10, JSON.stringify(start)))
    else if (modern) {
      json(start)
      if ((await line()).event !== 'ready') throw invalid()
    } else {
      send(frame(1))
      if ((await event()).event !== 50) throw invalid()
      send(frame(100, id, start))
      if ((await event()).event !== 150) throw invalid()
    }

    async function upload() {
      if (tts) {
        for await (const text of input) {
          await wait()
          check(typeof text === 'string', 'Supply an iterable of text fragments.')
          if (!text) continue
          size += Array.from(text).reduce((n, c) => n + (modern && /\p{Script=Han}/u.test(c) ? 2 : 1), 0)
          if (modern) json({ event: 'text', content: text })
          else send(frame(200, id, { event: 200, namespace: 'BidirectionalTTS', req_params: { text } }))
        }
        check(size, 'Provide nonempty text.')
        if (modern) json({ event: 'close' })
        else send(frame(102, id))
      } else {
        const length = asr ? 6400 : 640
        let last = 0
        for await (const pcm of audioPackets(input, length)) {
          await wait()
          const delay = last + length / 32 - performance.now()
          if (last && delay > 0) await sleep(delay, undefined, { signal: guard.signal })
          last = performance.now()
          size += pcm.length
          send(asr ? packet(0x20, pcm) : frame(200, id, pcm))
        }
        check(size, 'Provide nonempty PCM.')
        send(asr ? packet(0x22, Buffer.alloc(0)) : frame(continuous ? 102 : 400, id))
      }
    }
    upload().catch(inboxQueue.fail)
    for (;;) {
      if (asr) {
        const data = decode(await receive())
        if (!data) continue
        tracker.first()
        yield data
        if (data.final) break
      } else if (modern) {
        const m = await line()
        if (m.event === 'audio') {
          const audio = Buffer.from(m.audio, 'base64')
          if (!audio.length || audio.length % 2 || audio.toString('base64') !== m.audio) throw invalid()
          tracker.first()
          generated = true
          yield { audio }
        } else if (m.event === 'final' && m.reason === 'TTS_STREAM_FINAL_REASON_CLOSED') break
        else if (m.event === 'alignment') yield { alignment: m }
      } else {
        const { event: code, body, audio } = await event()
        if (audio?.length) {
          generated = true
          tracker.first()
          yield { audio }
        } else if (continuous && code === 359) {
          yield { event: code, body }
        } else if (dialog && code === 359) {
          send(frame(102, id))
          break
        } else if (code === 152) break
        else if ([154, 350, 351, 450, 451, 459, 550, 559].includes(code)) yield { event: code, body }
      }
    }
    if (tts && !generated) throw invalid()
    if (!modern && !asr) send(frame(2))
    outcome = 'ok'
  } catch (e) {
    outcome = e instanceof Fault ? e.code : 'stream_error'
    throw e instanceof Fault ? e : new Fault(502, 'Speech stream interrupted.', outcome)
  } finally {
    guard.close()
    try { socket?.close() } catch {}
    tracker.finish(outcome, tts ? size : size / 32000)
  }
}
