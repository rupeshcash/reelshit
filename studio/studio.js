'use strict'
const $ = (id) => document.getElementById(id)
const project = new URLSearchParams(location.search).get('p') || 'first-cut'
const url = (op, params = {}) => '/' + op + '?' + new URLSearchParams({ p: project, ...params })
const video = $('monitor')
const copy = structuredClone
const esc = (s) =>
  String(s).replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  )
const clamp = (v, a, b) => Math.min(Math.max(v, a), b)
const span = (s) => s.end - s.start
const sum = (shots) => shots.reduce((n, s) => n + span(s), 0)
const stamp = (t) =>
  (Math.floor(t / 60) + '').padStart(2, '0') +
  ':' +
  (Math.floor(t % 60) + '').padStart(2, '0') +
  '.' +
  ((Math.floor(t * 100) % 100) + '').padStart(2, '0')
const styles = {
  natural: 'none',
  cinema: 'contrast(1.10) saturate(0.82) sepia(0.08)',
  warm: 'sepia(0.24) saturate(1.14)',
  cool: 'saturate(0.86) contrast(1.04) hue-rotate(-8deg)',
  mono: 'grayscale(1) contrast(1.08)',
}
let state,
  cut,
  draft,
  before = false,
  busy = false,
  playing = false,
  time = 0,
  selected = -1,
  cue = -1
let players = [],
  activeSrc = '',
  pendingTime = 0,
  previousLength = 0
