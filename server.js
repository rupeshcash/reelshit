// Clip a permitted YouTube source or a local file. No npm dependencies.
import http from 'node:http'
import { execFile } from 'node:child_process'
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises'
import { createReadStream, createWriteStream, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, extname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'

const HOST = process.env.HOST || '127.0.0.1'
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
const exe = process.platform === 'win32' ? 'Scripts/yt-dlp.exe' : 'bin/yt-dlp'
const venv = fileURLToPath(new URL('./work/clip-tools/' + exe, import.meta.url))
const ytDlp = process.env.YT_DLP || (existsSync(venv) ? venv : 'yt-dlp')
const local = ['127.0.0.1', 'localhost', '::1'].includes(HOST)
const firebase = ['https://reelshit.web.app', 'https://reelshit.firebaseapp.com']
const exec = promisify(execFile)
const run = (cmd, args, signal) => exec(cmd, args, { windowsHide: true, signal, timeout: 600000 })

export function videoId(raw) {
  try {
    const u = new URL(raw)
    if (!['https:', 'http:'].includes(u.protocol)) return null
    const host = u.hostname.replace(/^(www|m|music)\./, '')
    let id
    if (host === 'youtu.be') id = u.pathname.split('/')[1]
    if (host === 'youtube.com') id = u.searchParams.get('v') || u.pathname.match(/^\/(shorts|embed|live)\/([^/]+)/)?.[2]
    return /^[\w-]{11}$/.test(id || '') ? id : null
  } catch { return null }
}

function ts(s) {
  const ticks = Math.round(s * 10)
  const h = Math.floor(ticks / 36000), m = Math.floor(ticks / 600) % 60
  return `${h}-${String(m).padStart(2, '0')}-${((ticks % 600) / 10).toFixed(1).padStart(4, '0')}`
}

async function download({ dir, id, start, end, kind, signal }) {
  const fmt = kind === 'audio' ? 'ba/b' : kind === 'frame' || kind === 'gif' ?
    'bv[height<=1080][ext=mp4]/bv[height<=1080]/b[height<=1080]' :
    'bv[height<=1080][ext=mp4]+ba[ext=m4a]/bv[height<=1080]+ba/b[height<=1080]'
  await run(ytDlp, [
    '--ignore-config', '--no-playlist', '--no-progress', '--js-runtimes', 'node',
    '--socket-timeout', '15', '--retries', '2', '--extractor-retries', '1',
    '--match-filter', '!is_live', '-f', fmt, '--merge-output-format', 'mp4',
    ...(process.env.YT_COOKIES_FILE ? ['--cookies', process.env.YT_COOKIES_FILE] : []),
    '--download-sections', `*${start.toFixed(3)}-${end.toFixed(3)}`, '--force-keyframes-at-cuts',
    '-o', join(dir, 'source.%(ext)s'), `https://www.youtube.com/watch?v=${id}`,
  ], signal)
  const name = (await readdir(dir)).find(f => /^source\.[a-z0-9]+$/i.test(f) && !f.endsWith('.part'))
  if (!name) throw new Error('No playable section')
  return join(dir, name)
}

async function encode({ src, out, kind, offset, duration, signal, fromLink }) {
  // Only accept self-contained media. Do not resolve external playlists.
  const input = ['-protocol_whitelist', 'file', '-format_whitelist', 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,mpeg,mpegts,mp3,ogg,wav,flac,aac']
  const probe = await run('ffprobe', ['-v', 'error', ...input, '-show_entries', 'stream=codec_name,codec_type', '-of', 'json', src], signal)
  const { streams } = JSON.parse(probe.stdout)
  const video = streams.find(s => s.codec_type === 'video')
  const audio = streams.find(s => s.codec_type === 'audio')
  if (kind === 'audio' ? !audio : !video) throw new Error('Missing media stream')

  const args = ['-v', 'error', '-nostdin', ...input, '-ss', String(offset), '-i', src, '-t', String(duration)]
  if (kind === 'video') {
    args.push('-map', '0:v:0', '-map', '0:a:0?')
    // Avoid encoding a second time when yt-dlp has already cut compatible streams.
    if (fromLink && video.codec_name === 'h264') args.push('-c:v', 'copy')
    else args.push('-vf', 'pad=ceil(iw/2)*2:ceil(ih/2)*2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'veryfast', '-crf', '17')
    if (fromLink && audio?.codec_name === 'aac') args.push('-c:a', 'copy')
    else args.push('-c:a', 'aac', '-b:a', '192k')
    args.push('-movflags', '+faststart')
  }
  if (kind === 'audio') args.push('-vn', '-c:a', 'libmp3lame', '-q:a', '2')
  if (kind === 'frame') args.push('-frames:v', '1', '-q:v', '2')
  if (kind === 'gif') args.push('-an', '-vf',
    'fps=12,scale=480:-1:flags=lanczos,split[a][b];[a]palettegen[p];[b][p]paletteuse')
  await run('ffmpeg', [...args, '-abort_on', 'empty_output', out], signal)
}

function send(res, code, text) {
  res.writeHead(code, { 'content-type': 'text/plain; charset=utf-8' })
  res.end(text)
}

function failure(res, err, fromLink) {
  // Never return or log stderr that can contain signed media links or credentials.
  if (err.code === 'ENOENT' && err.syscall?.startsWith('spawn')) {
    const dep = err.path === ytDlp ? 'yt-dlp' : 'FFmpeg and ffprobe'
    return send(res, 503, `Install or update ${dep} on the clipping server, then restart it.`)
  }
  if (err.killed) return send(res, 504, 'Timed out. Try a shorter selection or a local file.')
  if (/sign in|bot|403|restricted|private video|page needs to be reloaded/i.test(err.stderr || '')) {
    return send(res, 502, 'YouTube denied access from this server. Use your original file in local mode.')
  }
  if (!fromLink || /empty_output|nothing was encoded|Missing media|No playable section/i.test(err.message)) {
    return send(res, 422, 'No usable media for this selection. Check the file, stream type and start time.')
  }
  send(res, 502, 'Could not retrieve this clip. Check availability, update yt-dlp with EJS and Node 22+, or use a local file.')
}

export function createServer({ getVideo = download } = {}) {
  let jobs = 0
  async function cut(req, res, q) {
    const fromLink = req.method === 'GET'
    const id = fromLink ? videoId(q.get('url')) : 'local'
    const kind = q.get('format') ?? 'video'
    if (!id) return send(res, 400, 'Paste a YouTube link.')
    if (!Object.hasOwn(FORMATS, kind)) return send(res, 400, 'Unknown format.')
    const start = Number(q.get('start')), end = kind === 'frame' ? start + 1 : Number(q.get('end'))
    if (!(start >= 0 && end > start && end <= 1e7 && end - start >= 0.00099)) return send(res, 400, 'Check start and end times.')
    if (end - start > MAX_CLIP) return send(res, 400, `Clips are limited to ${MAX_CLIP} seconds.`)
    if (kind === 'gif' && end - start > 30) return send(res, 400, 'GIFs are limited to 30 seconds.')
    if (!fromLink) {
      if (!local) return send(res, 403, 'File import is only available on a local server.')
      if (req.headers['content-type'] !== 'application/octet-stream') return send(res, 415, 'Expected a raw media file.')
      if (!Number(req.headers['content-length'])) return send(res, 411, 'Expected a nonempty file with a known size.')
      if (Number(req.headers['content-length']) > 1024 ** 3) return send(res, 413, 'Files are limited to 1 GiB.')
    }
    if (jobs >= MAX_JOBS) return send(res, 429, 'Busy, try again in a moment.')

    jobs++
    let dir
    const controller = new AbortController()
    const signal = controller.signal
    res.on('close', () => controller.abort())
    try {
      dir = await mkdtemp(join(tmpdir(), 'reel-'))
      const src = fromLink ? await getVideo({ dir, id, start, end, kind, signal }) : join(dir, 'input')
      if (!fromLink) await pipeline(req, createWriteStream(src), { signal })
      const { ext, mime } = FORMATS[kind]
      const out = join(dir, `clip.${ext}`)
      await encode({ src, out, kind, fromLink, offset: fromLink ? 0 : start, duration: end - start, signal })
      const name = `${id}_${ts(start)}${kind === 'frame' ? '' : '_' + ts(end)}.${ext}`
      res.writeHead(200, {
        'content-type': mime,
        'content-length': (await stat(out)).size,
        'content-disposition': `attachment; filename="${name}"`,
      })
      await pipeline(createReadStream(out), res, { signal })
    } catch (err) {
      if (!res.headersSent && !res.destroyed) failure(res, err, fromLink)
    } finally {
      jobs--
      if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => console.warn('Temporary clip cleanup failed'))
    }
  }

  return http.createServer(async (req, res) => {
    try {
      const u = new URL(req.url, 'http://localhost')
      const origin = req.headers.origin
      if (local && !/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(req.headers.host || '')) return send(res, 403, 'Use localhost.')
      if (origin && origin !== `http://${req.headers.host}` && origin !== `https://${req.headers.host}`) {
        if (local || !firebase.includes(origin)) return send(res, 403, 'Use the clipping server directly.')
        res.setHeader('access-control-allow-origin', origin)
        res.setHeader('access-control-expose-headers', 'content-disposition')
        res.setHeader('vary', 'Origin')
      }
      res.setHeader('cache-control', 'no-store')
      if (u.pathname === '/api/cut' && ['GET', 'POST'].includes(req.method)) return await cut(req, res, u.searchParams)
      if (!['GET', 'HEAD'].includes(req.method)) return send(res, 405, 'Method not allowed.')
      if (u.pathname === '/health') {
        res.writeHead(200, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({ app: 'reelshit', ok: true, local }))
      }
      const path = u.pathname === '/' ? 'index.html' : u.pathname.slice(1)
      if (!/^[\w.-]+$/.test(path) || !TYPES[extname(path)]) return send(res, 404, 'Not found.')
      const body = await readFile(new URL(path, PUBLIC))
      res.writeHead(200, { 'content-type': TYPES[extname(path)] })
      res.end(body)
    } catch (err) {
      if (!res.headersSent && !res.destroyed) send(res, err.code === 'ENOENT' ? 404 : 400, 'Invalid request.')
    }
  })
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  createServer().listen(PORT, HOST, () => console.log(`reelshit at http://${HOST}:${PORT}`))
}
