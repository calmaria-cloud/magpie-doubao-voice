import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { gzipSync, gunzipSync } from 'node:zlib'
import { ASR, ASR_1, ASR_1_CONCURRENT, ASR_2_CONCURRENT, check, deadline, Fault } from './common.mjs'

const endpoint = 'wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_nostream'
const maxBytes = 60 * 32000
const wavError = 'Use 16 kHz mono, signed 16-bit little-endian PCM in WAV or a .pcm file.'
export const resources = Object.freeze({
  [ASR]: 'volc.seedasr.sauc.duration',
  [ASR_2_CONCURRENT]: 'volc.seedasr.sauc.concurrent',
  [ASR_1]: 'volc.bigasr.sauc.duration',
  [ASR_1_CONCURRENT]: 'volc.bigasr.sauc.concurrent'
})

export function readPCM(file, name) {
  const b = Buffer.from(file)
  let pcm
  if (/\.pcm$/i.test(name) && b.toString('ascii', 0, 4) !== 'RIFF') {
    pcm = b
  } else {
    check(b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WAVE' &&
      b.readUInt32LE(4) + 8 === b.length, wavError)
    let fmt = false
    for (let at = 12; at + 8 <= b.length;) {
      const tag = b.toString('ascii', at, at + 4)
      const n = b.readUInt32LE(at + 4)
      at += 8
      check(at + n <= b.length, wavError)
      if (tag === 'fmt ') {
        check(!fmt && n >= 16 && b.readUInt16LE(at) === 1 && b.readUInt16LE(at + 2) === 1 &&
          b.readUInt32LE(at + 4) === 16000 && b.readUInt16LE(at + 12) === 2 &&
          b.readUInt16LE(at + 14) === 16, wavError)
        fmt = true
      } else if (tag === 'data') {
        check(fmt && !pcm, wavError)
        pcm = b.subarray(at, at + n)
      }
      at += n + (n % 2)
    }
  }
  check(pcm && pcm.length > 0 && pcm.length <= maxBytes && !(pcm.length % 2),
    'Provide a nonempty recording of up to 60 seconds.')
  return pcm
}

export function packet(type, payload) {
  const data = gzipSync(payload, { level: 1 })
  const header = Buffer.from([0x11, type, type >= 0x90 ? 0x11 : (type === 0x10 ? 0x11 : 0x01), 0, 0, 0, 0, 0])
  header.writeUInt32BE(data.length, 4)
  return Buffer.concat([header, data])
}

export function result(raw) {
  const b = Buffer.from(raw)
  const bad = new Fault(502, 'Invalid Doubao Voice transcription response.')
  if (b.length < 8 || b.length > 1024 * 1024 || b[0] !== 0x11) throw bad
  if (b[1] >> 4 === 15) {
    throw new Fault(502, 'Doubao Voice ASR error ' + b.readUInt32BE(4) + '.')
  }
  if (b[1] < 0x90 || b[1] > 0x93 || ![0x10, 0x11].includes(b[2])) throw bad
  const offset = b[1] & 1 ? 8 : 4
  if (b.length < offset + 4 || b.readUInt32BE(offset) !== b.length - offset - 4) throw bad
  if (!(b[1] & 2)) return null
  const payload = b.subarray(offset + 4)
  const json = b[2] & 1 ? gunzipSync(payload, { maxOutputLength: 1024 * 1024 }) : payload
  const text = JSON.parse(json.toString('utf8'))?.result?.text
  if (typeof text !== 'string') throw bad
  return text
}

export function recognize(pcm, key, language, signal, connect = (url, opts) => new WebSocket(url, opts), resource = resources[ASR]) {
  return new Promise((resolve, reject) => {
    const headers = {
      'X-Api-Key': key, 'X-Api-Resource-Id': resource,
      'X-Api-Request-Id': randomUUID()
    }
    if (signal.aborted) return reject(new Fault(499, 'Request cancelled.'))
    const socket = connect(endpoint, { headers })
    let done = false
    function finish(err, text) {
      if (done) return
      done = true
      signal.removeEventListener('abort', abort)
      try { socket.close() } catch {}
      if (err) reject(err)
      else resolve(text)
    }
    const abort = () => finish(new Fault(504, 'Transcription timed out or was cancelled.'))
    const failed = () => finish(new Fault(502, 'Doubao Voice ASR connection failed. Check API key and quota.'))
    signal.addEventListener('abort', abort, { once: true })
    socket.binaryType = 'arraybuffer'
    socket.onerror = socket.onclose = failed
    socket.onmessage = event => {
      if (done) return
      try {
        const text = result(event.data)
        if (text !== null) finish(null, text)
      } catch (e) { finish(e) }
    }
    socket.onopen = () => {
      if (done) return
      try {
        const audio = { format: 'pcm', rate: 16000, bits: 16, channel: 1 }
        if (language) audio.language = language
        const config = {
          user: { uid: 'magpie' }, audio,
          request: { model_name: 'bigmodel', enable_itn: true, enable_punc: true }
        }
        socket.send(packet(0x10, JSON.stringify(config)))
        for (let i = 0; i < pcm.length; i += 6400) {
          const last = i + 6400 >= pcm.length
          socket.send(packet(last ? 0x22 : 0x20, pcm.subarray(i, i + 6400)))
        }
      } catch { failed() }
    }
  })
}

export async function transcribe(req, key) {
  const type = req.headers.get('content-type') ?? ''
  check(/^multipart\/form-data;/i.test(type), 'Send multipart/form-data with model and file.')
  const bytes = await req.arrayBuffer()
  check(bytes.byteLength <= maxBytes + 65536, 'Audio upload too large.')
  const form = await new Response(bytes, { headers: { 'Content-Type': type } }).formData().catch(() => null)
  const model = form?.get('model')
  check(typeof model === 'string' && resources[model], 'Select a supported Doubao Voice ASR model.')
  const file = form.get('file')
  check(file && typeof file.arrayBuffer === 'function' && form.getAll('file').length === 1, wavError)
  const fmt = form.get('response_format') || 'json'
  check(['json', 'text', 'verbose_json'].includes(fmt), 'Choose json, text or verbose_json.')
  const lang = form.get('language') || ''
  check(typeof lang === 'string' && (!lang || /^[a-z]{2,3}(-[a-zA-Z]{2,8})?$/.test(lang)), 'Invalid language.')
  const language = lang === 'zh' ? 'zh-CN' : lang === 'en' ? 'en-US' : lang
  const pcm = readPCM(await file.arrayBuffer(), file.name)
  const guard = deadline(req.signal, 30000)
  try {
    const text = await recognize(pcm, key, language, guard.signal, undefined, resources[model])
    const headers = { 'Cache-Control': 'no-store' }
    if (fmt === 'text') return new Response(text, { headers })
    return Response.json(fmt === 'verbose_json'
      ? { text, task: 'transcribe', duration: pcm.length / 32000, segments: [] }
      : { text }, { headers })
  } finally { guard.close() }
}
