import test from 'node:test'
import assert from 'node:assert/strict'
import { synthesize } from '../lib/tts.mjs'
import { TTS, TTS_2 } from '../lib/common.mjs'

const audio = Buffer.from([1, 2, 3, 4])
function fakeFetch(input, init) {
  assert.equal(init.headers['X-Api-Key'], 'key')
  assert.match(input, /multi_female_tuanzi_v3_uranus_bigtts\/streaming$/)
  const lines = [
    { event: 'ready' }, { event: 'audio', audio: audio.toString('base64') },
    { event: 'final', is_final: true, reason: 'TTS_STREAM_FINAL_REASON_CLOSED' }
  ].map(x => JSON.stringify(x)).join('\n')
  return Promise.resolve(new Response(lines, { status: 200 }))
}
function fakeLegacyFetch(input, init) {
  assert.match(input, /openspeech\.bytedance\.com\/api\/v3\/tts\/unidirectional$/)
  assert.equal(init.headers['X-Api-Resource-Id'], 'seed-tts-2.0')
  const body = JSON.parse(init.body)
  assert.equal(body.req_params.speaker, 'zh_female_vv_uranus_bigtts')
  const lines = [
    { code: 0, data: audio.toString('base64') }, { code: 0, data: null, sentence: { words: [] } },
    { code: 20000000, usage: { text_words: 2 } }
  ].map(x => JSON.stringify(x)).join('\n')
  return Promise.resolve(new Response(lines, { status: 200 }))
}
function fakeLegacyFetchWithoutUsage(input, init) {
  const lines = JSON.stringify({ code: 0, data: audio.toString('base64') })
  return Promise.resolve(new Response(lines, { status: 200 }))
}
test('streams Doubao TTS JSONL as audio', async () => {
  const req = new Request('http://magpie/v1/audio/speech', {
    method: 'POST', body: JSON.stringify({ model: TTS, input: '你好', response_format: 'pcm' }),
    headers: { 'Content-Type': 'application/json' }
  })
  const r = await synthesize(req, 'key', fakeFetch)
  assert.equal(r.status, 200)
  assert.deepEqual(Buffer.from(await r.arrayBuffer()), audio)
})
test('adds a WAV header for wav output', async () => {
    const req = new Request('http://magpie/v1/audio/speech', {
      method: 'POST', body: JSON.stringify({ model: TTS, input: '你好', response_format: 'wav' }),
      headers: { 'Content-Type': 'application/json' }
    })
    const r = await synthesize(req, 'key', fakeFetch)
    const b = Buffer.from(await r.arrayBuffer())
    assert.equal(r.headers.get('content-type'), 'audio/wav')
    assert.equal(b.toString('ascii', 0, 4), 'RIFF')
    assert.equal(b.readUInt32LE(40), 4)
})
test('streams legacy Doubao TTS 2.0 JSONL as audio', async () => {
  const req = new Request('http://magpie/v1/audio/speech', {
    method: 'POST', body: JSON.stringify({ model: TTS_2, input: '你好', response_format: 'pcm' }),
    headers: { 'Content-Type': 'application/json' }
  })
  const r = await synthesize(req, 'key', fakeLegacyFetch)
  assert.deepEqual(Buffer.from(await r.arrayBuffer()), audio)
})
test('accepts a legacy stream that ends after its final audio chunk', async () => {
  const req = new Request('http://magpie/v1/audio/speech', {
    method: 'POST', body: JSON.stringify({ model: TTS_2, input: '你好', response_format: 'pcm' }),
    headers: { 'Content-Type': 'application/json' }
  })
  const r = await synthesize(req, 'key', fakeLegacyFetchWithoutUsage)
  assert.deepEqual(Buffer.from(await r.arrayBuffer()), audio)
})
