import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { once } from 'node:events'
import { runInNewContext } from 'node:vm'
import { createServer, videoId } from '../server.js'

let server, base, dir, media, src
const target = 'https://youtu.be/12345678901'
const upload = body => ({ method: 'POST', body, headers: { 'content-type': 'application/octet-stream' } })
const ffmpeg = args => execFileSync('ffmpeg', ['-nostdin', '-v', 'error', ...args], { windowsHide: true })

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'clip-test-'))
  src = join(dir, 'test.mp4')
  // First second red and second blue so incorrect seeking cannot pass.
  ffmpeg(['-f', 'lavfi', '-i', 'color=c=red:s=160x90:d=1[a];color=c=blue:s=160x90:d=1[b];[a][b]concat=n=2:v=1:a=0',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-c:v', 'libx264', '-c:a', 'aac', src])
  media = await readFile(src)
  server = createServer({ getVideo: async ({ id, start, end }) => {
    if (id === '00000000000') throw Object.assign(new Error('private details'), { stderr: 'Sign in to confirm' })
    assert.equal(id, '12345678901')
    assert.equal(start, 0)
    assert.equal(end, 2)
    return src
  } })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  base = 'http://127.0.0.1:' + server.address().port
})

after(async () => {
  server?.close()
  if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 3 })
})

test('validates URLs before starting a job', () => {
  for (const url of [target, 'https://m.youtube.com/watch?v=12345678901', 'https://www.youtube.com/shorts/12345678901?t=5']) {
    assert.equal(videoId(url), '12345678901')
  }
  for (const url of ['https://not.youtube.com/watch?v=12345678901', 'file://youtube.com/watch?v=12345678901', 'https://youtu.be/short']) {
    assert.equal(videoId(url), null)
  }
})

test('serves local UI and status', async () => {
  assert.deepEqual(await (await fetch(base + '/health')).json(), { app: 'reelshit', ok: true, local: true })
  assert.match(await (await fetch(base)).text(), /clip\.js/)
  assert.equal((await fetch(base + '/clip.js')).status, 200)
  assert.equal((await fetch(base + '/server.js')).status, 404)
  assert.equal((await fetch(base + '/health', { headers: { origin: 'https://example.com' } })).status, 403)
})

test('127.0.0.1 UI keeps requests local and clears stale selections', async () => {
  const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8')
  const js = await readFile(new URL('../public/clip.js', import.meta.url), 'utf8')
  const fields = Object.fromEntries([...html.matchAll(/id="([^"]+)"/g)].map(m => [m[1], {
    style: {}, classList: { add() { this.on = true }, remove() { this.on = false } },
    addEventListener(name, fn) { this[name] = fn },
  }]))
  const document = {
    getElementById(id) { return fields[id] }, querySelectorAll() { return [] }, querySelector() { return null },
    addEventListener() {}, createElement() { return {} }, head: { append() {} },
  }
  const requests = []
  async function fetch(url, params) {
    requests.push({ url, params })
    return { ok: false, json() { return { local: true } }, text() { return 'No network.' } }
  }
  runInNewContext(js, { document, location: { hostname: '127.0.0.1' }, setInterval() {}, fetch, window: {}, URL, URLSearchParams, AbortController })
  fields.format.value = 'video'
  fields.url.input({ target: { value: target + '?t=1m20s' } })
  assert.equal(fields.start.value, '1:20.0')
  assert.equal(fields.end.value, '1:30.0')
  await fields.go.click()
  assert.ok(requests[1].url.startsWith('/api/cut?start=80.0&end=90.0'))
  fields.url.input({ target: { value: target + '?t=3' } })
  assert.equal(fields.start.value, '0:03.0')
  fields.url.input({ target: { value: 'invalid' } })
  assert.equal(fields.panel.classList.on, false)
  await fields.go.click()
  assert.equal(requests.length, 2)
  fields.file.files = [new File(['123'], 'test.mp4', { type: 'video/mp4' })]
  fields.file.onchange()
  assert.equal(fields.media.hidden, false)
  await fields.go.click()
  assert.equal(requests[2].params.method, 'POST')
  assert.equal(requests[2].params.body.name, 'test.mp4')
  URL.revokeObjectURL(fields.media.src)
})

test('rejects bad inputs before download', async () => {
  for (const query of ['end=1&format=constructor', 'start=1&end=0', 'end=601', 'end=31&format=gif', 'end=Infinity', 'start=-1&end=1']) {
    assert.equal((await fetch(base + '/api/cut?url=' + target + '&' + query)).status, 400)
  }
  assert.equal((await fetch(base + '/api/cut?end=1', upload('not media'))).status, 422)
  assert.equal((await fetch(base + '/api/cut?start=9&end=10', upload(media))).status, 422)
})

test('link route works with a simulated download and reports upstream refusal', async () => {
  const ok = await fetch(base + '/api/cut?url=' + target + '&end=2')
  assert.equal(ok.status, 200)
  assert.ok((await ok.arrayBuffer()).byteLength > 1000)
  const blocked = await fetch(base + '/api/cut?url=https://youtu.be/00000000000&end=2')
  assert.equal(blocked.status, 502)
  assert.match(await blocked.text(), /^YouTube denied access/)
})

for (const [kind, ext, codecs] of [
  ['video', 'mp4', ['h264', 'aac']], ['audio', 'mp3', ['mp3']], ['gif', 'gif', ['gif']], ['frame', 'jpg', ['mjpeg']],
]) {
  test('cuts and decodes ' + kind + ' from local file', async () => {
    const query = 'start=1.1&format=' + kind + (kind === 'frame' ? '' : '&end=1.8')
    const res = await fetch(base + '/api/cut?' + query, upload(media))
    assert.equal(res.status, 200)
    assert.ok(res.headers.get('content-disposition').endsWith('.' + ext + '"'))
    const path = join(dir, 'out.' + ext)
    await writeFile(path, new Uint8Array(await res.arrayBuffer()))
    const info = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-of', 'json', '-show_streams', '-show_format', path]))
    assert.deepEqual(info.streams.map(s => s.codec_name), codecs)
    if (kind !== 'frame') assert.ok(Math.abs(Number(info.format.duration) - 0.7) < 0.13)
    if (kind !== 'audio') {
      const [red, green, blue] = ffmpeg(['-i', path, '-vf', 'scale=1:1', '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'])
      assert.ok(red < 20 && green < 20 && blue > 230)
    }
  })
}
