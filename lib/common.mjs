export const ASR = 'doubao-seed-asr-2.0'
export const ASR_2_CONCURRENT = 'doubao-seed-asr-2.0-concurrent'
export const ASR_1 = 'doubao-seed-asr-1.0'
export const ASR_1_CONCURRENT = 'doubao-seed-asr-1.0-concurrent'
export const TTS = 'doubao-seed-tts-3.0'
export const TTS_2 = 'doubao-seed-tts-2.0'
export const TTS_2_ICL = 'doubao-seed-icl-2.0'

export class Fault extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

export function check(ok, message) {
  if (!ok) throw new Fault(400, message)
}

// Never echo upstream errors, audio, request bodies or authentication headers.
export function problem(status, message) {
  return Response.json({ error: { message, type: status === 400 ? 'invalid_request_error' : 'voice_error' } }, { status })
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
