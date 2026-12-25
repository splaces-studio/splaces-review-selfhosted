import {tr, locale, apiMessage} from './i18n.js'
const MAX_BYTES = 4 * 1024 ** 3
const MAX_INDEX = 32 * 1024 ** 2

// Seek over mdat. Only the movie index and a few small headers enter JS memory.
function atom(view, start, end) {
  if (start + 8 > end || start + 8 > view.byteLength) return null
  let size = view.getUint32(start), header = 8
  const type = String.fromCharCode(...new Uint8Array(view.buffer, view.byteOffset + start + 4, 4))
  if (size === 1) {
    if (start + 16 > end || start + 16 > view.byteLength) return null
    size = view.getUint32(start + 8) * 2 ** 32 + view.getUint32(start + 12)
    header = 16
  } else if (size === 0) size = end - start
  if (size < header || !Number.isSafeInteger(size) || start + size > end) return null
  return { type, data: start + header, end: start + size }
}

function* children(view, parent, type) {
  if (!parent) return
  let start = parent.data
  for (let i = 0; i < 8192 && start < parent.end; i++) {
    const box = atom(view, start, parent.end)
    if (!box) return
    if (box.type === type) yield box
    start = box.end
  }
}

function trackInfo(view) {
  const root = { data: 0, end: view.byteLength }
  const child = (parent, type) => children(view, parent, type).next().value
  const fits = (box, length) => box && box.data + length <= box.end
  let best = null
  for (const track of children(view, root, 'trak')) {
    const mdia = child(track, 'mdia'), handler = child(mdia, 'hdlr')
    if (!fits(handler, 12) || view.getUint32(handler.data + 8) !== 0x76696465) continue // vide
    const info = { fps: 0, w: 0, h: 0, turn: 0, duration: 0 }
    const header = child(track, 'tkhd')
    if (fits(header, 1)) {
      const offset = view.getUint8(header.data) === 1 ? 52 : 40
      if (fits(header, offset + 44)) {
        const p = header.data + offset
        const a = view.getInt32(p), b = view.getInt32(p + 4)
        const c = view.getInt32(p + 12), d = view.getInt32(p + 16)
        info.w = view.getUint32(p + 36) / 65536
        info.h = view.getUint32(p + 40) / 65536
        if (Math.abs(b) > Math.abs(a) && Math.abs(c) > Math.abs(d)) info.turn = Math.sign(b)
      }
    }
    const mdhd = child(mdia, 'mdhd')
    const table = child(child(mdia, 'minf'), 'stbl')
    const timing = child(table, 'stts')
    if (fits(mdhd, 1) && fits(timing, 8)) {
      const offset = view.getUint8(mdhd.data) === 1 ? 20 : 12
      const scale = fits(mdhd, offset + 4) ? view.getUint32(mdhd.data + offset) : 0
      const entries = view.getUint32(timing.data + 4)
      let count = 0, ticks = 0
      if (scale && fits(timing, 8 + entries * 8)) {
        for (let n = 0, p = timing.data + 8; n < entries; n++, p += 8) {
          const samples = view.getUint32(p)
          count += samples
          ticks += samples * view.getUint32(p + 4)
        }
        // Weighted mean over sample runs, also for variable-rate clips.
        if (Number.isSafeInteger(ticks) && ticks > 0) {
          info.duration = ticks / scale
          const rate = count / info.duration
          if (rate >= .01 && rate <= 1000) info.fps = rate
        }
      }
    }
    if (!best || info.w * info.h > best.w * best.h) best = info
  }
  return best || {}
}

async function movieInfo(file, signal) {
  for (let start = 0, i = 0; start + 8 <= file.size && i < 512; i++) {
    if (signal.aborted) return {}
    const head = new DataView(await file.slice(start, start + 16).arrayBuffer())
    const box = atom(head, 0, file.size - start)
    if (!box) break
    if (box.type === 'moov') {
      if (box.end - box.data > MAX_INDEX) break
      const data = await file.slice(start + box.data, start + box.end).arrayBuffer()
      return signal.aborted ? {} : trackInfo(new DataView(data))
    }
    start += box.end
  }
  return {}
}