const asset = (src) => state.assets.find((a) => a.src === src)
const total = () => sum(cut.shots)
const offset = (i) => sum(cut.shots.slice(0, i))
let pin = null
const shot = () => cut?.shots[selected]
const sourceTime = () => clamp(shot().start + time - offset(selected), shot().start, shot().end)
const locked = () => busy || !!draft
function status(text, error = false) {
  $('status').textContent = text
  $('status').classList.toggle('error', error)
}
async function api(op, body, query = {}) {
  const res = await fetch(
    url(op, query),
    body === undefined
      ? {}
      : {
          method: 'POST',
          headers: { 'X-Reelshit': 'studio' },
          body: body instanceof File ? body : JSON.stringify(body),
        },
  )
  const data = await res.json()
  if (!res.ok) throw Error(data.error || 'Request failed')
  return data
}
async function task(message, fn) {
  if (busy) return
  stop()
  busy = true
  controls()
  document.body.classList.add('busy')
  const start = performance.now()
  const update = () => status(message + ' · ' + Math.floor((performance.now() - start) / 1000) + 's')
  update()
  const timer = setInterval(update, 1000)
  try {
    const result = await fn()
    status((result || 'Saved locally') + ' · ' + ((performance.now() - start) / 1000).toFixed(1) + 's')
  } catch (e) {
    status(e.message, true)
    if (state) refresh()
  } finally {
    clearInterval(timer)
    busy = false
    document.body.classList.remove('busy')
    controls()
  }
}
function controls() {
  const empty = !cut?.shots.length
  for (const id of [
    'size',
    'fps',
    'ask',
    'import',
    'start',
    'youtube',
    'newProject',
    'projects',
    'prompt',
    'frames',
  ])
    $(id).disabled = locked()
  for (const id of ['prev', 'next', 'play', 'still', 'scrub', 'markIn', 'markOut', 'in', 'out', 'proof'])
    $(id).disabled = busy || empty
  $('export').disabled = locked() || empty
  $('split').disabled = locked() || empty
  $('undo').disabled = locked() || !state?.undo
  $('redo').disabled = locked() || !state?.redo
  $('ask').disabled = locked() || !state?.codex || !state?.assets.length
  $('review').hidden = $('compare').hidden = !draft
  $('compare').textContent = before ? 'Show edit' : 'Show before'
  $('mode').textContent = draft ? (before ? 'Before' : 'Proposed') : 'Monitor'
  $('mode').classList.toggle('active', !!draft)
  for (const el of document.querySelectorAll(
    '#assets button,#inspector input,#inspector select,#inspector button',
  ))
    el.disabled = locked()
  for (const id of ['accept', 'discard', 'compare']) $(id).disabled = busy
}
function dialog(title, html) {
  $('title').textContent = title
  $('content').innerHTML = html
  $('modal').showModal()
}
$('close').onclick = () => $('modal').close()
$('modal').onclose = () => $('content').replaceChildren()
function sync(data) {
  state = { ...state, ...data }
  refresh()
}
function refresh() {
  stop()
  clearPin()
  cut = copy(draft && !before ? draft.cut : state.cut)
  const duration = total()
  if (!previousLength || Math.abs(Number($('out').value) - previousLength) < 0.001) {
    $('out').value = duration
  }
  $('out').value = duration ? Math.min(duration, Number($('out').value)).toFixed(3) : 0
  if (Number($('in').value) >= Number($('out').value)) $('in').value = 0
  previousLength = duration
  markRange()
  for (const [id, value] of [
    ['size', cut.width + 'x' + cut.height],
    ['fps', cut.fps],
  ]) {
    if (![...$(id).options].some((o) => o.value == value)) $(id).add(new Option(value, value))
    $(id).value = value
  }
  for (const p of players) {
    p.pause()
    p.removeAttribute('src')
    p.load()
  }
  players = cut.cues.map((c) => {
    const player = new Audio()
    player.preload = 'metadata'
    player.src = url(asset(c.src).preview)
    return player
  })
  $('empty').hidden = !!duration
  $('gate').hidden = !duration
  if (!duration) {
    video.removeAttribute('src')
    video.load()
    activeSrc = ''
  }
  $('total').textContent = stamp(duration)
  $('scrub').max = duration || 1
  $('ruler').innerHTML = Array.from(
    { length: 5 },
    (_, i) => `<span>${stamp((duration * i) / 4).slice(0, duration < 4 ? -1 : -3)}</span>`,
  ).join('')
  $('visual').innerHTML =
    cut.shots
      .map(
        (s, i) =>
          `<button data-shot="${i}" title="${esc(asset(s.src).name)}" class="clip" style="width:${(span(s) / duration) * 100}%">${i + 1} · ${esc(asset(s.src).name)}</button>`,
      )
      .join('') || '<span class="placeholder">Picture</span>'
  $('sound').innerHTML =
    cut.cues
      .map(
        (c, i) =>
          `<button data-cue="${i}" class="clip" style="margin-left:${(c.at / duration) * 100}%;width:${(Math.min(span(c), duration - c.at) / duration) * 100}%">♫ ${esc(asset(c.src).name)}</button>`,
      )
      .join('') || '<div class="placeholder">Audio cues</div>'
  bin()
  if (cue >= cut.cues.length) cue = -1
  seek(Math.min(time, Math.max(0, duration - 0.00001)))
  inspect()
  controls()
}
function bin() {
  $('count').textContent = state.assets.length
  $('assets').innerHTML = state.assets
    .map(
      (a, i) => `<div class="asset">
    ${a.width ? `<img alt="" loading="lazy" src="${url('frame', { src: a.src, t: a.duration * 0.25 })}">` : ''}
    <b title="${esc(a.name)}">${esc(a.name)}</b>
    <small>${a.width ? a.width + '×' + a.height : 'Audio'} · ${stamp(a.duration)}</small>
    <div class="row">
    ${a.width ? `<button data-add="${i}">＋ Shot</button><button data-sheet="${i}">Sheet</button>` : ''}
    ${a.width && shotIsAvailable(a) ? `<button data-replace="${i}" title="Replace picture and keep the original sound">Replace</button>` : ''}
    ${a.audio ? `<button data-mix="${i}">＋ Cue</button>` : ''}
    ${a.preview === a.src ? `<button data-proxy="${i}" title="Build a browser-friendly copy">Proxy</button>` : ''}
    </div></div>`,
    )
    .join('')
}
function shotIsAvailable(a) {
  return cut.shots.some((s) => s.src !== a.src)
}
function clearPin() {
  pin = null
  $('pin').hidden = $('unpin').hidden = true
  $('hint').hidden = false
}
$('unpin').onclick = clearPin
$('gate').onclick = (e) => {
  if (locked() || !shot()) return
  stop()
  const rect = video.getBoundingClientRect()
  pin = { time, x: (e.clientX - rect.left) / rect.width, y: (e.clientY - rect.top) / rect.height }
  const box = $('gate').getBoundingClientRect()
  Object.assign($('pin').style, {
    left: (100 * (e.clientX - box.left)) / box.width + '%',
    top: (100 * (e.clientY - box.top)) / box.height + '%',
  })
  $('pin').hidden = $('unpin').hidden = false
  $('hint').hidden = true
  $('unpin').textContent = 'Point at ' + stamp(time) + '  ×'
  $('prompt').focus()
}
function geometry() {
  if (!shot()) return
  const box = $('stage'),
    gate = $('gate'),
    s = shot(),
    a = asset(s.src)
  const fit = Math.min(box.clientWidth / cut.width, box.clientHeight / cut.height)
  const w = cut.width * fit,
    h = cut.height * fit
  const scale = Math.max(w / a.width, h / a.height) * s.zoom
  Object.assign(gate.style, { width: w + 'px', height: h + 'px' })
  Object.assign(video.style, {
    width: a.width * scale + 'px',
    height: a.height * scale + 'px',
    left: (w - a.width * scale) * s.x + 'px',
    top: (h - a.height * scale) * s.y + 'px',
    filter: styles[s.look],
  })
  video.volume = s.volume
}
new ResizeObserver(geometry).observe($('stage'))
function sound(force = false) {
  cut.cues.forEach((c, i) => {
    const p = players[i],
      delta = time - c.at
    if (delta < 0 || delta >= span(c)) {
      p.pause()
      return
    }
    p.volume = c.volume * (c.fade ? Math.min(1, delta / c.fade, (span(c) - delta) / c.fade) : 1)
    if (force || Math.abs(p.currentTime - c.start - delta) > 0.12) p.currentTime = c.start + delta
    if (playing && p.paused) p.play().catch(() => {})
  })
}
function clock() {
  if (pin && Math.abs(pin.time - time) > 0.001) clearPin()
  $('clock').value = stamp(time)
  $('scrub').value = time
  $('needle').style.left = (time / (total() || 1)) * 100 + '%'
  $('target').textContent = shot() ? 'Shot ' + (selected + 1) : ''
}
function seek(t) {
  time = clamp(t, 0, total())
  const old = selected
  selected = cut.shots.findIndex((_, i) => offset(i + 1) > time + 1e-7)
  if (selected < 0) selected = cut.shots.length - 1
  clock()
  if (!shot()) return
  const src = asset(shot().src).preview
  pendingTime = sourceTime()
  if (activeSrc !== src) {
    activeSrc = src
    video.src = url(src)
  }
  if (video.readyState >= 1) video.currentTime = pendingTime
  geometry()
  sound(true)
  if (old !== selected) inspect()
  if (playing) resume()
}
video.onloadedmetadata = () => {
  video.currentTime = pendingTime
}
video.onerror = () => {
  if (activeSrc) {
    stop()
    status('Preview unavailable. Select Proxy under the source and retry.', true)
  }
}
function stop() {
  playing = false
  video.pause()
  players.forEach((p) => p.pause())
  $('play').textContent = '▶'
  cancelAnimationFrame(tick.id)
}
function advance() {
  if (!playing) return
  if (selected + 1 >= cut.shots.length) {
    stop()
    time = total()
    clock()
  } else seek(offset(selected + 1))
}
function tick() {
  if (!playing) return
  if (!video.seeking && video.readyState >= 2) {
    if (video.currentTime >= shot().end) {
      advance()
      return
    }
    time = offset(selected) + Math.max(0, video.currentTime - shot().start)
    clock()
    sound()
  }
  tick.id = requestAnimationFrame(tick)
}
function resume() {
  cancelAnimationFrame(tick.id)
  video
    .play()
    .then(() => {
      if (playing) {
        sound(true)
        cancelAnimationFrame(tick.id)
        tick.id = requestAnimationFrame(tick)
      }
    })
    .catch((e) => {
      if (e.name !== 'AbortError') {
        stop()
        status('Playback failed. Try building a proxy.', true)
      }
    })
}
video.onended = advance
$('play').onclick = () => {
  if (playing) return stop()
  if (time >= total() - 0.001) seek(0)
  playing = true
  $('play').textContent = 'Ⅱ'
  resume()
}
function jump(t) {
  stop()
  cue = -1
  seek(t)
  inspect()
}
$('prev').onclick = () => jump(time - 1 / cut.fps)
$('next').onclick = () => jump(time + 1 / cut.fps)
$('scrub').oninput = (e) => jump(Number(e.target.value))
$('visual').onclick = (e) => {
  if (e.target.dataset.shot != null) jump(offset(+e.target.dataset.shot))
}
$('sound').onclick = (e) => {
  if (busy || e.target.dataset.cue == null) return
  stop()
  cue = +e.target.dataset.cue
  seek(cut.cues[cue].at)
  inspect()
}
function markRange() {
  const t = total() || 1
  const a = clamp(+$('in').value, 0, t),
    b = clamp(+$('out').value, 0, t)
  Object.assign($('marked').style, {
    left: (a / t) * 100 + '%',
    width: Math.max(0, ((b - a) / t) * 100) + '%',
  })
}
$('in').oninput = $('out').oninput = markRange
$('markIn').onclick = () => {
  $('in').value = time.toFixed(3)
  markRange()
}
$('markOut').onclick = () => {
  $('out').value = Math.min(total(), Math.round(time * 1000) / 1000)
  markRange()
}
document.addEventListener('keydown', (e) => {
  if ($('modal').open || e.target.matches('textarea,select,input,button')) return
  const id = { Space: 'play', ArrowLeft: 'prev', ArrowRight: 'next' }[e.code]
  if (id) {
    e.preventDefault()
    $(id).click()
  }
})
function shotFrom(a) {
  return { src: a.src, start: 0, end: a.duration, x: 0.5, y: 0.5, zoom: 1, look: 'natural', volume: 1 }
}
async function commit(next) {
  const data = await api('save', { revision: state.revision, cut: next })
  draft = null
  before = false
  sync(data)
}
function edit(fn) {
  if (locked()) return
  const next = copy(cut)
  fn(next)
  task('Saving', () => commit(next))
}
function inspect() {
  document.querySelectorAll('[data-shot]').forEach((el, i) => el.classList.toggle('on', i === selected))
  document.querySelectorAll('[data-cue]').forEach((el, i) => el.classList.toggle('on', i === cue))
  const el = $('inspector'),
    isCue = cue >= 0,
    s = isCue ? cut.cues[cue] : shot()
  if (!s) {
    el.innerHTML =
      '<h2>Shot controls</h2><p>Select a shot to trim, reframe or change its look. Add a cue to place audio at the playhead.</p>'
    return
  }
  const field = (k, name) =>
    `<label>${name}<input type="number" min="0" step=".01" data-field="${k}" value="${+s[k].toFixed(5)}"></label>`
  const slider = (k, name, min = 0, max = 1) =>
    `<label class="slider">${name} <output>${s[k].toFixed(2)}</output><input type="range" min="${min}" max="${max}" step=".01" data-field="${k}" value="${s[k]}"></label>`
  el.innerHTML = `<h2>${isCue ? 'Cue ' + (cue + 1) : 'Shot ' + (selected + 1)}</h2>
    <p>${esc(asset(s.src).name)} · source seconds</p>
    <div class="grid">${field('start', 'Source in')}${field('end', 'Source out')}
    ${isCue ? field('at', 'Play at') + field('fade', 'Fade each end') : ''}</div>
    ${
      isCue
        ? ''
        : `<div class="row"><select aria-label="Color look" data-field="look">${Object.keys(styles)
            .map((l) => `<option ${s.look === l ? 'selected' : ''}>${l}</option>`)
            .join('')}</select>
    <button id="center">Center</button></div>
    ${slider('zoom', 'Zoom', 1, 5)}${slider('x', 'Horizontal')}${slider('y', 'Vertical')}`
    }
    ${slider('volume', 'Volume')}
    <div class="row">${isCue ? '<button id="back">Shot controls</button>' : '<button id="earlier">← Move</button><button id="later">Move →</button>'}
    <button id="remove">Remove</button></div>`
  el.querySelectorAll('[data-field]').forEach((input) => {
    const k = input.dataset.field
    input.oninput = () => {
      if (input.type !== 'range') return
      stop()
      s[k] = Number(input.value)
      input.previousElementSibling.value = s[k].toFixed(2)
      geometry()
      sound()
    }
    input.onchange = () =>
      edit((next) => {
        const item = isCue ? next.cues[cue] : next.shots[selected]
        item[k] = k === 'look' ? input.value : input.valueAsNumber
        if (!isCue && k === 'start') time = offset(selected)
      })
  })
  if (isCue)
    $('back').onclick = () => {
      cue = -1
      inspect()
    }
  else {
    $('center').onclick = () => edit((n) => Object.assign(n.shots[selected], { x: 0.5, y: 0.5 }))
    for (const [id, delta] of [
      ['earlier', -1],
      ['later', 1],
    ])
      $(id).onclick = () =>
        edit((n) => {
          const i = clamp(selected + delta, 0, n.shots.length - 1)
          n.shots.splice(i, 0, ...n.shots.splice(selected, 1))
          time = sum(n.shots.slice(0, i))
        })
  }
  $('remove').onclick = () =>
    edit((n) => {
      if (isCue) n.cues.splice(cue, 1)
      else {
        n.shots.splice(selected, 1)
        n.cues = n.cues.filter((c) => c.at < sum(n.shots))
      }
      cue = -1
    })
  controls()
}
$('split').onclick = () =>
  edit((n) => {
    const s = n.shots[selected],
      at = sourceTime()
    n.shots.splice(selected, 1, { ...s, end: at }, { ...s, start: at })
    cue = -1
  })
