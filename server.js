// reelshit: cut a section of a YouTube video and hand it back as a file.
// No dependencies: needs yt-dlp and ffmpeg on PATH (see Dockerfile).
import http from 'node:http'
import { spawn } from 'node:child_process'
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, extname } from 'node:path'

const PORT = Number(process.env.PORT) || 8080
const MAX_CLIP = Number(process.env.MAX_CLIP_SECONDS) || 600
const MAX_JOBS = Number(process.env.MAX_JOBS) || 2
const PUBLIC = new URL('./public/', import.meta.url)
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml' }
const FORMATS = {
  video: { ext: 'mp4', mime: 'video/mp4' },
  audio: { ext: 'mp3', mime: 'audio/mpeg' },
  gif: { ext: 'gif', mime: 'image/gif' },
  frame: { ext: 'jpg', mime: 'image/jpeg' },
}
let jobs = 0

const run = (cmd, args) =>
  new Promise((ok, fail) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'] })
    let err = ''
    p.stderr.on('data', (d) => (err = (err + d).slice(-2000)))
    p.on('error', fail)
    p.on('close', (code) => (code === 0 ? ok() : fail(new Error(err.trim().split('\n').pop() || `${cmd} failed`))))
  })

const videoId = (raw) => {
  try {
    const u = new URL(raw)
    const host = u.hostname.replace(/^(www|m|music)\./, '')
    let id = null
    if (host === 'youtu.be') id = u.pathname.slice(1)
    else if (host === 'youtube.com') id = u.searchParams.get('v') || u.pathname.match(/^\/(shorts|embed|live)\/([^/]+)/)?.[2]
    return id && /^[\w-]{11}$/.test(id) ? id : null
  } catch {
    return null
  }
}

const ts = (s) => {
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = (s % 60).toFixed(1)
  return `${h}:${String(m).padStart(2, '0')}:${sec.padStart(4, '0')}`
}

async function cut(res, q) {
  const id = videoId(q.get('url') || '')
  const start = Number(q.get('start')), end = Number(q.get('end'))
  const kind = FORMATS[q.get('format')] ? q.get('format') : 'video'
  if (!id) return send(res, 400, 'not a youtube link')
  if (!(start >= 0) || !(end > start)) return send(res, 400, 'end must be after start')
  if (kind !== 'frame' && end - start > MAX_CLIP) return send(res, 400, `clips are limited to ${MAX_CLIP / 60} minutes`)
  if (kind === 'gif' && end - start > 30) return send(res, 400, 'gifs are limited to 30 seconds')
  if (jobs >= MAX_JOBS) return send(res, 429, 'busy, try again in a moment')

  jobs++
  const dir = await mkdtemp(join(tmpdir(), 'reel-'))
  try {
    const to = kind === 'frame' ? start + 1 : end
    const fmt = kind === 'audio' ? 'ba/b' : 'bv*[height<=1080][ext=mp4]+ba[ext=m4a]/bv*[height<=1080]+ba/b'
    // cloud IPs get YouTube's bot check on the default client; try the others in turn
    const clients = (process.env.YT_CLIENTS || 'tv,mweb,web_safari,android_vr,default').split(',')
    let lastErr
    for (const client of clients) {
      try {
        await run('yt-dlp', [
          '--no-playlist', '--no-warnings', '-f', fmt, '--merge-output-format', 'mp4',
          '--extractor-args', `youtube:player_client=${client}`,
          ...(process.env.YT_COOKIES_FILE ? ['--cookies', process.env.YT_COOKIES_FILE] : []),
          '--download-sections', `*${ts(start)}-${ts(to)}`, '--force-keyframes-at-cuts',
          '-o', join(dir, 'src.%(ext)s'), `https://www.youtube.com/watch?v=${id}`,
        ])
        lastErr = null
        break
      } catch (e) {
        console.error(id, client, e.message)
        lastErr = e
      }
    }
    if (lastErr) throw lastErr
    const src = join(dir, (await readdir(dir)).find((f) => f.startsWith('src.')))
    const out = join(dir, `clip.${FORMATS[kind].ext}`)
    if (kind === 'video') await run('ffmpeg', ['-y', '-i', src, '-c', 'copy', '-movflags', '+faststart', out])
    if (kind === 'audio') await run('ffmpeg', ['-y', '-i', src, '-vn', '-c:a', 'libmp3lame', '-q:a', '2', out])
    if (kind === 'frame') await run('ffmpeg', ['-y', '-i', src, '-frames:v', '1', '-q:v', '2', out])
    if (kind === 'gif')
      await run('ffmpeg', ['-y', '-i', src, '-vf',
        'fps=12,scale=480:-1:flags=lanczos,split[a][b];[a]palettegen[p];[b][p]paletteuse', out])

    const name = `${id}_${ts(start).replace(/:/g, '-')}_${ts(end).replace(/:/g, '-')}.${FORMATS[kind].ext}`
    res.writeHead(200, {
      'content-type': FORMATS[kind].mime,
      'content-length': (await stat(out)).size,
      'content-disposition': `attachment; filename="${name}"`,
    })
    await new Promise((ok) => createReadStream(out).pipe(res).on('finish', ok).on('error', ok))
  } catch (e) {
    console.error(id, e.message)
    if (!res.headersSent) send(res, 502, /sign in|bot/i.test(e.message) ? 'youtube blocked this server, try again later' : 'could not cut that video')
  } finally {
    jobs--
    rm(dir, { recursive: true, force: true })
  }
}

function send(res, code, text) {
  res.writeHead(code, { 'content-type': 'text/plain; charset=utf-8' })
  res.end(text)
}

http
  .createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x')
    // the page may be served from Firebase Hosting (reelshit.web.app), a different origin
    res.setHeader('access-control-allow-origin', '*')
    res.setHeader('access-control-expose-headers', 'content-disposition')
    if (u.pathname === '/api/cut') return cut(res, u.searchParams)
    if (u.pathname === '/health') return send(res, 200, 'ok')
    const path = u.pathname === '/' ? 'index.html' : u.pathname.slice(1)
    if (!/^[\w.-]+$/.test(path) || !TYPES[extname(path)]) return send(res, 404, 'not found')
    try {
      const body = await readFile(new URL(path, PUBLIC))
      res.writeHead(200, { 'content-type': TYPES[extname(path)] })
      res.end(body)
    } catch {
      send(res, 404, 'not found')
    }
  })
  .listen(PORT, () => console.log(`reelshit on :${PORT}`))
