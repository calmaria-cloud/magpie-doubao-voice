import test from 'node:test'
import assert from 'node:assert/strict'
import { TTS_2 } from '../lib/common.mjs'
import { live, parseFrame, frame } from '../lib/live.mjs'
import { packet } from '../lib/asr.mjs'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const originalHome = process.env.DOUBAO_VOICE_HOME
test.before(() => { process.env.DOUBAO_VOICE_HOME = join(tmpdir(), randomUUID()) })
test.after(() => {
  if (originalHome === undefined) delete process.env.DOUBAO_VOICE_HOME
  else process.env.DOUBAO_VOICE_HOME = originalHome
})

function server(event, sid, data) {
  const b = frame(event, sid, data)
  b[1] = event === 352 ? 0xb4 : 0x94
  return b
}
function mock(send, check = () => {}) {
  return (url, options) => {
    check(url, options.headers)
    const socket = {
      send(value) { send(value, x => socket.onmessage({ data: x })) },
      close() { socket.closed = true }
    }
    queueMicrotask(() => socket.onopen())
    return socket
  }
}

test('3.0 starts returning PCM before the producer supplies its last text', async () => {
  let release
  const wait = new Promise(resolve => { release = resolve })
  async function* input() { yield 'one'; await wait; yield 'two' }
  const messages = []
  const connect = mock((raw, emit) => {
    const x = JSON.parse(raw)
    messages.push(x)
    if (x.event === 'init') emit('{"event":"ready"}')
    else if (x.event === 'text') emit('{"event":"audio","audio":"AQI="}')
    else emit('{"event":"final","reason":"TTS_STREAM_FINAL_REASON_CLOSED"}')
  })
  const iterator = live('tts', input(), { key: 'fake', connect, timeout: 2000, pitch: -1 })
  assert.deepEqual((await iterator.next()).value.audio, Buffer.from([1, 2]))
  assert.equal(messages.length, 2)
  assert.equal(messages[0].text, undefined)
  assert.equal(messages[0].voice_settings.pitch, -1)
  release()
  assert.equal((await iterator.next()).value.audio.length, 2)
  assert.equal((await iterator.next()).done, true)
  assert.deepEqual(messages.map(x => x.event), ['init', 'text', 'text', 'close'])
})

test('streaming recognition reassembles split PCM samples and returns hypotheses before final', async () => {
  const sent = []
  const connect = mock((b, emit) => {
    sent.push(b[1])
    if (b[1] === 0x10) return
    const end = b[1] === 0x22
    emit(packet(end ? 0x92 : 0x90, JSON.stringify({ result: { text: end ? 'final' : 'interim' } })))
  })
  const out = []
  for await (const r of live('asr', [Buffer.alloc(1), Buffer.alloc(61)], { key:'fake', connect })) out.push(r)
  assert.deepEqual(out.map(x => x.final), [false, true])
  assert.deepEqual(sent, [0x10, 0x20, 0x22])
})

test('dialogue and 2.0 bidirectional speech share framing but use distinct sessions and credentials', async () => {
  for (const kind of ['dialog', 'tts']) {
    const dialogue = kind === 'dialog'
    const ids = []
    let id, start, headers
    const connect = mock((b, emit) => {
      const code = b.readUInt32BE(4)
      ids.push(code)
      if (code === 1) emit(server(50, 'connection', {}))
      if (code === 100) {
        id = b.subarray(12, 12 + b.readUInt32BE(8)).toString()
        start = JSON.parse(b.subarray(16 + id.length).toString())
        emit(server(150, id, {}))
      }
      if (!dialogue && code === 102 || dialogue && code === 400) {
        if (dialogue) emit(server(451, id, { results: [] }))
        emit(server(352, id, Buffer.from([1, 2])))
        emit(server(dialogue ? 359 : 152, id, {}))
      }
    }, (url, h) => { headers = h })
    const out = []
    const config = { appId: 'fakeApp', accessToken: 'test', key: 'fakeKey', model: TTS_2, connect }
    for await (const msg of live(kind, dialogue ? [Buffer.alloc(640)] : ['demo'], config)) out.push(msg)
    assert.deepEqual(out.at(-1).audio, Buffer.from([1, 2]))
    if (dialogue) {
      assert.equal(headers['X-Api-Key'], undefined)
      assert.equal(start.dialog.extra.model, '1.2.1.1')
      assert.equal(start.dialog.extra.enable_music, false)
      assert.deepEqual(ids, [1, 100, 200, 400, 102, 2])
    } else {
      assert.equal(headers['X-Api-Access-Key'], undefined)
      assert.equal(start.req_params.audio_params.format, 'pcm')
      assert.deepEqual(ids, [1, 100, 200, 102, 2])
    }
  }
})

test('continuous dialogue exposes barge-in and turn boundaries without prematurely closing', async () => {
  let sid
  const connect = mock((b, emit) => {
    const code = b.readUInt32BE(4)
    if (code === 1) emit(server(50, undefined, {}))
    if (code === 100) {
      sid = b.subarray(12, 12 + b.readUInt32BE(8)).toString()
      emit(server(150, sid, {}))
    }
    if (code === 200) {
      emit(server(450, sid, {}))
      emit(server(359, sid, {}))
    }
    if (code === 102) emit(server(152, sid, {}))
  })
  const config = { appId: 'test', accessToken: 'test', connect, continuous: true, timeout: 2000 }
  const events = []
  for await (const r of live('dialog', [Buffer.alloc(1280)], config)) events.push(r.event)
  assert.deepEqual(events, [450, 359, 450, 359])
})

test('invalid frames, unapproved credentials and unfinished streams fail safely', async () => {
  assert.throws(() => parseFrame(Buffer.alloc(10)))
  const bad = server(352, 'id', Buffer.alloc(4)).subarray(0, -1)
  assert.throws(() => parseFrame(bad))
  await assert.rejects(live('dialog', [], { key: 'fake' }).next(), /credentials/)
  const connect = mock((x, emit) => emit('{"event":"error","error":{"code":"invalid_api_key","message":"private"}}'))
  await assert.rejects(live('tts', ['hello'], { key: 'fake', connect }).next(), { code: 'authentication' })
  const control = new AbortController()
  const next = live('asr', [Buffer.alloc(8)], { key: 'fake', connect: mock(() => {}), signal: control.signal }).next()
  control.abort()
  await assert.rejects(next, /cancelled|timed out/)
})
