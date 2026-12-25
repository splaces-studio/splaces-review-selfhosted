const TOOLS = new Set(['pen', 'arrow', 'rect', 'ellipse'])
const MAX_STROKES = 120
const MAX_POINTS = 2500
const unit = value => Math.max(0, Math.min(1, value))
const isColor = value => typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value)
const isWidth = value => Number.isFinite(value) && value > 0 && value <= 1

function readStroke(value) {
  if (!value || !TOOLS.has(value.tool) || !isColor(value.color) ||
      !isWidth(value.width) || !Array.isArray(value.points)) return null
  const { tool, width, color, points: raw } = value
  const count = Math.min(raw.length, tool === 'pen' ? MAX_POINTS : 2)
  if (!count || (count < 2 && tool !== 'pen')) return null
  const points = []
  for (let i = 0; i < count; i++) {
    const index = count === 1 ? 0 : Math.round(i * (raw.length - 1) / (count - 1))
    const point = raw[index]
    if (!Array.isArray(point) || !Number.isFinite(point[0]) || !Number.isFinite(point[1])) return null
    points.push([unit(point[0]), unit(point[1])])
  }
  return { tool, color, width, points }
}

export function paint(ctx, stroke, w, h, ratio) {
  const { tool, color, points } = stroke
  const size = Math.max(1, stroke.width * w)
  const x = points[0][0] * w, y = points[0][1] * h
  const last = points[points.length - 1]
  const dx = last[0] * w - x, dy = last[1] * h - y
  ctx.save()
  ctx.strokeStyle = ctx.fillStyle = color
  ctx.lineWidth = size
  ctx.lineCap = ctx.lineJoin = 'round'
  ctx.shadowColor = 'rgba(0,0,0,.37)'
  ctx.shadowBlur = ratio * 1.8
  ctx.shadowOffsetY = ratio * 0.9
  ctx.beginPath()
  if (tool === 'pen') {
    if (points.length === 1) {
      ctx.arc(x, y, size / 2, 0, Math.PI * 2)
      ctx.fill()
    } else {
      ctx.moveTo(x, y)
      for (let i = 1; i < points.length - 1; i++) {
        const [ax, ay] = points[i], [bx, by] = points[i + 1]
        ctx.quadraticCurveTo(ax * w, ay * h, (ax + bx) * w / 2, (ay + by) * h / 2)
      }
      ctx.lineTo(x + dx, y + dy)
      ctx.stroke()
    }
  } else if (tool === 'arrow') {
    const length = Math.hypot(dx, dy)
    if (length > 0) {
      // One silhouette keeps the shadow out of the junction with the arrowhead.
      const tip = Math.min(length * 0.62, Math.max(size * 4.4, w * 0.014))
      const shoulder = length - tip
      const radius = Math.min(size / 2, length * 0.11)
      const wing = Math.max(radius * 1.8, tip * 0.47)
      ctx.translate(x, y)
      ctx.rotate(Math.atan2(dy, dx))
      ctx.moveTo(0, -radius)
      ctx.lineTo(shoulder, -radius)
      ctx.lineTo(shoulder - tip * 0.08, -wing)
      ctx.lineTo(length, 0)
      ctx.lineTo(shoulder - tip * 0.08, wing)
      ctx.lineTo(shoulder, radius)
      ctx.arc(0, 0, radius, Math.PI / 2, Math.PI * 1.5)
      ctx.closePath()
      ctx.fill()
    }
  } else {
    if (tool === 'ellipse') {
      ctx.ellipse(x + dx / 2, y + dy / 2, Math.abs(dx) / 2, Math.abs(dy) / 2, 0, 0, Math.PI * 2)
    } else {
      ctx.rect(x, y, dx, dy)
    }
    ctx.stroke()
  }
  ctx.restore()
}

