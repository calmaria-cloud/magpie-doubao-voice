import { transcribe } from './lib/asr.mjs'
import { synthesize } from './lib/tts.mjs'
import { action, keysUrl, meteredLogin, usage } from './lib/usage.mjs'
import { monitor, settings } from './lib/activity.mjs'
import { ASR, ASR_1, ASR_1_CONCURRENT, ASR_2_CONCURRENT, FILE_ASR, TTS, TTS_2, TTS_2_ICL, check, Fault, problem } from './lib/common.mjs'

const id = 'doubao-voice'
const baseURL = 'https://voice.cn-beijing.volces.com/v1'
const npm = '@ai-sdk/openai-compatible'

function model(code, name, input, output) {
  const flags = type => ({ text: type === 'text', audio: type === 'audio', image: false, video: false, pdf: false })
  return {
    id: code, name, providerID: id, api: { id: code, url: baseURL, npm },
    modalities: { input: [input], output: [output] },
    capabilities: {
      temperature: false, reasoning: false, attachment: input === 'audio', toolcall: false,
      input: flags(input), output: flags(output)
    },
    limit: { context: 0, output: 0 },
    release_date: ''
  }
}

async function dispatch(getAuth, input, init) {
  let tracker
  try {
    const req = new Request(input, init)
    const path = new URL(req.url).pathname
    if (req.method !== 'POST' || !['/v1/audio/speech', '/v1/audio/transcriptions'].includes(path)) {
      return problem(404, 'Only speech and transcription are available.')
    }
    const auth = await getAuth()
    if (auth?.type !== 'api' || !auth.key?.trim()) return problem(401, 'Enter a Doubao Voice API key.')
    const key = auth.key.trim()
    check(!/[\r\n]/.test(key), 'Invalid API key format.')
    if (req.signal.aborted) return problem(499, 'Request cancelled.')
    const opts = settings()
    tracker = monitor(auth, opts, req.signal)
    if (path.endsWith('/speech')) return await synthesize(req, key, globalThis.fetch, tracker)
    return await transcribe(req, key, opts, tracker)
  } catch (err) {
    tracker?.finish(err instanceof Fault ? err.code : 'failed')
    if (err instanceof Fault) return problem(err.status, err.message, err.code)
    return problem(502, 'Doubao Voice request failed.')
  }
}

// Magpie treats every exported function from the entry module as a plugin.
export const DoubaoVoice = async () => ({
  async config(config) {
    config.provider ??= {}
    config.provider[id] ??= {
      name: '豆包语音 · Doubao Voice', api: baseURL, npm,
      models: {
        [TTS]: model(TTS, '豆包语音合成 3.0', 'text', 'audio'),
        [TTS_2]: model(TTS_2, '豆包语音合成 2.0', 'text', 'audio'),
        [TTS_2_ICL]: model(TTS_2_ICL, '豆包声音复刻 2.0', 'text', 'audio'),
        [FILE_ASR]: model(FILE_ASR, '豆包录音文件识别 · 极速版', 'audio', 'text'),
        [ASR]: model(ASR, '豆包一句话识别 2.0 · 小时版', 'audio', 'text'),
        [ASR_2_CONCURRENT]: model(ASR_2_CONCURRENT, '豆包一句话识别 2.0 · 并发版', 'audio', 'text'),
        [ASR_1]: model(ASR_1, '豆包一句话识别 1.0 · 小时版', 'audio', 'text'),
        [ASR_1_CONCURRENT]: model(ASR_1_CONCURRENT, '豆包一句话识别 1.0 · 并发版', 'audio', 'text')
      }
    }
  },
  auth: {
    provider: id,
    keysUrl, usage, action,
    methods: [{ type: 'api', label: '豆包语音 API Key · Doubao Voice' }, meteredLogin],
    async loader(getAuth) {
      const auth = await getAuth()
      if (auth?.type !== 'api' || !auth.key) return {}
      return { baseURL, apiKey: auth.key, fetch: (input, init) => dispatch(getAuth, input, init) }
    }
  }
})
