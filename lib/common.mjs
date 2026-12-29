export const ASR = 'doubao-seed-asr-2.0'
export const ASR_2_CONCURRENT = 'doubao-seed-asr-2.0-concurrent'
export const ASR_1 = 'doubao-seed-asr-1.0'
export const ASR_1_CONCURRENT = 'doubao-seed-asr-1.0-concurrent'
export const TTS = 'doubao-seed-tts-3.0'
export const TTS_2 = 'doubao-seed-tts-2.0'
export const TTS_2_ICL = 'doubao-seed-icl-2.0'
export const FILE_ASR = 'doubao-seed-asr-file-flash'

export class Fault extends Error {
  constructor(status, message, code = 'voice_error') {
    super(message)
    this.status = status
    this.code = code
  }
}

export function check(ok, message) {
  if (!ok) throw new Fault(400, message)
}

// Never echo upstream errors, audio, request bodies or authentication headers.
export function problem(status, message, code = 'voice_error') {
  return Response.json({ error: { message, code, type: status === 400 ? 'invalid_request_error' : 'voice_error' } }, { status })
}

export function diagnosis(status, code) {
  const c = String(code ?? '')
  if (['invalid_voice_id', 'voice_not_found', 'voice_access_denied', 'model_not_found'].includes(c))
    return new Fault(400, 'Check voice ID, model version and voice permissions.', 'voice_mismatch')
  if (status === 401 || c === 'invalid_api_key') return new Fault(401, 'Check the speech API key.', 'authentication')
  if (c === 'concurrent_limit_exceeded') return new Fault(429, 'Speech concurrency limit reached.', 'concurrency')
  if (['quota_exceeded', 'insufficient_quota', '45000131'].includes(c))
    return new Fault(429, 'Speech quota exhausted. Check resource usage.', 'quota')
  if (status === 402 || c === 'insufficient_credits') return new Fault(402, 'Check available credit.', 'credit')
  if (status === 403) return new Fault(403, 'Check service activation and project permissions.', 'permission')
  if (status === 429 || c === 'rate_limit_exceeded') return new Fault(429, 'Speech request limit reached.', 'rate_limit')
  if (c === '20000003') return new Fault(422, 'No speech detected.', 'silence')
  if (/^45\d{6}$/.test(c) || status === 400)
    return new Fault(400, 'Check audio format, model and request parameters.', 'parameters')
  return new Fault(status >= 400 && status <= 599 ? status : 502,
    'Speech request failed.' + (/^\d{4,10}$/.test(c) ? ' Upstream code ' + c : ''), 'upstream')
}

export async function httpFault(response) {
  let code
  try {
    const body = await response.json()
    code = body?.error?.code ?? body?.code
  } catch {}
  return diagnosis(response.status, code)
}

export function hotwords(values = []) {
  check(Array.isArray(values) && values.length <= 500 && values.every(x =>
    typeof x === 'string' && x.trim() && [...x].length <= 64), 'Use up to 500 hotwords of 1–64 characters.')
  return [...new Set(values.map(x => x.trim()))]
}

export function recognitionOptions(words, detailed = false, speakers = false) {
  const list = hotwords(words)
  return {
    model_name: 'bigmodel', enable_itn: true, enable_punc: true,
    ...(detailed || speakers ? { show_utterances: true } : {}),
    ...(speakers ? { enable_speaker_info: true } : {}),
    ...(list.length ? { corpus: { context: JSON.stringify({ hotwords: list.map(word => ({ word })) }) } } : {})
  }
}

export function transcript(json) {
  const r = json?.result
  if (typeof r?.text !== 'string') throw new Fault(502, 'Missing transcript.')
  const segments = (r.utterances ?? []).filter(x => Number.isFinite(x.start_time) &&
    Number.isFinite(x.end_time) && typeof x.text === 'string').map((x, id) => ({
    id, start: x.start_time / 1000, end: x.end_time / 1000, text: x.text,
    speaker: x.additions?.speaker ?? x.speaker ?? x.speaker_id
  }))
  const duration = Number(json.audio_info?.duration) / 1000
  return { text: r.text, segments, ...(Number.isFinite(duration) && duration > 0 ? { duration } : {}) }
}

export function deadline(parent, ms) {
  const controller = new AbortController()
  const cancel = () => controller.abort()
  if (parent.aborted) cancel()
  else parent.addEventListener('abort', cancel, { once: true })
  const timer = setTimeout(cancel, ms)
  return {
    signal: controller.signal,
    close() {
      clearTimeout(timer)
      parent.removeEventListener('abort', cancel)
      cancel()
    }
  }
}
