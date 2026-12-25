import {tr} from './i18n.js'
const MAX_SECONDS = 180
const MAX_BYTES = 9_500_000
const FORMATS = [
  'audio/webm;codecs=opus', 'audio/mp4;codecs=mp4a.40.2', 'audio/mp4',
  'audio/ogg;codecs=opus', 'audio/webm', 'audio/ogg',
]

// Only an audio track is requested. Some WebKit releases label its container video/mp4.
function audioType(value = '') {
  const type = value.split(';')[0].trim().toLowerCase()
  if (type === 'audio/x-m4a' || type === 'audio/m4a') return 'audio/mp4'
  const match = /^(?:audio|video|application)\/(webm|mp4|ogg)$/.exec(type)
  return match ? 'audio/' + match[1] : ''
}

function makeRecorder(stream) {
  for (const mimeType of FORMATS) {
    try {
      if (MediaRecorder.isTypeSupported && !MediaRecorder.isTypeSupported(mimeType)) continue
      return new MediaRecorder(stream, { mimeType, audioBitsPerSecond: 96000 })
    } catch { /* The browser may advertise a codec it cannot initialise. */ }
  }
  return new MediaRecorder(stream)
}

function stopTracks(stream) {
  for (const track of stream?.getTracks() || []) {
    track.onended = null
    try { track.stop() } catch { /* Already detached by the OS. */ }
  }
}

function microphoneError(e) {
  switch (e?.name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return tr('Allow microphone access in your browser settings.')
    case 'NotFoundError':
      return tr('Microphone not found. Check the connection.')
    case 'AbortError':
    case 'NotReadableError':
      return tr('Unable to turn on the microphone. Check whether another app is using it.')
    default:
      return tr('Unable to start recording. Check the microphone and try again.')
  }
}

