#!/usr/bin/env node
import { readFileSync, mkdirSync, writeFileSync, statSync } from 'node:fs'
import { extname, join } from 'node:path'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { DoubaoVoice } from './index.mjs'
import { ASR, TTS, FILE_ASR, Fault, check, hotwords } from './lib/common.mjs'
import { activity, beijing, defaults, home, monitor, protectedMode, settings, summarize } from './lib/activity.mjs'
import { billWindows, threshold } from './lib/metering.mjs'
import { readPages, reason } from './lib/openapi.mjs'
import { bundled, cloneVoice, health, listOfficial, listPrivate, refreshCatalog } from './lib/catalog.mjs'
import { submitFile, queryFile, subtitles } from './lib/files.mjs'
import { live, socketFactory } from './lib/live.mjs'

const help = [
  'Doubao Voice · Magpie companion',
  '  init                                create private local settings (never overwrite)',
  '  voices [query] [--refresh|--online] [--out voices.html]  presets / public docs / 2.0 samples',
  '  services                            check project service activation with read-only IAM',
  '  check --run                         synthesize a short test and transcribe it',
  '  --debug-text                        print one command’s speech text to stderr (private)',
  '  preview --voice ID --out demo.wav --run [--model ID]',
  '  say --out speech.wav --run          synthesize text from stdin',
  '  recognize FILE --run [--file-mode] [--speakers] [--word WORD] [--srt]',
  '  submit --format wav --run           read an HTTPS recording URL from stdin',
  '  result TASK [--srt]                 check a standard recording task',
  '  stream asr|tts|dialog --run         PCM or text on stdin, NDJSON or PCM on stdout',
  '  --continuous                        multi-turn dialog with server voice detection',
  '  clones [Active|Success|Training]     list project voice slots with read-only IAM',
  '  clone-status ID [--version 2|3] [--custom] [--show-samples]',
  '  train ID FILE --consent --run [--version 2|3] [--custom]',
  '  stats [YYYY-MM|YYYY-MM-DD] [--calls] [--dialog]  local estimates, no content',
  '  bills [YYYY-MM]                     project metered bills, filters voice locally',
  '  quota [--online] [--bills]          Magpie usage card with optional cloud data',
  '  watch                               free-pack threshold alerts, every 5 min until Ctrl+C',
  '  --run authorizes sending input and possible charges. Never pass credentials on the command line.',
  '  Speech: DOUBAO_VOICE_API_KEY. Optional IAM: VOLC_ACCESSKEY, VOLC_SECRETKEY, VOLC_SESSION_TOKEN, VOLC_PROJECT.',
  '  Dialogue: DOUBAO_APP_ID, DOUBAO_ACCESS_TOKEN. See README for models and formats.'
].join('\n')
const bool = ['refresh','online','run','file-mode','speakers','srt','custom','show-samples','consent','calls','bills','help','debug-text','continuous','dialog']
const strings = ['model','voice','out','format','language','version','emotion','style','instructions','speed','pitch','volume']
const show = value => process.stdout.write((typeof value === 'string' ? value : JSON.stringify(value, null, 2)) + '\n')
function stdin(max = 50000) {
  const data = readFileSync(0, 'utf8').trim()
  check(data.length && data.length <= max, 'Check stdin length.')
  return data
}
function load(file, limit) {
  check(file && statSync(file).isFile() && statSync(file).size <= limit, 'File missing or too large.')
  return readFileSync(file)
}
const { auth } = await DoubaoVoice()

