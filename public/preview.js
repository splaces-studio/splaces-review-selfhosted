// A separate muted decoder follows the pointer. Neither playback head (A or B)
// moves while hovering. Keep a small, per-version LRU for back-and-forth motion.
export function createPreview(track, box, clock) {
  const canvas = box.querySelector('canvas'), label = box.querySelector('span')
  const ctx = canvas.getContext('2d', {alpha:false})
  const tick = document.createElement('i')
  tick.id = 'hoverTick'
  tick.hidden = true
  track.append(tick)
  let session = null, frame = -1, raf = 0

  function hide() {
    cancelAnimationFrame(raf)
    box.hidden = tick.hidden = canvas.hidden = true
    frame = -1
    delete canvas.dataset.frame
    if (session) {clearTimeout(session.fallback); session.fallback = 0}
  }
  function stopVideo(v) {
    if (!v) return
    v.onloadedmetadata = v.onseeked = v.onloadeddata = v.onerror = null
    v.removeAttribute('src')
    v.load()
  }
  function clear() {
    hide()
    if (!session) return
    const old = session
    session = null
    clearTimeout(old.retry)
    old.abort.abort()
    stopVideo(old.video)
    if (old.url) URL.revokeObjectURL(old.url)
    old.cache.clear()
    delete canvas.dataset.source
    ctx.clearRect(0, 0, canvas.width, canvas.height)
  }
  function draw(data, index) {
    ctx.putImageData(data, 0, 0)
    canvas.hidden = false
    canvas.dataset.frame = String(index)
  }
  function seek() {
    const s = session
    if (!s || frame < 0) return
    const hit = s.cache.get(frame)
    if (hit) {
      s.cache.delete(frame)
      s.cache.set(frame, hit)
      draw(hit, frame)
      return
    }
    const v = s.video
    if (!v) {
      // While the proxy is being generated, or if FFmpeg is unavailable,
      // use the original only after a real hover, never during startup.
      if (!s.fallback) s.fallback = setTimeout(() => {
        if (s === session && !s.video && frame >= 0) decoder(s, s.original)
      }, s.waiting ? 160 : 0)
      return
    }
    if (v.readyState < 1 || s.seeking !== null) return
    s.seeking = frame
    v.currentTime = Math.min((frame + .15) / s.fps, Math.max(0, v.duration - .001))
  }
  function decoder(s, src) {
    clearTimeout(s.fallback)
    stopVideo(s.video)
    const v = s.video = document.createElement('video')
    s.seeking = null
    v.muted = v.playsInline = true
    v.preload = 'auto'
    v.onloadedmetadata = () => {
      if (s !== session || s.video !== v) return
      if (src !== s.original && v.duration + .05 < s.last / s.fps) return decoder(s, s.original)
      canvas.dataset.source = src === s.original ? 'original' : 'preview'
      seek()
    }
    v.onseeked = v.onloadeddata = () => {
      if (s !== session || v !== s.video || s.seeking === null || v.seeking || v.readyState < 2) return
      const index = s.seeking
      s.seeking = null
      const scale = Math.min(canvas.width / v.videoWidth, canvas.height / v.videoHeight)
      const w = Math.round(v.videoWidth * scale), h = Math.round(v.videoHeight * scale)
      const cached = s.cache.get(frame)
      ctx.fillStyle = '#101115'
      ctx.fillRect(0, 0, canvas.width, canvas.height)
      ctx.drawImage(v, Math.floor((canvas.width - w) / 2), Math.floor((canvas.height - h) / 2), w, h)
      s.cache.set(index, ctx.getImageData(0, 0, canvas.width, canvas.height))
      if (s.cache.size > 96) s.cache.delete(s.cache.keys().next().value)
      if (frame < 0) return
      if (cached) return draw(cached, frame)
      canvas.hidden = false
      canvas.dataset.frame = String(index)
      // One seek in flight. Drop intervening pointer positions instead of queueing them.
      if (frame !== index) seek()
    }
    v.onerror = () => {
      if (s !== session || v !== s.video) return
      if (src !== s.original) decoder(s, s.original)
      else {
        canvas.hidden = true
        stopVideo(v)
        s.video = null
      }
    }
    v.src = src
  }
  async function load(s) {
    if (s !== session || s.started) return
    s.started = true
    try {
      const res = await fetch(s.proxy, {signal:s.abort.signal, cache:'no-store', redirect:'error'})
      if (s !== session) return
      if (res.status === 202 && ++s.tries < 120) {
        s.retry = setTimeout(() => {s.started = false; load(s)}, 2000)
        return
      }
      if (res.status === 200) {
        const blob = await res.blob()
        if (s !== session) return
        s.url = URL.createObjectURL(blob)
        decoder(s, s.url)
        return
      }
    } catch { /* The regular MP4 remains usable if the optional preview fails. */ }
    if (s === session) {
      s.waiting = false
      if (!s.video && frame >= 0) decoder(s, s.original)
    }
  }
  function move(e) {
    if (!session || (e.pointerType === 'touch' && !e.buttons)) return
    const s = session
    const r = track.getBoundingClientRect()
    if (!r.width) return
    const x = Math.max(0, Math.min(r.width, e.clientX - r.left))
    const half = Math.min(r.width / 2, Math.min(180, innerWidth * .36) / 2 + 4)
    box.style.left = Math.max(half, Math.min(r.width - half, x)) + 'px'
    tick.style.left = x + 'px'
    box.hidden = tick.hidden = false
    const next = Math.round(x / r.width * s.last)
    if (frame === next) return
    frame = next
    label.textContent = clock(frame)
    if (!s.started) load(s)
    cancelAnimationFrame(raf)
    raf = requestAnimationFrame(seek)
  }
  track.addEventListener('pointermove', move)
  track.addEventListener('pointerdown', move)
  track.addEventListener('pointerup', e => { if (e.pointerType === 'touch') hide() })
  track.addEventListener('pointercancel', hide)
  track.addEventListener('pointerleave', hide)
  window.addEventListener('blur', hide)
  return {
    clear,
    set(original, proxy, fps, last) {
      clear()
      session = {original, proxy, fps, last, tries:0, waiting:true, cache:new Map(), abort:new AbortController()}
      if (matchMedia('(any-hover:hover)').matches && !navigator.connection?.saveData) load(session)
    }
  }
}
