import { spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { check, deadline, Fault } from './common.mjs'

const demuxers = new Map(Object.entries({
  mp3: 'mp3', aac: 'aac', m4a: 'mov', mp4: 'mov', wav: 'wav', flac: 'flac',
  ogg: 'ogg', opus: 'ogg', webm: 'matroska'
}))

// Only a fixed demuxer, never a playlist, URL or user-provided file path.
// A private seekable input also handles M4A files with a trailing moov atom.
export async function convert(bytes, name, signal, maxSeconds = 60) {
  const format = demuxers.get(name.toLowerCase().split('.').pop())
  check(format, 'Use WAV, MP3, M4A, AAC, FLAC, Ogg, Opus or WebM.')
  const dir = await mkdtemp(join(tmpdir(), 'doubao-audio-'))
  const guard = deadline(signal, 45000)
  try {
    const source = join(dir, 'input')
    await writeFile(source, bytes, { mode: 0o600, signal: guard.signal })
    const pcm = await new Promise((resolve, reject) => {
      const ff = spawn('ffmpeg', [
        '-nostdin', '-v', 'error', '-xerror', '-threads', '1', '-protocol_whitelist', 'file',
        '-f', format, '-i', source, '-map', '0:a:0', '-vn', '-sn', '-dn', '-ac', '1',
        '-ar', '16000', '-t', String(maxSeconds + 1), '-f', 's16le', 'pipe:1'
      ], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, shell: false, signal: guard.signal,
        env: Object.fromEntries(Object.entries(process.env).filter(([k]) =>
          /^(PATH|SystemRoot|WINDIR|TMP|TEMP|TMPDIR|LANG)$/i.test(k))) })
      const parts = []
      let length = 0, failed
      ff.stdout.on('data', b => {
        length += b.length
        if (length <= maxSeconds * 32000) parts.push(b)
        else ff.kill()
      })
      ff.on('error', e => { failed = e.code })
      ff.on('close', status => {
        if (guard.signal.aborted) return reject(new Fault(504, 'Audio conversion cancelled.'))
        if (failed === 'ENOENT') return reject(new Fault(503, 'Install FFmpeg or send 16 kHz mono PCM WAV.'))
        if (length > maxSeconds * 32000) return reject(new Fault(413, 'Recording exceeds duration limit.'))
        if (failed || status !== 0 || !length) return reject(new Fault(400, 'Audio conversion failed.'))
        resolve(Buffer.concat(parts))
      })
    })
    return pcm
  } finally {
    guard.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}

export async function readBounded(request, limit) {
  const tooBig = () => new Fault(413, 'Recording exceeds upload limit.')
  if (Number(request.headers.get('content-length')) > limit) throw tooBig()
  const reader = request.body?.getReader()
  check(reader, 'Send an audio file.')
  let size = 0
  const buffers = []
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > limit) { await reader.cancel().catch(() => {}); throw tooBig() }
      buffers.push(value)
    }
    return Buffer.concat(buffers)
  } finally { reader.releaseLock() }
}
