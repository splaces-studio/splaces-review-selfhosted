import {tr} from './i18n.js'
import {ico} from './icons.js'
import {paint} from './drawing.js'

const $ = id => document.getElementById(id)
function add(parent, tag, text) {
  const el = document.createElement(tag)
  el.textContent = text
  parent.append(el)
  return el
}

function control(parent, name, label, action) {
  const button = add(parent, 'button', '')
  button.title = label
  button.setAttribute('aria-label', label)
  button.innerHTML = ico(name, 16)
  button.onclick = action
  return button
}

// Decode the original annotated frame only when opened. Never put old strokes
// on the new cut or in its editable drawing canvas.
function annotatedFrame(parent, src, comment, fps) {
  const canvas = add(parent, 'canvas', tr('Drawing on the original frame'))
  canvas.setAttribute('aria-label', tr('Drawing on the original frame'))
  const clip = document.createElement('video')
  clip.muted = clip.playsInline = true
  const stop = () => {
    clip.onloadedmetadata = clip.onseeked = clip.onerror = null
    clip.removeAttribute('src')
    clip.load()
  }
  clip.onloadedmetadata = () => { clip.currentTime = (comment.frame + .01) / fps }
  clip.onseeked = () => {
    const w = canvas.width = 640, h = canvas.height = Math.round(w * clip.videoHeight / clip.videoWidth)
    const ctx = canvas.getContext('2d')
    ctx.drawImage(clip, 0, 0, w, h)
    for (const stroke of comment.strokes) paint(ctx, stroke, w, h, 1)
    canvas.dataset.ready = 'true'
    stop()
  }
  clip.onerror = () => {
    canvas.replaceWith(tr('Unable to load the original frame with the drawing.'))
    stop()
  }
  clip.src = src
  return stop
}