export function createVoice(onChange = () => {}, onError = () => {}) {
  let state = 'idle', active = null, clip = null, url = '', seconds = 0, levels = []

  function setState(next) {
    state = next
    onChange()
  }

  function release(session) {
    clearInterval(session.tick)
    clearTimeout(session.timer)
    globalThis.removeEventListener?.('pagehide', stop)
    stopTracks(session.stream)
    session.stream = null
    if (session.context) {
      try { session.context.close()?.catch(() => {}) } catch { /* Closed. */ }
      session.context = null
    }
  }

  function dispose() {
    const session = active
    if (!session) return
    active = null
    clearTimeout(session.watchdog)
    const recorder = session.recorder
    if (recorder) {
      recorder.ondataavailable = recorder.onstop = recorder.onerror = null
      try { if (recorder.state !== 'inactive') recorder.stop() } catch { /* Interrupted. */ }
    }
    release(session)
    session.resolve()
  }

  function reset() {
    dispose()
    if (url) URL.revokeObjectURL(url)
    url = ''
    clip = null
    seconds = 0
    levels = []
  }

  function clear() {
    reset()
    setState('idle')
  }

  function fail(session, message) {
    if (active !== session) return
    clear()
    onError(message)
  }

  function elapsed(session) {
    return Math.min(MAX_SECONDS, Math.max(0, (performance.now() - session.started) / 1000))
  }

  function meter(session) {
    let analyser, samples
    try {
      const source = session.context.createMediaStreamSource(session.stream)
      const node = session.context.createAnalyser()
      node.fftSize = 1024
      samples = new Uint8Array(node.fftSize)
      source.connect(node)
      analyser = node
    } catch { /* Recording can continue without Web Audio. */ }
    session.tick = setInterval(() => {
      if (active !== session || state !== 'recording') return
      seconds = elapsed(session)
      if (seconds >= MAX_SECONDS) return stop()
      if (analyser) {
        try {
          analyser.getByteTimeDomainData(samples)
          let power = 0
          for (const sample of samples) power += ((sample - 128) / 128) ** 2
          const rms = Math.sqrt(power / samples.length)
          levels.push(Math.min(1, Math.sqrt(3.2 * rms)))
          if (levels.length > 96) levels.shift()
        } catch { analyser = null }
      }
      onChange()
    }, 75)
    session.timer = setTimeout(stop, MAX_SECONDS * 1000)
  }

  function finish(session) {
    if (active !== session) return
    if (state === 'recording') seconds = elapsed(session)
    if (!session.bytes) return fail(session, tr('The recording is empty. Try again.'))
    const mime = session.mime || audioType(session.recorder.mimeType)
    if (!mime) return fail(session, tr('This browser recorded audio in an unsupported format.'))
    try {
      clip = new Blob(session.chunks, { type: mime })
      url = URL.createObjectURL(clip)
    } catch {
      return fail(session, tr('Unable to save the recording. Try again.'))
    }
    dispose()
    setState('ready')
  }

  async function start() {
    if (active) return
    if (globalThis.isSecureContext === false) {
      onError(tr('Open this page over HTTPS to record voice notes.'))
      return
    }
    if (!globalThis.navigator?.mediaDevices?.getUserMedia || !globalThis.MediaRecorder) {
      onError(tr('This browser cannot record voice notes. Try Safari or Chrome.'))
      return
    }
    reset()
    const session = active = { bytes: 0, chunks: [] }
    session.done = new Promise(resolve => { session.resolve = resolve })
    globalThis.addEventListener?.('pagehide', stop)
    setState('requesting')
    if (active !== session) return
    // On iOS resume must run in the tap handler, before awaiting permission.
    const Context = globalThis.AudioContext || globalThis.webkitAudioContext
    if (Context) {
      try {
        session.context = new Context()
        session.context.resume()?.catch(() => {})
      } catch { /* A waveform is optional. */ }
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false })
      // The browser permission sheet itself cannot be dismissed via JS.
      if (active !== session) return stopTracks(stream)
      session.stream = stream
      const recorder = session.recorder = makeRecorder(stream)
      for (const track of stream.getTracks()) {
        track.onended = () => { if (active === session) stop() }
      }
      recorder.onerror = () => fail(session, tr('Recording stopped unexpectedly. Check the microphone and record again.'))
      recorder.onstop = () => finish(session)
      recorder.ondataavailable = event => {
        if (active !== session || !event.data?.size) return
        session.bytes += event.data.size
        if (session.bytes > MAX_BYTES) {
          return fail(session, tr('This recording exceeds 9.5 MB. Record a shorter message.'))
        }
        session.mime ||= audioType(event.data.type)
        session.chunks.push(event.data)
        // Leave room for the encoder's final packet. Never slice a compressed file.
        if (session.bytes >= MAX_BYTES - 64_000) stop()
      }
      session.started = performance.now()
      recorder.start(1000)
      if (active !== session) return
      meter(session)
      setState('recording')
    } catch (e) {
      fail(session, microphoneError(e))
    }
  }

  function stop() {
    const session = active
    if (!session) return
    if (state === 'requesting') return clear()
    if (state !== 'recording') return session.done
    seconds = elapsed(session)
    setState('stopping')
    if (active !== session) return session.done
    session.watchdog = setTimeout(() => fail(session, tr('Unable to finish recording. Try again.')), 8000)
    try {
      if (session.recorder.state !== 'inactive') session.recorder.stop()
    } catch {
      fail(session, tr('Unable to finish recording. Try again.'))
    } finally {
      release(session)
    }
    return session.done
  }

  async function payload() {
    if (state === 'stopping') await active.done
    if (!clip || state !== 'ready') return null
    const blob = clip
    const data = await new Promise((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(reader.result.slice(reader.result.indexOf(',') + 1))
      reader.onerror = reader.onabort = () => reject(new Error(tr('Unable to read the recording.')))
      reader.readAsDataURL(blob)
    })
    return blob === clip ? { mime: blob.type, data, duration: seconds } : null
  }

  return {
    start, stop, clear, payload,
    get state() { return state },
    get seconds() { return seconds },
    get levels() { return levels },
    get url() { return url },
  }
}
