const $ = id => document.getElementById(id)
const api = ['reelshit.web.app', 'reelshit.firebaseapp.com'].includes(location.hostname)
  ? document.querySelector('meta[name=api]').content : ''
let player, duration = 0, previewEnd = null, link = '', file = null, request = null
const media = $('media')
const local = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)
if (local) {
  fetch('/health').then(r => r.json()).then(info => {
    if (info.local) {
      $('choose').hidden = false
      $('source').textContent = 'Files stay on this computer · 1 GiB per file'
    }
  }).catch(() => say('Start the local clipping server to open files.', true))
}

const parse = s => {
  s = String(s).trim()
  if (!/^(?:\d+:){0,2}\d+(?:\.\d+)?$/.test(s)) return NaN
  return s.split(':').reduce((t, p) => t * 60 + Number(p), 0)
}
const fmt = t => {
  t = Math.max(0, Math.round(t * 10) / 10)
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = (t % 60).toFixed(1).padStart(4, '0')
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`
}
const idOf = raw => {
  try {
    const u = new URL(raw.trim())
    const host = u.hostname.replace(/^(www|m|music)\./, '')
    if (!['https:', 'http:'].includes(u.protocol) || !['youtu.be', 'youtube.com'].includes(host)) return null
    const id = host === 'youtu.be' ? u.pathname.split('/')[1]
      : u.searchParams.get('v') || u.pathname.match(/^\/(shorts|embed|live)\/([^/]+)/)?.[2]
    const time = u.searchParams.get('t') || u.searchParams.get('start') || '0'
    const units = time.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/)
    const t = units ? 3600 * Number(units[1] || 0) + 60 * Number(units[2] || 0) + Number(units[3] || 0) : parse(time)
    return /^[\w-]{11}$/.test(id || '') ? { id, t: Number.isFinite(t) ? t : 0 } : null
  } catch { return null }
}
const get = k => parse($(k).value)
const put = (k, t) => { if (Number.isFinite(t)) { $(k).value = fmt(Math.min(t, duration || t)); draw() } }
const say = (text, err) => { $('msg').textContent = text; $('msg').className = 'msg' + (err ? ' err' : '') }
const current = () => file ? media.currentTime : player?.getCurrentTime?.()
const seek = t => { if (file) media.currentTime = t; else player?.seekTo?.(t, true) }
const pause = () => { if (file) media.pause(); else player?.pauseVideo?.() }
const play = () => { if (file) media.play().catch(previewError); else player?.playVideo?.() }
const previewError = () => say('Preview unavailable. You can still enter times and try a download.', true)

function draw() {
  const a = get('start'), b = get('end')
  const frame = $('format').value === 'frame'
  $('dur').textContent = frame ? '1 frame at start' : b > a ? (b - a).toFixed(1) + 's' : 'End must be after start'
  if (duration) {
    $('sel').style.left = Math.min(100, a / duration * 100) + '%'
    $('sel').style.width = Math.max(0, (Math.min(b, duration) - a) / duration * 100) + '%'
  }
}

function reset() {
  request?.abort()
  pause()
  if (file) {
    URL.revokeObjectURL(media.src)
    media.removeAttribute('src')
    media.load()
    media.hidden = true
  }
  file = null
  link = ''
  previewEnd = null
  duration = 0
  window.onYouTubeIframeAPIReady = null
  $('panel').classList.remove('on')
  $('head').style.left = $('sel').style.width = '0%'
  $('now').textContent = '0:00.0'
  $('source').textContent = ''
  say('')
}

function load(raw) {
  reset()
  const v = idOf(raw)
  if (!v) { if (raw.trim()) say('Enter a valid YouTube link.', true); return }
  link = `https://www.youtube.com/watch?v=${v.id}`
  $('panel').classList.add('on')
  $('yt').hidden = false
  const start = () => {
    if (player?.cueVideoById) { player.cueVideoById({ videoId: v.id, startSeconds: v.t }); return }
    player?.destroy?.()
    player = new YT.Player('yt', {
      videoId: v.id, playerVars: { start: Math.floor(v.t), rel: 0, playsinline: 1, origin: location.origin },
      events: { onReady: ready, onStateChange: ready, onError: () => { if (link) previewError() } },
    })
  }
  if (window.YT?.Player) start()
  else {
    window.onYouTubeIframeAPIReady = start
    if (!document.querySelector('script[src*="iframe_api"]')) {
      const s = document.createElement('script')
      s.src = 'https://www.youtube.com/iframe_api'
      s.onerror = () => { s.remove(); if (link) previewError() }
      document.head.append(s)
    }
  }
  put('start', v.t); put('end', v.t + 10)
}

