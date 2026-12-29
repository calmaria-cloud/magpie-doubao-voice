import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { DoubaoVoice } from '../index.mjs'
import { TTS, TTS_2, ASR, FILE_ASR, diagnosis, recognitionOptions } from '../lib/common.mjs'
import { activity, beijing, estimate, monitor, settings, summarize } from '../lib/activity.mjs'
import { threshold, packWindows } from '../lib/metering.mjs'
import { options, wav } from '../lib/tts.mjs'
import { bundled, cloneVoice, listOfficial, listPrivate, health } from '../lib/catalog.mjs'
import { convert } from '../lib/audio.mjs'
import { queryFile, submitFile, subtitles } from '../lib/files.mjs'
import { packet } from '../lib/asr.mjs'

const sample = { type: 'api', key: 'test-only', metadata: { ak: 'fake-ak', sk: 'fake-sk', project: 'demo', scope: 'packs' } }
const plugin = await DoubaoVoice()
const client = await plugin.auth.loader(async () => sample)
const request = (path, body) => client.fetch(client.baseURL + '/audio/' + path, { method: 'POST', body })
const quiet = Buffer.alloc(32000)
const speech = wav(quiet, 16000)
const response = { audio_info: { duration: 1000 }, result: { text: 'demo',
  utterances: [{ text: 'demo', start_time: 30, end_time: 1000, additions: { speaker: 'A' } }] } }
const quota = { State: 'active', ResourceID: 'volc.seedtts3.default', PackType: 'prepaid',
  Code: 'Free_API_Package', Harvest: { PurchasedAmount: 1000, CurrentUsage: 994, Unit: '字数' } }
async function isolate(opts, fn) {
  const root = mkdtempSync(join(tmpdir(), 'voice-test-'))
  const old = process.env.DOUBAO_VOICE_HOME
  const save = globalThis.fetch
  const ws = globalThis.WebSocket
  try {
    process.env.DOUBAO_VOICE_HOME = root
    writeFileSync(join(root, 'settings.json'), JSON.stringify(opts))
    globalThis.fetch = async () => { throw Error('unexpected network') }
    return await fn(root)
  } finally {
    if (old === undefined) delete process.env.DOUBAO_VOICE_HOME
    else process.env.DOUBAO_VOICE_HOME = old
    globalThis.fetch = save
    globalThis.WebSocket = ws
    rmSync(root, { recursive: true, force: true })
  }
}
function recording(model = ASR) {
  const form = new FormData()
  form.set('model', model)
  form.append('hotwords', 'audio')
  form.set('response_format', 'verbose_json')
  form.set('diarize', 'true')
  form.set('file', new Blob([speech]), 'test.wav')
  return form
}

test('both TTS generations forward expression controls with their own schemas', () => {
  const input = { model: TTS, speed: 0.8, pitch: -2, volume: 1.2, input: 'example',
    emotion: 'joy', instructions: 'slow', style: 'radio' }
  const modern = options(input).body
  assert.deepEqual(modern.voice_settings, { speed: 0.8, pitch: -2, volume: 1.2, instructions: ['joy，radio，slow'] })
  assert.equal(modern.speed, undefined)
  const legacy = options({ ...input, model: TTS_2 }).body.req_params
  assert.equal(legacy.audio_params.speech_rate, -20)
  assert.equal(legacy.audio_params.loudness_rate, 20)
  assert.equal(JSON.parse(legacy.additions).post_process.pitch, -2)
  for (const bad of [{ pitch: 13 }, { pitch: 0.5 }, { volume: 0 }, { voice: 'zh_female_vv_uranus_bigtts' }])
    assert.throws(() => options({ ...input, ...bad }))
})

test('provider returns distinct sanitized diagnostics and rejects a truncated TTS 3 stream', async () => {
  await isolate({}, async () => {
    for (const [status, error, code] of [[401, '', 'authentication'], [402, '', 'credit'],
      [429, 'concurrent_limit_exceeded', 'concurrency'], [403, 'voice_access_denied', 'voice_mismatch'],
      [429, 'quota_exceeded', 'quota']]) {
      globalThis.fetch = async () => Response.json({ error: { code: error, message: 'private' } }, { status })
      const r = await request('speech', JSON.stringify({ model: TTS, input: 'hello' }))
      const data = await r.json()
      assert.equal(data.error.code, code)
      assert.doesNotMatch(JSON.stringify(data), /private/)
    }
    globalThis.fetch = async () => new Response('{"event":"ready"}\n{"event":"audio","audio":"AQI="}')
    const response = await request('speech', JSON.stringify({ model: TTS, input: 'demo' }))
    await assert.rejects(response.arrayBuffer())
  })
  assert.equal(diagnosis(502, 20000003).status, 422)
})

