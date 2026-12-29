import { randomUUID } from 'node:crypto'
import { check, diagnosis, Fault, httpFault, recognitionOptions, transcript } from './common.mjs'

const base = 'https://openspeech.bytedance.com/api/v3/auc/bigmodel/'
const standard = 'volc.seedasr.auc', flash = 'volc.bigasr.auc_turbo'
async function request(path, key, body, id, signal) {
  const submitting = path !== 'query'
  const headers = {
    'Content-Type': 'application/json', 'X-Api-Key': key,
    'X-Api-Resource-Id': path === 'recognize/flash' ? flash : standard, 'X-Api-Request-Id': id
  }
  if (submitting) headers['X-Api-Sequence'] = '-1'
  const response = await fetch(base + path, {
    method: 'POST', headers, redirect: 'error', signal, body: JSON.stringify(body)
  })
  if (!response.ok) throw await httpFault(response)
  const code = response.headers.get('X-Api-Status-Code')
  if (path === 'query' && ['20000001', '20000002'].includes(code)) {
    await response.body?.cancel()
    return { id, status: code === '20000001' ? 'processing' : 'queued' }
  }
  if (code !== '20000000') {
    await response.body?.cancel()
    throw diagnosis(502, code)
  }
  if (path === 'submit') {
    await response.body?.cancel()
    return { id, status: 'submitted' }
  }
  return { id, status: 'done', ...transcript(await response.json()) }
}
function config(audio, { language, words, speakers }) {
  if (language) audio.language = language
  return { user: { uid: 'magpie' }, audio, request: recognitionOptions(words, true, speakers) }
}
export async function fastFile(key, bytes, options, signal = AbortSignal.timeout(180000)) {
  check(bytes.length > 0 && bytes.length <= 100000000, 'Use a recording up to 100 MB.')
  const audio = { data: bytes.toString('base64') }
  return request('recognize/flash', key, config(audio, options), randomUUID(), signal)
}
export async function submitFile(key, url, format, options = {}, signal = AbortSignal.timeout(20000)) {
  let u
  try { u = new URL(url) } catch { throw new Fault(400, 'Provide a valid recording URL.') }
  check(u.protocol === 'https:' && !u.username && !u.password && ['wav', 'mp3', 'ogg', 'raw'].includes(format),
    'Supply a vendor-readable HTTPS URL and wav, mp3, ogg or raw format.')
  return request('submit', key, config({ url: u.href, format }, options), randomUUID(), signal)
}
export function queryFile(key, id, signal = AbortSignal.timeout(20000)) {
  check(typeof id === 'string' && /^[\da-f-]{36}$/i.test(id), 'Use the ID returned by submit.')
  return request('query', key, {}, id, signal)
}

const stamp = n => new Date(Math.round(n * 1000)).toISOString().slice(11, 23).replace('.', ',')
export function subtitles(segments) {
  check(segments?.length, 'No timestamped segments returned.')
  return segments.map(({ start, end, text, speaker }, i) =>
    (i + 1) + '\n' + stamp(start) + ' --> ' + stamp(end) + '\n' +
    (speaker != null ? '[' + speaker + '] ' : '') + text + '\n').join('\n')
}