function waitFor(video, type, signal, ms) {
  return new Promise((resolve, reject) => {
    const finish = event => {
      clearTimeout(timer)
      video.removeEventListener(type, finish)
      video.removeEventListener('error', finish)
      signal.removeEventListener('abort', finish)
      if (event?.type === type) resolve()
      else reject(new Error(tr('Unable to read this video. Check the MP4 file.')))
    }
    const timer = setTimeout(finish, ms)
    video.addEventListener(type, finish)
    video.addEventListener('error', finish)
    signal.addEventListener('abort', finish)
    if (signal.aborted) finish()
  })
}

async function readVideo(file, signal) {
  const video = document.createElement('video')
  video.preload = 'auto'
  video.muted = true
  video.playsInline = true
  const url = URL.createObjectURL(file)
  try {
    const metadata = waitFor(video, 'loadedmetadata', signal, 20000)
    video.src = url
    const [, info] = await Promise.all([metadata, movieInfo(file, signal).catch(() => ({}))])
    if (signal.aborted) return
    const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : info.duration
    if (!(duration >= .001 && duration <= 86400)) throw new Error(tr('Video duration must be between 1 ms and 24 hours.'))
    let w = video.videoWidth, h = video.videoHeight
    if (!w || !h) throw new Error(tr('This file has no playable video track.'))

    // Most browsers honour the track matrix already. Only rotate pixels if
    // the decoder still reports the encoded, unrotated dimensions.
    const turn = info.turn && info.w && info.h && (w > h) === (info.w > info.h) ? info.turn : 0
    if (turn) [w, h] = [h, w]
    const result = { duration, w, h, fps: info.fps, poster: null }
    try {
      const seek = waitFor(video, 'seeked', signal, 9000)
      video.currentTime = Math.min(duration * .18, 12)
      await seek
      if (video.readyState < 2) await waitFor(video, 'loadeddata', signal, 4000)
      if (signal.aborted) return
      const canvas = document.createElement('canvas')
      const scale = Math.min(1, 960 / Math.max(w, h))
      canvas.width = Math.max(1, Math.round(w * scale))
      canvas.height = Math.max(1, Math.round(h * scale))
      const context = canvas.getContext('2d', { alpha: false })
      context.imageSmoothingQuality = 'high'
      context.translate(canvas.width / 2, canvas.height / 2)
      if (turn) context.rotate(turn * Math.PI / 2)
      const width = turn ? canvas.height : canvas.width, height = turn ? canvas.width : canvas.height
      context.drawImage(video, -width / 2, -height / 2, width, height)
      const jpg = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', .88))
      if (jpg?.type === 'image/jpeg' && jpg.size) result.poster = jpg
    } catch { /* The movie can still be uploaded without an optional poster. */ }
    return result
  } finally {
    video.removeAttribute('src')
    video.load()
    URL.revokeObjectURL(url)
  }
}

function nextVersion(project, current) {
  if (!current) return 'v1'
  const used = new Set((project.videos || []).filter(v => v.title === current.title).map(v => String(v.version)))
  const match = /^(.*?)(\d{1,8})$/.exec(String(current.version || ''))
  let n = match ? Number(match[2]) + 1 : 2
  const label = () => match ? match[1] + String(n).padStart(match[2].length, '0') : 'v' + n
  while (used.has(label())) n++
  return label()
}

function transfer(xhr, url, file, progress) {
  return new Promise((resolve, reject) => {
    xhr.open('POST', url)
    xhr.withCredentials = true
    xhr.setRequestHeader('Content-Type', 'video/mp4')
    xhr.responseType = 'json'
    xhr.upload.onprogress = e => progress(e.loaded / (e.total || file.size))
    xhr.upload.onload = () => progress(1)
    xhr.onerror = () => reject(new Error(tr('Connection interrupted. Check your connection and upload again.')))
    xhr.onabort = () => reject(new Error(tr('Upload canceled.')))
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300 && xhr.response?.id) return resolve(xhr.response)
      const fallback = xhr.status === 413 ? tr('The file exceeds the upload limit.') :
        xhr.status === 403 ? tr('Sign in as the owner to upload videos.') : tr('The server rejected the video. Try again.')
      reject(new Error(apiMessage(xhr.response?.error) || fallback))
    }
    xhr.send(file)
  })
}