export function createChanges({clock, jump, attachments, videoUrl}) {
  const controls = $('changeControls'), toggle = $('changeToggle'), select = $('changeSource')
  const lane = $('changeLane'), card = $('changeCard'), picker = select.parentElement
  const wide = matchMedia('(min-width:881px)')
  let movie, sources = [], current, preference, points = [], stops = [], pinned = -1
  const stamp = c => clock(c.frame, c.endFrame, current.video.fps)
  const summary = c => c.text || [c.voice && tr('Voice note'), c.images?.length && tr('Image'),
    c.strokes?.length && tr('Drawing on frame')].filter(Boolean).join(' · ')
  function placeCard() {
    if (pinned >= 0 && wide.matches && !document.fullscreenElement && !$('theatre').classList.contains('full')) {
      $('comments').before(card)
    } else lane.after(card)
  }
  wide.addEventListener('change', placeCard)
  document.addEventListener('fullscreenchange', placeCard)
  function close() {
    if (card.hidden) return
    if (pinned >= 0) points[pinned].button.setAttribute('aria-expanded', 'false')
    pinned = -1
    card.hidden = true
    card.querySelectorAll('audio').forEach(audio => audio.pause())
    stops.forEach(stop => stop())
    stops = []
    card.replaceChildren()
    placeCard()
  }

  function show(index, pin) {
    const {item, target, pct, beyond} = points[index]
    if (pin && !jump(target)) return
    close()
    card.classList.toggle('pinned', pin)
    card.style.setProperty('--pos', pct + '%')
    const head = add(card, 'div', '')
    head.className = 'changeHead'
    add(head, 'strong', current.label)
    add(head, 'time', stamp(item))
    if (pin) {
      pinned = index
      points[index].button.setAttribute('aria-expanded', 'true')
      if (points.length > 1) {
        const step = n => show((index + n + points.length) % points.length, true)
        control(head, 'ChevronLeft', tr('Previous edit'), () => step(-1))
        add(head, 'span', (index + 1) + ' / ' + points.length)
        control(head, 'ChevronRight', tr('Next edit'), () => step(1))
      }
      control(head, 'X', tr('Close edit'), close)
    }
    const body = add(card, 'div', '')
    body.className = 'changeBody'
    if (beyond) add(body, 'small', tr('The new version is shorter. Showing its last frame.'))
    for (const c of pin ? [item, ...item.replies] : [item]) {
      const row = add(body, 'div', '')
      if (c.author) add(row, 'b', c.author + (c.resolved ? tr(' · Resolved') : ''))
      if (!pin || c.text) add(row, 'p', pin ? c.text : summary(c))
      if (pin) {
        if (c.strokes?.length) stops.push(annotatedFrame(row, videoUrl(current.video), c, current.video.fps))
        attachments(row, c)
      }
    }
    placeCard()
    card.hidden = false
  }

  function renderLane() {
    close()
    lane.replaceChildren()
    const active = preference ?? current?.manual ?? false
    const hint = (active ? tr('Hide') : tr('Show')) + tr(' edits ') +
      (current.manual ? tr('from chat') : tr('from ') + current.label) + ' · ' + current.items.length
    toggle.setAttribute('aria-pressed', String(active))
    toggle.setAttribute('aria-label', hint)
    toggle.title = hint
    lane.hidden = picker.hidden = !active
    select.value = current.key
    select.disabled = sources.length === 1
    $('changeLabel').textContent = current.manual ? tr('Chat') : current.label
    if (!active) return

    const last = Math.max(0, Math.round(movie.duration * movie.fps) - 1)
    const position = f => Math.round(f * movie.fps / current.video.fps)
    const percent = f => 100 * Math.min(last, f) / Math.max(1, last)
    points = current.items.map(item => {
      const f = position(item.frame)
      return {item, pct:percent(f), target:Math.min(f, last), beyond:f > last}
    }).sort((a,b) => a.item.frame - b.item.frame)
    points.forEach(({item, pct}, i) => {
      const dot = add(lane, 'button', '')
      points[i].button = dot
      dot.className = 'changePoint'
      dot.style.left = pct + '%'
      if (item.endFrame != null) {
        const range = add(lane, 'i', '')
        range.style.left = pct + '%'
        range.style.width = (percent(position(item.endFrame)) - pct) + '%'
      }
      dot.setAttribute('aria-label', [current.label, stamp(item), item.author, summary(item)].filter(Boolean).join(' · '))
      dot.setAttribute('aria-expanded', 'false')
      dot.onclick = () => show(i, true)
      dot.onpointerenter = e => { if (pinned < 0 && e.pointerType === 'mouse') show(i, false) }
      dot.onfocus = () => { if (pinned < 0 && dot.matches(':focus-visible')) show(i, false) }
      dot.onpointerleave = dot.onblur = () => { if (pinned < 0) close() }
    })
  }
  toggle.onclick = () => { preference = lane.hidden; renderLane() }
  select.onchange = () => { current = sources[select.selectedIndex]; renderLane() }
  document.addEventListener('click', e => {
    if (!lane.contains(e.target) && !card.contains(e.target) && !e.target.closest('#viewer')) close()
  }, true)
  $('video').addEventListener('play', close)

  function update(video, versions, comments, edits) {
    close()
    const previousKey = video && video.id === movie?.id ? current?.key : null
    movie = video
    sources = []
    current = null
    points = []
    select.replaceChildren()
    lane.replaceChildren()
    controls.hidden = lane.hidden = true
    if (!video) return
    if (edits?.length) sources.push({key:'chat', label:tr('From chat'), video, manual:true,
      items:edits.map(item => ({...item, replies:[]}))})
    // The server sends versions newest first. Only show earlier cuts of this film.
    const byVideo = new Map(), replies = new Map()
    for (const c of comments) {
      const index = c.parentId ? replies : byVideo, key = c.parentId || c.videoId
      if (!index.has(key)) index.set(key, [])
      index.get(key).push(c)
    }
    for (const v of versions.slice(versions.findIndex(v => v.id === video.id) + 1)) {
      const rows = byVideo.get(v.id)
      if (rows?.length) sources.push({key:v.id, label:v.version, video:v, manual:false,
        items:rows.map(c => ({...c, replies:replies.get(c.id) || []}))})
    }
    if (!sources.length) return
    controls.hidden = false
    for (const s of sources) select.add(new Option(s.label + ' · ' + s.items.length, s.key))
    current = sources.find(s => s.key === previousKey) || sources[0]
    renderLane()
  }
  return {update, close}
}