$('size').onchange = (e) =>
  edit((n) => {
    ;[n.width, n.height] = e.target.value.split('x').map(Number)
  })
$('fps').onchange = (e) => edit((n) => (n.fps = Number(e.target.value)))
$('assets').onclick = (e) => {
  const d = e.target.dataset
  if (d.sheet != null)
    task('Sampling 12 frames', async () => {
      const { src, folder } = await api('context', { src: state.assets[d.sheet].src })
      dialog(
        'Source contact sheet',
        `<img alt="12 sampled frames" src="${url(src)}"><p>Frames and technical metadata saved locally.</p><a class="download" href="${url(src, { download: 1 })}">Save sheet ↓</a>`,
      )
      return 'Saved in studio/projects/' + project + '/' + folder
    })
  if (d.replace != null) {
    const a = state.assets[d.replace],
      s = shot()
    if (!s || a.src === s.src) return status('Select a different shot to replace.', true)
    if (a.duration < span(s) - 0.00001)
      return status('Replacement too short. Split the target shot first.', true)
    edit((n) => {
      if (asset(s.src).audio && s.volume > 0) {
        n.cues.push({
          src: s.src,
          start: s.start,
          end: s.end,
          at: offset(selected),
          volume: s.volume,
          fade: 0,
        })
      }
      n.shots[selected] = { ...shotFrom(a), end: span(s), volume: 0 }
      cue = -1
    })
  }
  if (d.add != null)
    edit((n) => {
      time = total()
      cue = -1
      n.shots.push(shotFrom(state.assets[d.add]))
    })
  if (d.mix != null) {
    if (!total()) return status('Add a picture first, then place audio.', true)
    edit((n) => {
      const a = state.assets[d.mix]
      cue = n.cues.length
      n.cues.push({
        src: a.src,
        start: 0,
        end: a.duration,
        at: time,
        fade: Math.min(0.25, a.duration / 2),
        volume: 0.35,
      })
    })
  }
  if (d.proxy != null)
    task('Building proxy', async () => sync(await api('proxy', { src: state.assets[d.proxy].src })))
}
for (const op of ['undo', 'redo'])
  $(op).onclick = () =>
    task('Restoring', async () => {
      cue = -1
      sync(await api(op, { revision: state.revision }))
    })