async function main() {
  const { values: v, positionals: [cmd, arg, file] } = parseArgs({
    options: Object.fromEntries([...bool.map(k => [k, { type: 'boolean' }]),
      ...strings.map(k => [k, { type: 'string' }]), ['word', { type: 'string', multiple: true }]]),
    allowPositionals: true
  })
  if (!cmd || v.help || cmd === 'help') return show(help)
  const trace = (event, text) => { if (v['debug-text']) console.error(JSON.stringify({ event, text })) }
  if (cmd === 'init') {
    mkdirSync(home(), { mode: 0o700, recursive: true })
    writeFileSync(join(home(), 'settings.json'), JSON.stringify(defaults, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    return show('Created settings.json in the local Doubao Voice directory.')
  }
  const env = process.env
  const key = env.DOUBAO_VOICE_API_KEY
  function iam(scope = 'packs') {
    const m = { ak: env.VOLC_ACCESSKEY, sk: env.VOLC_SECRETKEY, project: env.VOLC_PROJECT || 'default',
      sessionToken: env.VOLC_SESSION_TOKEN, scope }
    check(m.ak && m.sk && /^[A-Za-z0-9_.-]{1,128}$/.test(m.project), 'Set the project and read-only IAM environment variables.')
    return m
  }
  if (cmd === 'voices') {
    const rows = v.online ? await listOfficial(iam()) : v.refresh ? await refreshCatalog() : bundled()
    const matches = rows.filter(row => [row.name, row.id, row.language].join(' ').toLowerCase().includes((arg || '').toLowerCase()))
    if (!v.out) return show(matches)
    check(!v.online && /\.html$/i.test(v.out), 'HTML export is limited to public voices.')
    const page = readFileSync(new URL('./lib/voices.html', import.meta.url), 'utf8')
    writeFileSync(v.out, page.replace('/*PRESETS*/[]', () => JSON.stringify(matches).replaceAll('<', '\\u003c')),
      { flag: 'wx', mode: 0o600 })
    return show({ exported: matches.length })
  }
  if (cmd === 'services') return show(await health(iam()))
  if (cmd === 'clones') return show(await listPrivate(iam(), arg))
  if (cmd === 'bills') {
    const period = arg || beijing().slice(0, 7), credentials = iam('bills')
    check(/^\d{4}-(0[1-9]|1[0-2])$/.test(period), 'Expected YYYY-MM.')
    const rows = await readPages('ListBillDetail', {
      Project: [credentials.project], BillPeriod: period, GroupTerm: 0, GroupPeriod: 2,
      BillingMode: ['2'], BillCategory: ['consume-use'], IgnoreZero: 0
    }, credentials, AbortSignal.timeout(20000))
    return show(billWindows(rows, credentials.project, period))
  }
  if (cmd === 'stats') {
    const identity = v.dialog ? env.DOUBAO_APP_ID : key
    check(identity, 'Set DOUBAO_VOICE_API_KEY or use --dialog with DOUBAO_APP_ID.')
    const date = arg || beijing().slice(0, 7)
    check(/^\d{4}-(0[1-9]|1[0-2])(-\d\d)?$/.test(date), 'Expected YYYY-MM or YYYY-MM-DD.')
    const rows = activity(identity, date.slice(0, 7)).filter(x => x.day.startsWith(date))
    const prices = x => ({ ...x, estimatedCny: x.micros == null ? null : x.micros / 1e6 })
    return show((v.calls ? rows : summarize(rows)).map(prices))
  }
  if (cmd !== 'stream' || arg !== 'dialog') check(key && /^[!-~]+$/.test(key), 'Set DOUBAO_VOICE_API_KEY locally.')
  const prefs = settings()
  const get = async () => ({ type: 'api', key, metadata: v.online || v.bills || prefs.freeOnly || cmd === 'watch'
    ? iam(v.bills ? 'bills' : 'packs') : undefined })
  if (cmd === 'quota') return show(await auth.usage(get))
  if (cmd === 'watch') {
    let previous = new Set()
    do {
      const { windows } = await auth.usage(get)
      const active = new Set()
      for (const w of windows) {
        if (w.name === '资源包') { console.error(w.display); continue }
        if (!w.name.includes('免费 · ') || threshold(w.amount, w.limit) == null) continue
        const id = w.name + w.limit + w.display.split('到期 ').slice(1).join()
        if (!previous.has(id)) show({ at: new Date().toISOString(), alert: w.name, detail: w.display })
        active.add(id)
      }
      previous = active
      await sleep(300000)
    } while (true)
  }
  function printRecord(data) {
    if (v.srt && data.status !== 'queued' && data.status !== 'processing') return show(subtitles(data.segments))
    return show(data)
  }
  if (cmd === 'result') return printRecord(await queryFile(key, arg))
  const run = () => check(v.run, 'Use --run only when you authorize upload and possible billing.')
  if (cmd === 'clone-status' || cmd === 'train') {
    const train = cmd === 'train'
    if (train) {
      run()
      check(v.consent, 'Use --consent for an authorized recording only.')
      check(!protectedMode(prefs), 'Training disabled under spending protection.')
    }
    const result = await cloneVoice(key, { id: arg, version: Number(v.version || 3), custom: v.custom,
      language: Number(v.language || 0), consent: v.consent, recording: train ? load(file, 10000000) : undefined,
      format: train ? extname(file).slice(1).toLowerCase() : undefined })
    if (!v['show-samples']) delete result.samples
    return show(result)
  }
  const controls = { voice: v.voice, emotion: v.emotion, style: v.style, instructions: v.instructions }
  for (const k of ['speed', 'pitch', 'volume']) if (v[k] != null) controls[k] = Number(v[k])
  const words = hotwords([...(v.word || [])])
  if (cmd === 'submit') {
    run()
    const url = stdin(16000)
    const tracker = monitor(await get(), prefs)
    await tracker.start('doubao-seed-asr-file', null)
    try {
      const data = await submitFile(key, url, v.format, {
        speakers: v.speakers, words: [...prefs.hotwords, ...words], language: v.language
      })
      tracker.first()
      tracker.finish('submitted')
      return show(data)
    } catch (e) { tracker.finish('failed'); throw e }
  }
  if (cmd === 'stream') {
    run()
    if (arg === 'tts') process.stdin.setEncoding('utf8')
    const abort = new AbortController()
    const stop = () => { abort.abort(); process.stdin.destroy() }
    process.once('SIGINT', stop)
    try {
      const config = { key, ...controls, words, speakers: v.speakers, model: v.model, language: v.language,
        appId: env.DOUBAO_APP_ID, accessToken: env.DOUBAO_ACCESS_TOKEN, signal: abort.signal, continuous: v.continuous }
      for await (const chunk of live(arg, process.stdin, config)) {
        if (chunk.body?.content || chunk.body?.results)
          trace(chunk.event, chunk.body.content ?? chunk.body.results.map(r => r.text))
        const data = chunk.audio ?? (arg === 'asr' ? JSON.stringify(chunk) + '\n' : null)
        if (data && !process.stdout.write(data)) await once(process.stdout, 'drain')
      }
    } finally { process.off('SIGINT', stop); process.stdin.destroy() }
    return
  }
  check(['preview', 'say', 'recognize', 'check'].includes(cmd), 'Unknown command. Use help.')
  run()
  const client = await auth.loader(get)
  if (!globalThis.Bun && (cmd === 'check' || cmd === 'recognize' && !v['file-mode'] && v.model !== FILE_ASR)) {
    const create = await socketFactory()
    globalThis.WebSocket = class { constructor(...args) { return create(...args) } }
  }
  async function request(path, body) {
    const r = await client.fetch(client.baseURL + '/audio/' + path, { method: 'POST', body })
    if (!r.ok) {
      const err = (await r.json()).error
      throw new Fault(r.status, err.message, err.code)
    }
    return r
  }
  let audio, name
  const t0 = performance.now()
  let firstMs
  if (cmd !== 'recognize') {
    const test = cmd === 'check'
    if (!test) check(v.out && /\.wav$/i.test(v.out), 'Use --out FILE.wav.')
    if (cmd === 'preview') check(v.voice, 'Select a voice ID.')
    const input = cmd === 'say' ? stdin() : '你好，欢迎使用语音服务。'
    trace('synthesis', input)
    const model = v.model || (v.voice && bundled().find(x => x.id === v.voice)?.version === 2 ? 'doubao-seed-tts-2.0' : TTS)
    const r = await request('speech', JSON.stringify({ ...controls, model, input, sample_rate: 16000,
      response_format: test ? 'pcm' : 'wav' }))
    firstMs = Math.round(performance.now() - t0)
    audio = Buffer.from(await r.arrayBuffer())
    name = 'check.pcm'
    if (!test) {
      writeFileSync(v.out, audio, { flag: 'wx', mode: 0o600 })
      return show({ saved: true, bytes: audio.length })
    }
  } else {
    audio = load(arg, 100000000)
    name = 'upload' + extname(arg)
  }
  const form = new FormData()
  form.set('model', cmd === 'check' ? ASR : v['file-mode'] ? FILE_ASR : v.model || ASR)
  form.set('file', new Blob([audio]), name)
  form.set('response_format', 'verbose_json')
  if (v.language) form.set('language', v.language)
  if (v.speakers) form.set('diarize', 'true')
  for (const word of words) form.append('hotwords', word)
  const response = await request('transcriptions', form)
  const r = await response.json()
  trace('recognition', r.text)
  if (cmd !== 'check') return printRecord(r)
  const cloud = !response.headers.has('X-Voice-Source')
  if (!cloud || !r.text.includes('语音服务')) process.exitCode = 2
  show({ speech: 'ok', firstMs, audioSeconds: audio.length / 32000, cloudRecognition: cloud,
    matched: r.text.includes('语音服务'), elapsedMs: Math.round(performance.now() - t0) })
}
main().catch(e => {
  process.exitCode = 1
  console.error(e instanceof Fault ? e.code + ' · ' + e.message :
    e.code === 'EEXIST' ? 'Output already exists.' : e.code === 'ENOENT' ? 'File missing.' : reason(e))
})
