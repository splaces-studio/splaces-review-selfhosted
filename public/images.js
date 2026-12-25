import {tr} from './i18n.js'
import {ico} from './icons.js'

const $ = id => document.getElementById(id)
const maxCount = 4, maxBytes = 2304 * 1024
const read = blob => new Promise((resolve, reject) => {
  const reader = new FileReader()
  reader.onload = () => resolve(reader.result.split(',')[1])
  reader.onerror = reader.onabort = () => reject(Error(tr('Unable to read the image.')))
  reader.readAsDataURL(blob)
})

// Re-encode locally to honour rotation, remove camera metadata and keep sharp text on screenshots.
async function prepare(file) {
  if (file.size > 32 * 1024 * 1024) throw Error(tr('Choose an image up to 32 MB.'))
  if (!/^image\/(png|jpeg|webp|gif|avif|heic|heif)$/i.test(file.type))
    throw Error(tr('Choose a raster image such as a PNG or JPEG.'))
  const source = new Image(), canvas = document.createElement('canvas')
  const url = URL.createObjectURL(file)
  try {
    source.src = url
    await source.decode()
    if (source.naturalWidth * source.naturalHeight > 64000000) throw Error(tr('Image resolution is too high.'))
    const ctx = canvas.getContext('2d')
    const resized = (edge, format, quality) => {
      const ratio = Math.min(1, edge / Math.max(source.naturalWidth, source.naturalHeight))
      canvas.width = Math.max(1, Math.round(source.naturalWidth * ratio))
      canvas.height = Math.max(1, Math.round(source.naturalHeight * ratio))
      ctx.imageSmoothingQuality = 'high'
      if (format === 'image/jpeg') {
        ctx.fillStyle = '#fff'
        ctx.fillRect(0, 0, canvas.width, canvas.height)
      }
      ctx.drawImage(source, 0, 0, canvas.width, canvas.height)
      return new Promise((resolve, reject) => canvas.toBlob(b => b ? resolve(b) : reject(Error(tr('Unable to prepare the image.'))), format, quality))
    }
    let full
    if (file.type !== 'image/jpeg') full = await resized(3840, 'image/png')
    for (const [edge, quality] of [[3840, .94], [3000, .89], [2400, .84], [1600, .79]]) {
      if (full?.size <= maxBytes) break
      full = await resized(edge, 'image/jpeg', quality)
    }
    if (full.size > maxBytes) throw Error(tr('Try a smaller image.'))
    const thumb = await resized(400, 'image/jpeg', .77)
    return { full, thumb }
  } finally {
    URL.revokeObjectURL(url)
    canvas.width = canvas.height = 0
  }
}

function viewer(pause) {
  const dialog = $('viewer'), area = $('imageArea'), image = area.querySelector('img')
  let urls = [], current = 0
  function zoom(active, x=.5, y=.5) {
    area.classList.toggle('zoomed', active)
    $('imageZoom').setAttribute('aria-pressed', String(active))
    $('imageZoom').title = active ? tr('Fit to window') : tr('Show full size')
    $('imageZoom').setAttribute('aria-label', $('imageZoom').title)
    $('imageZoom').innerHTML = ico(active ? 'Minimize' : 'Maximize2')
    area.scrollLeft = active ? area.scrollWidth * x - area.clientWidth / 2 : 0
    area.scrollTop = active ? area.scrollHeight * y - area.clientHeight / 2 : 0
  }
  function show(index) {
    current = (index + urls.length) % urls.length
    zoom(false)
    dialog.querySelector('.viewBar span').textContent = tr('Image ') + (current + 1) + tr(' of ') + urls.length
    $('imagePrev').hidden = $('imageNext').hidden = urls.length < 2
    image.hidden = true
    area.querySelector('span').hidden = true
    $('imageZoom').disabled = true
    image.src = urls[current]
  }
  image.onload = () => { image.hidden = false; $('imageZoom').disabled = false }
  image.onerror = () => { area.querySelector('span').hidden = false }
  $('imageClose').onclick = () => dialog.close()
  $('imagePrev').onclick = () => show(current - 1)
  $('imageNext').onclick = () => show(current + 1)
  $('imageZoom').onclick = () => zoom(!area.classList.contains('zoomed'))
  image.onclick = e => zoom(!area.classList.contains('zoomed'), e.offsetX / image.width, e.offsetY / image.height)
  dialog.onkeydown = e => {
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault()
      show(current + (e.key === 'ArrowLeft' ? -1 : 1))
    }
  }
  dialog.onclick = e => { if (e.target === dialog) dialog.close() }
  dialog.onclose = () => { urls = []; image.removeAttribute('src') }
  return (list, index) => {
    pause()
    urls = list
    show(index)
    dialog.showModal()
  }
}