$('ask').onclick = () =>
  task('Codex is preparing an edit', async () => {
    const prompt = $('prompt').value.trim()
    if (!prompt) throw Error('Enter a direction first.')
    const marked = [+$('in').value, +$('out').value]
    const edit = await api('propose', {
      revision: state.revision,
      prompt,
      time,
      selected,
      marked,
      pin,
      frames: $('frames').checked,
    })
    const ordered = (obj) =>
      JSON.stringify(obj, (k, v) =>
        v && typeof v === 'object' && !Array.isArray(v)
          ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)))
          : v,
      )
    if (ordered(edit.cut) === ordered(state.cut)) return edit.note
    draft = edit
    before = false
    cue = -1
    $('note').textContent = edit.note
    refresh()
    return 'Review the proposed edit. The saved timeline is unchanged.'
  })
$('compare').onclick = () => {
  before = !before
  refresh()
}
$('discard').onclick = () => {
  draft = null
  before = false
  refresh()
  status('Proposal discarded')
}
$('accept').onclick = () =>
  task('Applying', async () => {
    await commit(draft.cut)
    $('prompt').value = ''
  })
async function addMedia(data) {
  const imported = data.assets.at(-1)
  sync(data)
  if (imported.width && !cut.shots.length) {
    const next = copy(cut)
    next.shots.push(shotFrom(imported))
    if (imported.width < imported.height) {
      next.width = 1080
      next.height = 1920
    }
    if (imported.fps >= 1 && imported.fps <= 60) next.fps = imported.fps
    await commit(next)
  }
}
function upload(files) {
  if (locked() || !files.length) return
  task('Importing media and preparing playback', async () => {
    for (const f of files) await addMedia(await api('import', f, { name: f.name }))
    return 'Imported. Use ＋ Shot to append footage or ＋ Cue to place audio here.'
  })
}
$('start').onclick = $('import').onclick = () => $('files').click()
$('files').onchange = (e) => {
  upload([...e.target.files])
  e.target.value = ''
}
document.ondragover = (e) => e.preventDefault()
document.ondrop = (e) => {
  e.preventDefault()
  upload([...e.dataTransfer.files])
}
$('youtube').onclick = () => {
  dialog(
    'Import a YouTube clip',
    `<label class="field">Video URL<input type="url" id="link" placeholder="https://www.youtube.com/watch?v=…"></label>
  <div class="grid"><label>Start in seconds<input type="number" id="from" min="0" value="0"></label>
  <label>End in seconds<input type="number" id="to" min="0" value="10"></label></div>
  <label class="check"><input type="checkbox" id="rights"> I have permission to download and use this material.</label>
  <p>Up to 10 minutes per clip. If YouTube blocks the request, import your own local copy instead.</p>
  <button class="wide primary" id="fetchClip">Import clip</button>`,
  )
  $('fetchClip').onclick = () => {
    const data = {
      url: $('link').value,
      start: +$('from').value,
      end: +$('to').value,
      authorized: $('rights').checked,
    }
    if (!data.authorized || !data.url || data.end <= data.start) {
      $('content').querySelector('p').textContent = 'Enter a link, check the range and confirm permission.'
      return
    }
    $('modal').close()
    task('Requesting a clip from the local cutter', async () => addMedia(await api('youtube', data)))
  }
}
$('still').onclick = () => {
  const link = document.createElement('a')
  link.href = url('frame', { src: shot().src, t: sourceTime() })
  link.download = 'source-' + time.toFixed(3) + '.jpg'
  link.click()
}
function output(proof) {
  task(proof ? 'Rendering selected range' : 'Exporting full cut', async () => {
    const { src } = await api('render', { cut, proof, start: +$('in').value, end: +$('out').value })
    dialog(
      proof ? 'Range review' : 'Final cut',
      `<video src="${url(src)}" playsinline controls></video>
      <a class="download" href="${url(src, { download: 1 })}">Save MP4 ↓</a>`,
    )
    return 'Saved in studio/projects/' + project + '/' + src
  })
}
$('proof').onclick = () => output(true)
$('export').onclick = () => output(false)
$('newProject').onclick = () => {
  dialog(
    'New project',
    '<label class="field">Project name<input id="projectName" maxlength="48" placeholder="weekend-film"></label><p>Use letters, numbers, hyphens or underscores.</p><button id="create" class="wide primary">Create project</button>',
  )
  $('create').onclick = () => {
    const name = $('projectName').value.trim().replace(/\s+/g, '-')
    if (
      !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/.test(name) ||
      state.projects.some((p) => p.toLowerCase() === name.toLowerCase())
    ) {
      $('content').querySelector('p').textContent = 'Choose a unique name beginning with a letter or number.'
    } else location.search = new URLSearchParams({ p: name })
  }
}
$('projects').onchange = (e) => (location.search = new URLSearchParams({ p: e.target.value }))
task('Opening project', async () => {
  sync(await api('state'))
  for (const p of state.projects) $('projects').add(new Option(p, p, false, p === project))
  if (!state.codex)
    $('privacy').textContent =
      'Install the Codex CLI, sign in and restart Studio for prompt edits. Manual controls are available offline.'
  return 'Ready · ' + project
})