test('local gross cost uses model-specific character rules and known rates only', () => {
  assert.equal(estimate(TTS, '一A').units, 3)
  assert.equal(estimate(TTS, '一A').micros, 450)
  assert.equal(estimate(TTS_2, '一A').micros, 600)
  assert.equal(estimate(ASR, 3600).micros, 1000000)
  assert.equal(estimate(FILE_ASR, 60).micros, null)
  assert.equal(beijing(Date.parse('2026-05-31T16:00:01Z')), '2026-06-01')
})
test('history omits content, retains cancelled reservations and rejects excess before network', async () => {
  await isolate({ monthlyCny: 0.0006 }, async () => {
    const t = monitor(sample, settings())
    await t.start(TTS, '测试', 'voice_bigtts')
    t.first()
    t.finish('cancelled')
    t.finish('ok')
    const list = activity(sample.key)
    assert.equal(list.length, 1)
    assert.doesNotMatch(JSON.stringify(list), /测试|test-only|fake-sk/)
    assert.equal(list[0].outcome, 'cancelled')
    assert.equal(typeof list[0].firstMs, 'number')
    assert.equal(summarize(list)[0].micros, 600)
    await assert.rejects(monitor(sample, settings()).start(TTS, 'a'), { code: 'budget' })
    await assert.rejects(monitor(sample, settings()).start(FILE_ASR, null), { code: 'budget' })
    await assert.rejects(monitor(sample, settings()).start(TTS, 'a', 'custom_voice'), { code: 'budget' })
    const u = await plugin.auth.usage(async () => ({ key: sample.key }))
    assert.match(JSON.stringify(u), /本月|上限/)
  })
})
test('free-only never spends against a stale reading twice or a paid pack', async () => {
  await isolate({ freeOnly: true }, async () => {
    globalThis.fetch = async () => Response.json({ Result: { TotalCount: 1, Packs: [quota] } })
    const reservations = await Promise.allSettled([1, 2].map(() => monitor(sample, settings()).start(TTS, '测试')))
    assert.equal(reservations.filter(r => r.status === 'fulfilled').length, 1)
    globalThis.fetch = async () => Response.json({ Result: { TotalCount: 1, Packs: [{ ...quota, Code: 'paid' }] } })
    await assert.rejects(monitor(sample, settings()).start(TTS, 'a'), { code: 'budget' })
    globalThis.fetch = async () => new Response('', { status: 403 })
    await assert.rejects(monitor(sample, settings()).start(TTS, 'a'), { code: 'budget' })
    await assert.rejects(monitor({ key: 'only' }, settings()).start(TTS, 'a'), { code: 'budget' })
  })
})
test('low allowance warnings distinguish 20%, 10%, exhausted and unknown', () => {
  assert.deepEqual([79,80,90,100,101,null].map(n => threshold(n,100)), [null,20,10,0,0,null])
  assert.match(packWindows([quota], '2026-01-01')[0].name, /10%/)
})
test('misconfigured limits and arbitrary fallback destinations fail closed', async () => {
  for (const opts of [{ monthlyCny: -1 }, { monthlyCNY: 3 }, { freeOnly: 1 },
    { fallback: { url: 'https://example.org/v1/audio/transcriptions', model: 'x' } }])
    await isolate(opts, () => assert.throws(settings))
})
test('local fallback on cloud outage sends only WAV and model, never the API key', async () => {
  await isolate({ fallback: { url:'http://127.0.0.1:9000/v1/audio/transcriptions', model:'local-asr' } }, async () => {
    globalThis.WebSocket = class { constructor() { throw Error('outage') } }
    let seen
    globalThis.fetch = async (url, opts) => {
      seen = { url, fields: [...opts.body.keys()], headers: opts.headers, redirect: opts.redirect }
      return Response.json({ text: 'ok' })
    }
    const r = await request('transcriptions', recording())
    assert.equal(r.status, 200)
    assert.equal(r.headers.get('X-Voice-Source'), 'local')
    assert.equal(seen.redirect, 'error')
    assert.equal(seen.headers, undefined)
    assert.deepEqual(seen.fields.sort(), ['file','model'])
  })
})
test('short transcription requests hotwords and handles speaker/timestamp results', async () => {
  await isolate({ hotwords: ['global'] }, async () => {
    const sent = []
    globalThis.WebSocket = class {
      constructor() { queueMicrotask(() => this.onopen()) }
      send(b) {
        sent.push(b)
        if (b[1] === 0x22) queueMicrotask(() => this.onmessage({ data: packet(0x92, JSON.stringify(response)) }))
      }
      close() {}
    }
    const r = await request('transcriptions', recording())
    const data = await r.json()
    assert.equal(data.segments[0].start, 0.03)
    assert.equal(data.segments[0].speaker, 'A')
    const { gunzipSync } = await import('node:zlib')
    const body = JSON.parse(gunzipSync(sent[0].subarray(8)))
    assert.deepEqual(body.request, recognitionOptions(['global', 'audio'], true, true))
  })
})
test('flash accepts bytes, standard accepts HTTPS and supports polling, SRT and silence', async () => {
  await isolate({}, async () => {
    let code = '20000000'
    const calls = []
    globalThis.fetch = async (url, init) => {
      calls.push({ url, headers: init.headers, body: JSON.parse(init.body) })
      return Response.json(response, { headers: { 'X-Api-Status-Code': code } })
    }
    const r = await request('transcriptions', recording(FILE_ASR))
    const { segments } = await r.json()
    assert.match(subtitles(segments), /00:00:00,030 --> 00:00:01,000\n\[A\] demo/)
    assert.equal(calls[0].headers['X-Api-Resource-Id'], 'volc.bigasr.auc_turbo')
    assert.equal(calls[0].body.audio.data, speech.toString('base64'))
    assert.equal(calls[0].body.request.enable_speaker_info, true)
    await assert.rejects(submitFile('fake', 'file:///a', 'wav'))
    const { id } = await submitFile('fake', 'https://example.org/meeting.wav', 'wav')
    code = '20000002'
    assert.equal((await queryFile('fake', id)).status, 'queued')
    assert.equal(calls[2].headers['X-Api-Request-Id'], id)
    code = '20000000'
    assert.equal((await queryFile('fake', id)).text, 'demo')
    code = '20000003'
    await assert.rejects(queryFile('fake', id), { code: 'silence' })
  })
})
test('official preset catalog has distinct IDs and representative names in both versions', () => {
  const list = bundled()
  assert.equal(new Set(list.map(x => x.id)).size, list.length)
  assert.ok(list.length >= 700)
  assert.equal(list.filter(x => x.name.includes('团子')).length, 2)
})
test('management reads and authorized clone calls use separate hosts and scopes', async () => {
  await isolate({}, async () => {
    const calls = []
    globalThis.fetch = async (url, init) => {
      const name = new URL(url).searchParams.get('Action')
      calls.push({ url, headers: init.headers, body: JSON.parse(init.body) })
      if (!name) return Response.json({ status: 2, speaker_status: [{ model_type: 5, demo_audio: 'http://unsafe' }] })
      return Response.json({ Result: name === 'ListSpeakers' ? { Total: 1, Speakers: [{ Name: 'demo' }] }
        : name === 'ServiceStatus' ? { Status: 'active' } : { TotalCount: 1, Statuses: [{ SpeakerID: 'speaker' }] } })
    }
    assert.equal((await listOfficial(sample.metadata))[0].name, 'demo')
    assert.equal((await listPrivate(sample.metadata))[0].id, 'speaker')
    assert.equal((await health(sample.metadata))['TTS 3.0'], '已开通')
    assert.ok(calls.every(c => !c.headers['X-Api-Key']))
    const n = calls.length
    const cfg = { id: 'demo-voice', recording: speech, format: 'wav' }
    await assert.rejects(cloneVoice('test', cfg))
    assert.equal(calls.length, n)
    const result = await cloneVoice('test', { ...cfg, consent: true })
    assert.equal(result.status, 'ready')
    assert.equal(result.samples[0].url, undefined)
    assert.equal(calls.at(-1).headers.authorization, undefined)
    assert.match(calls.at(-1).url, /voice_clone$/)
    await cloneVoice('test', { id: 'demo-voice', version: 2 })
    assert.match(calls.at(-1).url, /openspeech.*get_voice$/)
  })
})
test('local FFmpeg handles MP3, M4A and FLAC without shell or user paths', async t => {
  if (spawnSync('ffmpeg', ['-version']).status !== 0) { t.skip('FFmpeg unavailable'); return }
  await isolate({}, async dir => {
    for (const ext of ['mp3','m4a','flac']) {
      const path = join(dir, 'test.' + ext)
      const job = spawnSync('ffmpeg', ['-v','error','-f','wav','-i','pipe:0','-ar','44100','-ac','2',path], { input: speech })
      assert.equal(job.status, 0)
      const pcm = await convert(readFileSync(path), 'recording.' + ext, new AbortController().signal)
      assert.ok(Math.abs(pcm.length - 32000) < 2500)
    }
  })
})