export function createDrawing(canvas, { onChange = () => {}, onStart = () => {} } = {}) {
  const ctx = canvas.getContext('2d')
  let history = [], pending = null, pointer = null, frame = 0, backing = null
  let snapshot = null
  let tool = null, color = '#ff4a42', width = 0.004, ratio = 1

  function draw() {
    frame = 0
    const { width: w, height: h } = canvas
    if (!w || !h) return
    ctx.clearRect(0, 0, w, h)
    if (backing) ctx.drawImage(backing, 0, 0)
    else for (const stroke of history) paint(ctx, stroke, w, h, ratio)
    if (pending) paint(ctx, pending, w, h, ratio)
  }

  function resize() {
    const box = canvas.getBoundingClientRect()
    if (!box.width || !box.height) return
    // Keep large video overlays within the mobile canvas memory budget.
    ratio = Math.min(globalThis.devicePixelRatio || 1, 4096 / box.width, 4096 / box.height,
      Math.sqrt(9_000_000 / (box.width * box.height)))
    const w = Math.max(1, Math.round(box.width * ratio))
    const h = Math.max(1, Math.round(box.height * ratio))
    if (canvas.width === w && canvas.height === h) return
    canvas.width = w
    canvas.height = h
    backing = null
    draw()
  }

  function cancel() {
    const id = pointer
    pointer = pending = backing = null
    if (frame) cancelAnimationFrame(frame)
    frame = 0
    if (id !== null && canvas.hasPointerCapture?.(id)) canvas.releasePointerCapture(id)
  }

  function configure(options = {}) {
    if ('tool' in options) {
      const next = TOOLS.has(options.tool) ? options.tool : null
      if (pending && next !== tool) {
        cancel()
        draw()
      }
      tool = next
    }
    if (isColor(options.color)) color = options.color
    if (isWidth(options.width)) width = options.width
    canvas.style.pointerEvents = tool ? 'auto' : 'none'
    canvas.style.touchAction = tool ? 'none' : 'auto'
    canvas.style.cursor = tool ? 'crosshair' : ''
  }

  function load(strokes) {
    cancel()
    history = Array.isArray(strokes) ? strokes.slice(0, MAX_STROKES).map(readStroke).filter(Boolean) : []
    resize()
    draw()
  }

  function undo() {
    cancel()
    const changed = history.pop()
    draw()
    if (changed) onChange()
  }

  function clear() {
    const changed = history.length > 0
    load([])
    if (changed) onChange()
  }

  function append(event, box) {
    if (!box.width || !box.height || !Number.isFinite(event.clientX) || !Number.isFinite(event.clientY)) return
    const p = [unit((event.clientX - box.left) / box.width), unit((event.clientY - box.top) / box.height)]
    const pts = pending.points
    if (!pts.length) {
      pts.push(p)
    } else if (pending.tool !== 'pen') {
      pts[1] = p
    } else {
      const prev = pts[pts.length - 1]
      if (Math.hypot((p[0] - prev[0]) * box.width, (p[1] - prev[1]) * box.height) < 0.4) return
      // Decimate old samples instead of losing the end of a long continuous line.
      if (pts.length >= MAX_POINTS) pending.points = pts.filter((_, i) => i % 2 === 0)
      pending.points.push(p)
    }
  }

  function begin(event) {
    if (!tool || pointer !== null || event.button !== 0 || event.isPrimary === false) return
    event.preventDefault()
    if (onStart() === false || !tool || history.length >= MAX_STROKES) return
    resize()
    const box = canvas.getBoundingClientRect()
    if (!box.width || !box.height) return
    pending = { tool, color, width, points: [] }
    pointer = event.pointerId
    append(event, box)
    if (!pending.points.length) return cancel()
    try { canvas.setPointerCapture(pointer) } catch { /* A cancelled touch has no capture target. */ }
    // Reuse the committed image while dragging, even with many long pen strokes.
    if (history.length && canvas.ownerDocument) {
      // Reuse a single canvas. Repeated allocations can exhaust mobile WebKit's
      // graphics memory before its garbage collector releases previous snapshots.
      snapshot ||= canvas.ownerDocument.createElement('canvas')
      if (snapshot.width !== canvas.width) snapshot.width = canvas.width
      if (snapshot.height !== canvas.height) snapshot.height = canvas.height
      const context = snapshot.getContext('2d')
      if (context) {
        context.clearRect(0, 0, snapshot.width, snapshot.height)
        context.drawImage(canvas, 0, 0)
        backing = snapshot
      }
    }
    draw()
  }

  function move(event) {
    if (!pending || event.pointerId !== pointer) return
    event.preventDefault()
    const box = canvas.getBoundingClientRect()
    if (pending.tool === 'pen') {
      for (const sample of event.getCoalescedEvents?.() || []) append(sample, box)
    }
    append(event, box)
    if (!frame) frame = requestAnimationFrame(draw)
  }

  function finish(event) {
    if (!pending || event.pointerId !== pointer) return
    const stroke = pending
    const box = canvas.getBoundingClientRect()
    if (event.type === 'pointerup') append(event, box)
    cancel()
    const [a, b] = stroke.points
    const valid = stroke.tool === 'pen' || (b &&
      Math.hypot((b[0] - a[0]) * box.width, (b[1] - a[1]) * box.height) >= 1)
    if (valid) history.push(stroke)
    draw()
    if (valid) onChange()
  }

  canvas.addEventListener('pointerdown', begin)
  canvas.addEventListener('pointermove', move)
  canvas.addEventListener('pointerup', finish)
  canvas.addEventListener('lostpointercapture', finish)
  canvas.addEventListener('pointercancel', event => {
    if (event.pointerId === pointer) {
      cancel()
      draw()
    }
  })
  if (globalThis.ResizeObserver) new ResizeObserver(resize).observe(canvas)
  globalThis.addEventListener?.('resize', resize)
  configure()
  resize()
  return {
    configure, load, undo, clear, resize,
    get strokes() { return history.map(readStroke) },
  }
}