function ready() {
  const d = file ? media.duration : player?.getDuration?.()
  if (d && Number.isFinite(d) && d !== duration) {
    duration = d
    if (get('end') > d) put('end', d)
    draw()
  }
}

$('choose').onclick = () => $('file').click()
$('file').onchange = () => {
  const selected = $('file').files[0]
  if (!selected) return
  reset()
  $('file').value = $('url').value = ''
  if (selected.size > 1024 ** 3) return say('Choose a file up to 1 GiB.', true)
  file = selected
  $('source').textContent = file.name + ' · local file'
  $('panel').classList.add('on')
  $('yt').hidden = true
  media.hidden = false
  media.src = URL.createObjectURL(file)
  if (file.type.startsWith('audio/')) $('format').value = 'audio'
  put('start', 0); put('end', 10)
}
media.onloadedmetadata = ready
media.onerror = () => { if (file) previewError() }

setInterval(() => {
  const t = current()
  if (!Number.isFinite(t)) return
  $('now').textContent = fmt(t) + (duration ? ' / ' + fmt(duration) : '')
  if (duration) $('head').style.left = (t / duration) * 100 + '%'
  if (previewEnd != null && t >= previewEnd) { pause(); previewEnd = null }
}, 100)

$('url').addEventListener('input', e => load(e.target.value))
$('format').onchange = draw
document.querySelectorAll('[data-nudge]').forEach(b =>
  b.addEventListener('click', () => {
    const k = b.dataset.nudge
    if (Number.isFinite(get(k))) { put(k, get(k) + Number(b.dataset.d)); seek(get(k)) }
  }))
document.querySelectorAll('[data-set]').forEach(b =>
  b.addEventListener('click', () => put(b.dataset.set, current())))
;['start', 'end'].forEach(k => {
  $(k).addEventListener('input', draw)
  $(k).addEventListener('change', () => { const t = get(k); if (Number.isFinite(t)) { put(k, t); seek(get(k)) } })
})
$('bar').addEventListener('click', e => {
  if (!duration) return
  const r = $('bar').getBoundingClientRect()
  seek(((e.clientX - r.left) / r.width) * duration)
})
$('preview').addEventListener('click', () => {
  if (!Number.isFinite(current())) return previewError()
  const a = get('start'), b = get('end')
  if (!(b > a)) return say('End must be after start.', true)
  seek(a); play(); previewEnd = b
})
$('go').addEventListener('click', async () => {
  const a = get('start'), b = get('end'), format = $('format').value
  if (!link && !file) return say('Paste a YouTube link or choose a local file.', true)
  if (!(a >= 0) || (duration && a >= duration)) return say('Check the start time.', true)
  if (format !== 'frame' && !(b > a)) return say('End must be after start.', true)
  $('go').disabled = true
  say('Cutting your selection…')
  request = new AbortController()
  try {
    const q = new URLSearchParams({ start: a.toFixed(1), end: b.toFixed(1), format })
    const options = { signal: request.signal }
    if (file) Object.assign(options, { method: 'POST', body: file, headers: { 'content-type': 'application/octet-stream' } })
    else q.set('url', link)
    const res = await fetch(api + '/api/cut?' + q, options)
    if (!res.ok) throw new Error((await res.text()).slice(0, 240))
    const blob = await res.blob()
    const name = (res.headers.get('content-disposition') || '').match(/filename="(.+)"/)?.[1] || 'clip'
    const el = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: name })
    el.click(); setTimeout(() => URL.revokeObjectURL(el.href), 30000)
    say('Download ready · ' + name)
  } catch (e) {
    if (e.name !== 'AbortError') say(e.message || 'Download failed.', true)
  } finally { $('go').disabled = false; request = null }
})
document.addEventListener('keydown', e => {
  if (['INPUT', 'SELECT', 'VIDEO'].includes(e.target.tagName) || !Number.isFinite(current())) return
  if (e.key === 'i') put('start', current())
  if (e.key === 'o') put('end', current())
  if (e.key === ' ' && e.target.tagName !== 'BUTTON') {
    e.preventDefault()
    const playing = file ? !media.paused : player.getPlayerState() === 1
    if (playing) pause()
    else play()
  }
})
