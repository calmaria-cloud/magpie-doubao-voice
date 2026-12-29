import test from 'node:test'
import assert from 'node:assert/strict'
import { readPCM, packet, result, resources } from '../lib/asr.mjs'
import { gunzipSync } from 'node:zlib'
test('reads strict mono 16 kHz PCM WAV', () => {
  const b = Buffer.alloc(48); b.write('RIFF'); b.writeUInt32LE(40, 4); b.write('WAVEfmt ', 8)
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22)
  b.writeUInt32LE(16000, 24); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34)
  b.write('data', 36); b.writeUInt32LE(4, 40); b.writeInt16LE(1, 44); b.writeInt16LE(-1, 46)
  assert.equal(readPCM(b, 'x.wav').length, 4)
})
test('builds and parses final ASR packet', () => {
  const body = Buffer.from(JSON.stringify({ result: { text: '你好' } }))
  const p = packet(0x92, body)
  assert.equal(result(p), '你好')
})
test('rejects stereo WAV', () => {
  const b = Buffer.alloc(48); b.write('RIFF'); b.writeUInt32LE(40, 4); b.write('WAVEfmt ', 8)
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(2, 22)
  b.writeUInt32LE(16000, 24); b.writeUInt16LE(4, 32); b.writeUInt16LE(16, 34)
  b.write('data', 36); b.writeUInt32LE(4, 40)
  assert.throws(() => readPCM(b, 'x.wav'))
})
test('exposes current and legacy ASR resources', () => {
  assert.equal(resources['doubao-seed-asr-2.0'], 'volc.seedasr.sauc.duration')
  assert.equal(resources['doubao-seed-asr-2.0-concurrent'], 'volc.seedasr.sauc.concurrent')
  assert.equal(resources['doubao-seed-asr-1.0'], 'volc.bigasr.sauc.duration')
  assert.equal(resources['doubao-seed-asr-1.0-concurrent'], 'volc.bigasr.sauc.concurrent')
})
