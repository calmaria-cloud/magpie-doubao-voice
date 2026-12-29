import { appendFileSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { ASR, TTS, TTS_2, TTS_2_ICL, Fault, hotwords } from './common.mjs'
import { readPages } from './openapi.mjs'
import { packWindows } from './metering.mjs'

export const home = () => process.env.DOUBAO_VOICE_HOME || join(homedir(), '.magpie-doubao-voice')
export const beijing = (now = Date.now()) => new Date(now + 28800000).toISOString().slice(0, 10)
export const profile = key => join(home(), createHash('sha256').update(key).digest('hex').slice(0, 24))
export const defaults = { history: true, hotwords: [], freeOnly: false, monthlyCny: null,
  fallback: null, ffmpeg: false }

export function settings() {
  try {
    const s = JSON.parse(readFileSync(join(home(), 'settings.json'), 'utf8').replace(/^\uFEFF/, ''))
    if (!s || typeof s !== 'object' || Array.isArray(s) || Object.keys(s).some(k => !Object.hasOwn(defaults, k)))
      throw Error()
    const opts = { ...defaults, ...s, hotwords: hotwords(s.hotwords) }
    if (['history', 'freeOnly', 'ffmpeg'].some(k => typeof opts[k] !== 'boolean') ||
        (opts.monthlyCny !== null && (!Number.isFinite(opts.monthlyCny) || opts.monthlyCny < 0))) throw Error()
    if (opts.fallback != null) {
      const { url, model } = opts.fallback
      const endpoint = new URL(url)
      if (endpoint.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(endpoint.hostname) ||
          endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
          endpoint.pathname !== '/v1/audio/transcriptions' ||
          typeof model !== 'string' || !/^[a-zA-Z0-9._/-]{1,150}$/.test(model)) throw Error()
    }
    return opts
  } catch (e) {
    if (e.code === 'ENOENT') return { ...defaults, history: false }
    throw new Fault(503, 'Check local settings.json before calling speech.', 'settings')
  }
}

// Reference rates before discounts, prepaid packs and trial credits. Integer
// micro-yuan for local reservations. Keep unknown rates unknown.
export const rates = new Map([
  [TTS, ['volc.seedtts3.default', 1.5, 10000]],
  [TTS_2, ['volc.seedtts.default', 3, 10000]],
  [TTS_2_ICL, ['volc.seedicl.default', 3, 10000]],
  [ASR, ['volc.seedasr.sauc.duration', 1, 3600]],
  ['doubao-seed-asr-file', ['volc.seedasr.auc', 0.8, 3600]]
])
export function estimate(model, input) {
  const rate = rates.get(model)
  const characters = typeof input === 'string'
  const n = characters ? Array.from(input).reduce((sum, ch) =>
    sum + (model === TTS && /\p{Script=Han}/u.test(ch) ? 2 : 1), 0) : input
  const units = Number.isFinite(n) && n > 0 ? n : null
  return { model, units, unit: characters ? '字符' : '秒',
    micros: rate && units ? Math.ceil(Math.ceil(units) * rate[1] * 1e6 / rate[2]) : null }
}

function read(file) {
  try { return readFileSync(file, 'utf8') } catch (e) {
    if (e.code === 'ENOENT') return ''
    throw e
  }
}
export function activity(key, month = beijing().slice(0, 7)) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new Fault(400, 'Expected YYYY-MM.')
  const calls = new Map()
  for (const line of read(join(profile(key), month + '.jsonl')).split('\n')) {
    if (!line) continue
    const row = JSON.parse(line)
    if (row.model) calls.set(row.id, row)
    else if (calls.has(row.id)) Object.assign(calls.get(row.id), row)
  }
  return [...calls.values()]
}

export function summarize(rows) {
  const groups = new Map()
  for (const r of rows) {
    const x = groups.get(r.model) ?? { model: r.model, calls: 0, unit: r.unit, units: 0, micros: 0,
      unpriced: 0, successful: 0, fallback: 0 }
    groups.set(r.model, x)
    x.calls++
    x.successful += Number(r.outcome === 'ok')
    x.fallback += Number(r.outcome === 'fallback')
    x.units += r.units ?? 0
    x.micros += r.micros ?? 0
    if (r.micros == null) x.unpriced++
  }
  return [...groups.values()]
}