function tile(url, label, action) {
  const button = document.createElement('button'), image = new Image()
  button.className = 'imageTile'
  button.title = label
  button.onclick = action
  image.alt = label
  image.loading = 'lazy'
  image.decoding = 'async'
  image.src = url
  button.append(image)
  return button
}

export function createImages({ enabled, lock, changed, pause, toast }) {
  const picker = $('imagePicker'), strip = $('attached'), drop = $('dropImages')
  const open = viewer(pause)
  let items = [], queue = Promise.resolve(), dragDepth = 0
  function update() {
    strip.hidden = !items.length
    strip.replaceChildren()
    for (const item of items) {
      const slot = document.createElement('div')
      slot.className = 'imageDraft'
      if (item.url) {
        slot.append(tile(item.url, tr('Open image'), () => {
          const ready = items.filter(i => i.url)
          open(ready.map(i => i.url), ready.indexOf(item))
        }))
      } else {
        slot.innerHTML = `<div class="spinner" role="status" aria-label="${tr('Preparing image')}"></div>`
      }
      const remove = document.createElement('button')
      remove.className = 'removeImage'
      remove.title = tr('Remove image')
      remove.setAttribute('aria-label', remove.title)
      remove.innerHTML = ico('X', 14)
      remove.onclick = () => {
        if (!enabled()) return
        items = items.filter(i => i !== item)
        if (item.url) URL.revokeObjectURL(item.url)
        update()
      }
      slot.append(remove)
      strip.append(slot)
    }
    changed()
  }
  function add(files) {
    if (!enabled() || !files.length) return
    if (files.length + items.length > maxCount) return toast(tr('Up to four images per comment.'))
    lock()
    for (const file of files) {
      const item = {}
      items.push(item)
      // Serial decode keeps memory bounded during a multi-file paste. Reset invalidates pending work.
      queue = queue.then(async () => {
        if (!items.includes(item)) return
        try {
          const data = await prepare(file)
          if (!items.includes(item)) return
          Object.assign(item, data, { url: URL.createObjectURL(data.full) })
        } catch (e) {
          if (!items.includes(item)) return
          items = items.filter(i => i !== item)
          toast(e.name === 'Error' ? e.message : tr('Unable to read the image. Try PNG or JPEG.'))
        }
        update()
      })
    }
    update()
    $('composer').scrollIntoView({block:'nearest'})
  }
  $('attach').onclick = () => { pause(); picker.click() }
  picker.onchange = () => { add(Array.from(picker.files)); picker.value = '' }
  document.addEventListener('paste', e => {
    if (!enabled() || (e.target.matches?.('input,textarea,[contenteditable]') && e.target !== $('message'))) return
    const files = Array.from(e.clipboardData?.files || []).filter(file => file.type.startsWith('image/'))
    if (!files.length) return
    e.preventDefault()
    add(files)
  })
  const dragging = e => enabled() && Array.from(e.dataTransfer?.types || []).includes('Files')
  const resetDrop = () => { dragDepth = 0; drop.hidden = true }
  window.addEventListener('dragenter', e => {
    if (!dragging(e)) return
    e.preventDefault()
    dragDepth++
    drop.hidden = false
  })
  window.addEventListener('dragover', e => {
    if (dragging(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy' }
  })
  window.addEventListener('dragleave', () => { if (--dragDepth <= 0) resetDrop() })
  window.addEventListener('dragend', resetDrop)
  window.addEventListener('blur', resetDrop)
  window.addEventListener('drop', e => {
    resetDrop()
    if (!dragging(e)) return
    e.preventDefault()
    add(Array.from(e.dataTransfer.files))
  })
  return {
    refresh: update,
    get count() { return items.length },
    get bytes() { return items.reduce((size, item) => size + item.full.size + item.thumb.size, 0) },
    get busy() { return items.some(item => !item.url) },
    get full() { return items.length >= maxCount },
    clear() {
      for (const item of items) if (item.url) URL.revokeObjectURL(item.url)
      items = []
      strip.hidden = true
      strip.replaceChildren()
      resetDrop()
    },
    async payload() {
      return Promise.all(items.map(async ({full, thumb}) => ({
        mime: full.type, data: await read(full), thumb: await read(thumb)
      })))
    },
    gallery(paths) {
      const row = document.createElement('div')
      row.className = 'imageGrid'
      paths.forEach((url, i) => row.append(tile(url + (url.includes('?') ? '&' : '?') + 'thumb=1', tr('Open image ') + (i + 1), () => open(paths, i))))
      return row
    }
  }
}
