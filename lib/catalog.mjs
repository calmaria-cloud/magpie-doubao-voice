import { readFileSync } from 'node:fs'
import { query } from './openapi.mjs'
import { Fault, check, httpFault, diagnosis } from './common.mjs'
import { randomUUID } from 'node:crypto'

const validId = id => typeof id === 'string' && /^[\w-]{1,256}$/.test(id)
export function parseCatalog(source, version) {
  const list = new Map()
  for (const line of source.split('\n')) {
    if (version === 2 && /^## .*?(?:端到端实时语音大模型|合成模型1\.0)/.test(line)) break
    if (!line.startsWith('|')) continue
    const cells = line.split('|').slice(1).map(v => v.replace(/[\x60\\*]/g, '').trim())
    const [name, id] = cells.slice(version === 3 ? 0 : 1)
    if (!validId(id) || !id.endsWith('bigtts') || !name || /[<>\[\]]/.test(name)) continue
    const language = (cells[3] ?? '').split(/<br>|[，、,]/)[0].replace(/^语种：/, '').slice(0, 30)
    list.set(id, { version, name, id, language })
  }
  if (list.size < 10) throw new Fault(502, 'Unexpected public voice catalog format.')
  return [...list.values()]
}

export function bundled() {
  return JSON.parse(readFileSync(new URL('./voices.json', import.meta.url), 'utf8'))
}

export function attachSamples(voices, md) {
  const index = new Map(voices.map(v => [v.id, v]))
  for (const line of md.split('\n')) {
    const voice = index.get(line.split('|')[3]?.trim())
    const url = line.match(/https:\/\/portal\.volccdn\.com\/obj\/volcfe\/cloud-universal-doc\/upload_[a-f0-9]+\.(?:wav|mp3)\)/i)
    if (voice && url) voice.sample = url[0].slice(0, -1)
  }
  return voices
}

export async function refreshCatalog() {
  const docs = await Promise.all(['tone-list-3', 'seed-tts-3-0-voice-list', 'voice-list-3-0-1'].map(async slug => {
    const url = 'https://docs.volcengine.com/docs/zh/doubao-voice/' + slug + '.md'
    const response = await fetch(url, { signal: AbortSignal.timeout(15000), redirect: 'error' })
    if (!response.ok) throw new Fault(502, 'Could not update the official voice list.')
    return response.text()
  }))
  return attachSamples([...parseCatalog(docs[0], 2), ...parseCatalog(docs[1], 3)], docs[2])
}

export const services = new Map([
  ['TTS 3.0', 'volc.seedtts3.default'], ['TTS 2.0', 'volc.seedtts.default'],
  ['ICL 2.0', 'volc.seedicl.default'], ['ASR 2.0', 'volc.seedasr.sauc.duration'],
  ['ASR 2.0 并发', 'volc.seedasr.sauc.concurrent'], ['ASR 1.0', 'volc.bigasr.sauc.duration'],
  ['ASR 1.0 并发', 'volc.bigasr.sauc.concurrent'], ['录音标准', 'volc.seedasr.auc'],
  ['录音极速', 'volc.bigasr.auc_turbo'], ['实时对话', 'volc.speech.dialog']
])

export async function health(credentials, signal = AbortSignal.timeout(15000)) {
  const statuses = {}
  for (const [name, ResourceID] of services) {
    if (signal.aborted) { statuses[name] = '超时'; continue }
    try {
      const r = await query('ServiceStatus', { ProjectName: credentials.project, ResourceID }, credentials, signal)
      statuses[name] = r.Status === 'active' ? '已开通' :
        ['inactive', 'unactivated', 'disabled'].includes(r.Status) ? '未启用' : '待确认'
    } catch { statuses[name] = '查询失败' }
  }
  return statuses
}

export async function listPrivate(credentials, state = 'Active', signal = AbortSignal.timeout(20000)) {
  const known = ['Unknown', 'Training', 'Success', 'Active', 'Expired', 'Reclaimed']
  check(known.includes(state), 'Invalid clone status.')
  const out = []
  for (let page = 1; page <= 100; page++) {
    const data = await query('BatchListMegaTTSTrainStatus', {
      ProjectName: credentials.project, State: state, PageNumber: page, PageSize: 30
    }, credentials, signal)
    if (data.PageNumber != null && data.PageNumber !== page) break
    for (const row of data.Statuses ?? []) {
      if (!validId(row.SpeakerID)) throw new Fault(502, 'Invalid speaker ID.')
      out.push({ id: row.SpeakerID, state: row.State, remaining: row.AvailableTrainingTimes })
    }
    if (out.length === data.TotalCount) return out
    if (!data.Statuses?.length) break
  }
  throw new Fault(502, 'Incomplete clone catalog.')
}

export async function listOfficial(credentials, signal = AbortSignal.timeout(30000)) {
  const out = []
  for (let page = 1; page <= 100; page++) {
    const r = await query('ListSpeakers', { ResourceIDs: ['seed-tts-2.0'], Page: page, Limit: 30 }, credentials, signal)
    for (const x of r.Speakers ?? []) {
      out.push({ id: x.VoiceType, name: x.Name, language: x.Languages?.map(y => y.Language),
        emotions: x.Emotions?.map(y => y.Label), sample: safeLink(x.TrialURL || x.ShortTrialURL) })
    }
    if (out.length === r.Total) return out
    if (!r.Speakers?.length) break
  }
  throw new Fault(502, 'Incomplete speaker catalog.')
}
function safeLink(text) {
  try {
    const u = new URL(text)
    if (u.protocol === 'https:' && !u.username && !u.password) return u.href
  } catch {}
}

// Training is available only via explicit companion commands. Never auto-activate
// a slot, synthesize with it, or download a private demo after training.
export async function cloneVoice(key, { id, version = 3, custom = false, recording, format, consent = false,
  language = 0, signal = AbortSignal.timeout(120000) }) {
  check(validId(id) && [2, 3].includes(version), 'Check speaker ID and version.')
  const body = custom ? { speaker_id: 'custom_speaker_id', custom_speaker_id: id } : { speaker_id: id }
  if (recording) {
    check(consent === true, 'Confirm permissions for this voice and training charges.')
    check(Buffer.isBuffer(recording) && recording.length > 0 && recording.length <= 10000000 &&
      ['wav', 'mp3', 'ogg', 'm4a', 'aac', 'pcm'].includes(format), 'Check training sample format and size.')
    check(Number.isInteger(language) && language >= 0, 'Use a numeric language code.')
    body.audio = { data: recording.toString('base64'), format }
    body.language = language
  }
  const host = version === 3 ? 'voice.cn-beijing.volces.com' : 'openspeech.bytedance.com'
  const url = 'https://' + host + '/api/v3/tts/' + (recording ? 'voice_clone' : 'get_voice')
  const response = await fetch(url, { method: 'POST', redirect: 'error', signal,
    headers: { 'X-Api-Key': key, 'Content-Type': 'application/json', 'X-Api-Request-Id': randomUUID() },
    body: JSON.stringify(body) })
  if (!response.ok) throw await httpFault(response)
  const r = await response.json()
  if (r.code != null && ![0, 20000000].includes(Number(r.code))) throw diagnosis(502, r.code)
  if (![0, 1, 2, 3, 4].includes(r.status)) throw new Fault(502, 'Unknown training status.')
  return { id: r.speaker_id || id, status: ['not_found', 'training', 'ready', 'failed', 'active'][r.status],
    remaining: r.available_training_times,
    samples: (r.speaker_status || []).map(x => ({ model: x.model_type, url: safeLink(x.demo_audio) })) }
}