export function upload({ project, current, onDone, toast, versionOnly = false }) {
  const dialog = document.createElement('dialog')
  dialog.setAttribute('aria-labelledby', 'kadr-upload-title')
  // Only static strings go into HTML. All file and project fields are assigned as text or values.
  dialog.innerHTML = `
    <form>
      <h2 id="kadr-upload-title">${tr('Upload video')}</h2>
      <p data-hint hidden></p>
      <label>${tr('Upload as')}
        <select name="mode">
          <option value="new">${tr('New video')}</option>
          <option value="version">${tr('New version of the current video')}</option>
        </select>
      </label>
      <label>${tr('MP4 video up to 4 GB')}
        <input type="file" name="movie" accept=".mp4,video/mp4" required>
      </label>
      <img alt="${tr('Frame from the selected video')}" hidden style="max-width:100%;max-height:128px;width:auto;height:auto;object-fit:contain">
      <p data-info aria-live="polite">${tr('Choose a file or drop it here.')}</p>
      <label>${tr('Video title')}<input name="title" maxlength="250" required></label>
      <div style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px">
        <label>${tr('Version')}<input name="version" maxlength="80" required></label>
        <label>${tr('Frames per second')}<input name="fps" inputmode="decimal" placeholder="${tr('Auto')}" required></label>
      </div>
      <p data-rate hidden></p>
      <progress hidden value="0" max="1" aria-label="${tr('Uploading video')}"></progress>
      <p data-status role="status" hidden></p>
      <footer>
        <button type="button" class="light">${tr('Cancel')}</button>
        <button type="submit" class="primary" disabled>${tr('Upload')}</button>
      </footer>
    </form>`
  const form = dialog.querySelector('form')
  const { mode, movie, title, version, fps } = form.elements
  const info = form.querySelector('[data-info]'), rate = form.querySelector('[data-rate]')
  const submit = form.querySelector('[type=submit]'), cancel = form.querySelector('[type=button]')
  const progress = form.querySelector('progress'), status = form.querySelector('[data-status]')
  const poster = form.querySelector('img')
  let file, meta, scan, request, previewURL, rateLabel
  let busy = false, committed = false, edited = false
  function report(message = '') {
    status.hidden = !message
    status.textContent = message
  }
  function changeMode() {
    const update = current && mode.value === 'version'
    title.readOnly = Boolean(update)
    dialog.querySelector('#kadr-upload-title').textContent = update ? tr('New version') : tr('Upload video')
    const hint = form.querySelector('[data-hint]')
    hint.hidden = !update
    hint.textContent = update ? tr('Version ') + current.version + tr(' will stay available. You can copy comments after uploading.') : ''
    title.value = update ? current.title : (file?.name || '').replace(/\.mp4$/i, '').slice(0, 250)
    version.value = nextVersion(project, update && current)
    edited = false
  }
  function clearPoster() {
    if (previewURL) URL.revokeObjectURL(previewURL)
    previewURL = null
    poster.hidden = true
    poster.removeAttribute('src')
  }
  function reset() {
    if (busy) return
    scan?.abort()
    clearPoster()
    submit.disabled = true
    rate.hidden = true
    fps.value = ''
    file = movie.files[0]
    meta = null
    report()
    if (!edited && !title.readOnly) title.value = (file?.name || '').replace(/\.mp4$/i, '').slice(0, 250)
    if (!file) {
      info.textContent = tr('Choose an MP4 file.')
      return
    }
    info.textContent = file.name
    if (!/\.mp4$/i.test(file.name) && file.type !== 'video/mp4') return report(tr('Choose an MP4 video.'))
    if (!file.size || file.size > MAX_BYTES) return report(tr('Choose a nonempty file up to 4 GB.'))
    if (file.name.length > 255) return report(tr('Shorten the filename to 255 characters or fewer.'))
    scan = new AbortController()
    const { signal } = scan
    report(tr('Reading video details…'))
    readVideo(file, signal).then(result => {
      if (signal.aborted || !result) return
      meta = result
      const { w, h, duration, poster: jpg } = result
      const orientation = w === h ? tr('Square') : w < h ? tr('Portrait') : tr('Landscape')
      const size = (file.size / 1024 ** 2).toLocaleString(locale(), { maximumFractionDigits: 1 })
      const seconds = duration.toLocaleString(locale(), { maximumFractionDigits: 2 })
      info.textContent = [orientation, w + ' × ' + h, seconds + tr(' s'), size + tr(' MB')].join(' · ')
      if (jpg) {
        previewURL = URL.createObjectURL(jpg)
        poster.src = previewURL
        poster.hidden = false
      }
      rateLabel = String(Number((result.fps || 25).toFixed(4)))
      fps.value = rateLabel
      rate.hidden = Boolean(result.fps)
      rate.textContent = result.fps ? '' : tr('Unable to detect the frame rate. Check it before uploading.')
      report(jpg ? '' : tr('Unable to pick a cover frame. You can upload without a cover.'))
      submit.disabled = false
    }).catch(error => {
      if (!signal.aborted) report(error.message)
    })
  }
  mode.closest('label').hidden = !current || versionOnly
  mode.value = current ? 'version' : 'new'
  changeMode()
  title.oninput = () => { edited = true }
  mode.onchange = changeMode
  movie.onchange = reset
  dialog.ondragover = event => { event.preventDefault() }
  dialog.ondrop = event => {
    event.preventDefault()
    if (busy) return
    if (event.dataTransfer.files.length !== 1) return report(tr('Drop one MP4 file.'))
    movie.files = event.dataTransfer.files
    reset()
  }
  function setBusy(value) {
    busy = value
    for (const input of [movie, mode, title, version, fps, submit]) input.disabled = value
    progress.hidden = !value
    progress.value = 0
    cancel.disabled = false
    submit.textContent = value ? tr('Uploading…') : tr('Upload')
  }
  cancel.onclick = () => dialog.close()
  dialog.oncancel = event => {
    if (busy && cancel.disabled) event.preventDefault()
  }
  dialog.onclose = () => {
    scan?.abort()
    if (!committed) request?.abort()
    clearPoster()
    dialog.remove()
  }
  form.onsubmit = async event => {
    event.preventDefault()
    if (busy || !meta || !file) return
    const value = fps.value.trim().replace(',', '.')
    const frequency = value === rateLabel && meta.fps ? meta.fps : Number(value)
    if (!/^\d*\.?\d+$/.test(value) || !(frequency >= .01 && frequency <= 1000)) {
      fps.focus()
      return report(tr('Enter a frame rate between 0.01 and 1000.'))
    }
    if (!title.value.trim() || !version.value.trim()) return report(tr('Enter a video title and a version.'))
    const params = new URLSearchParams({
      title: title.value.trim(), version: version.value.trim(), filename: file.name,
      fps: String(frequency), duration: String(meta.duration)
    })
    if (mode.value === 'version' && current) params.set('sourceId', current.id)
    else if (project.videos.some(v => v.title === title.value.trim())) {
      return report(tr('A video with this title already exists. Select it and click “New version” or enter a different title.'))
    }
    if (project.videos.some(v => v.title === title.value.trim() && v.version.toLowerCase() === version.value.trim().toLowerCase())) {
      return report(tr('This version already exists. Choose a different version name.'))
    }
    const endpoint = 'api/projects/' + encodeURIComponent(project.id) + '/videos'
    setBusy(true)
    report(tr('Uploading video…'))
    request = new XMLHttpRequest()
    let saved
    try {
      saved = await transfer(request, endpoint + '?' + params, file, fraction => {
        progress.value = fraction
        if (fraction >= 1) cancel.disabled = true
        report(fraction >= 1 ? tr('Saving video…') : tr('Uploaded ') + Math.floor(fraction * 100) + ' %')
      })
    } catch (error) {
      if (dialog.open) {
        setBusy(false)
        report(error.message)
      }
      return
    }
    committed = true
    cancel.disabled = true
    progress.value = 1
    let hasPoster = false
    if (meta.poster) {
      report(tr('Saving cover…'))
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 30000)
      try {
        const response = await fetch(endpoint + '/' + encodeURIComponent(saved.id) + '/poster', {
          method: 'POST', credentials: 'same-origin', body: meta.poster, signal: controller.signal,
          headers: { 'Content-Type': 'image/jpeg' }
        })
        hasPoster = response.ok
      } catch { /* A missing poster must never trigger a second upload. */ }
      finally { clearTimeout(timer) }
    }
    dialog.close()
    try {
      await onDone(saved)
      toast(hasPoster ? tr('Video uploaded') : tr('Video uploaded without a cover'))
    } catch {
      toast(tr('Video saved. Refresh the page to see it in this project.'))
    }
  }
  document.body.append(dialog)
  dialog.showModal()
  return dialog
}