const blocked = message => new Fault(403, message, 'budget')
async function remaining(auth, id, signal) {
  const m = auth.metadata
  if (!m?.ak || !m?.sk || !['packs', 'bills'].includes(m.scope)) throw blocked('Free-only needs read-only pack access.')
  try {
    const filter = { ProjectName: m.project, ResourceIDs: [id], Types: ['prepaid'] }
    const rows = await readPages('ResourcePacksStatus', filter, m, signal)
    const windows = packWindows(rows.filter(p => (p?.ResourceID || p?.Harvest?.ResourceID) === id), beijing())
    // Do not assume the vendor can combine small packs for a single request.
    const seconds = id === rates.get(ASR)[0]
    const best = Math.max(0, ...windows.filter(w => w.name.includes('免费 · ') &&
      w.unit === (seconds ? '小时' : '字符')).map(w => (w.limit - w.amount) * (seconds ? 3600 : 1)))
    return Math.floor(best)
  } catch { throw blocked('Cannot verify free allowance. No request sent.') }
}

export const protectedMode = s => s.freeOnly || s.monthlyCny != null
export function monitor(auth, opts, signal) {
  const start = performance.now(), id = randomUUID()
  let firstMs, file, finished = false, modelId, wasText
  function log(row) {
    appendFileSync(file, JSON.stringify({ id, ...row }) + '\n', { mode: 0o600 })
  }
  return {
    async start(model, input, voice) {
      if (!opts.history && !protectedMode(opts)) return
      const cost = estimate(model, input)
      modelId = model
      wasText = typeof input === 'string'
      const limited = protectedMode(opts)
      // A custom voice may incur a separate slot charge on first synthesis.
      if (limited && (cost.micros == null || model === TTS_2_ICL ||
          (voice && !voice.endsWith('_bigtts')))) throw blocked('Unknown cost or possible voice slot charge.')
      const dir = profile(auth.key), lock = join(dir, 'reserved.lock')
      const resource = rates.get(model)?.[0]
      const free = opts.freeOnly ? await remaining(auth, resource,
        AbortSignal.any([signal ?? new AbortController().signal, AbortSignal.timeout(10000)])) : undefined
      const at = new Date().toISOString(), day = beijing(), month = day.slice(0, 7)
      let held = false
      try {
        mkdirSync(dir, { recursive: true, mode: 0o700 })
        if (limited) {
          writeFileSync(lock, id, { flag: 'wx', mode: 0o600 })
          held = true
        }
        if (opts.monthlyCny != null) {
          const calls = activity(auth.key, month)
          const spent = calls.reduce((n, x) => n + (x.micros ?? Infinity), 0)
          if (spent + cost.micros > Math.floor(opts.monthlyCny * 1e6))
            throw blocked('Local monthly limit reached or previous cost unknown.')
        }
        if (opts.freeOnly) {
          const path = join(dir, resource + '.remaining')
          const prev = read(path)
          const left = Math.min(free, prev === '' ? Infinity : Number(prev)) - Math.ceil(cost.units)
          if (!Number.isSafeInteger(left) || left < 0) throw blocked('Insufficient verified free allowance.')
          writeFileSync(path + '.tmp', String(left), { mode: 0o600 })
          renameSync(path + '.tmp', path)
        }
        file = join(dir, month + '.jsonl')
        log({ at, day, ...cost, outcome: 'pending' })
      } catch (e) {
        file = undefined
        if (e instanceof Fault) throw e
        throw new Fault(503, 'Local usage ledger unavailable or busy.', 'ledger')
      } finally {
        if (held) unlinkSync(lock)
      }
    },
    first() { firstMs ??= Math.round(performance.now() - start) },
    finish(outcome, seconds) {
      if (!file || finished) return
      finished = true
      // Keep the reservation for cancelled/failed requests. Never erase an
      // already received response if the optional completion record fails.
      const duration = Number.isFinite(seconds) && seconds > 0
        ? { units: seconds, micros: wasText && rates.has(modelId)
          ? Math.ceil(seconds * rates.get(modelId)[1] * 100) : estimate(modelId, seconds).micros } : {}
      try { log({ outcome, firstMs, ...duration, elapsedMs: Math.round(performance.now() - start) }) } catch {}
    }
  }
}
