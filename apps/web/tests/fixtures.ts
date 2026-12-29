import {roomPort, webOrigin} from './ports'
import {createRoomService} from '../../../services/rooms/index'
import {test as base, expect, webkit, firefox, type Browser, type BrowserContext, type Locator, type Page} from '@playwright/test'

type Probe = {
  owner: string
  key: string
  kind: string
  label: string
  volume: number
  muted: boolean
  level: number
  meter: AnalyserNode
}
type TestWindow = Window & {
  roomtoneTest: {
    probe(): Probe[]
    call: {
      mesh: {peers: Map<string, {connection: RTCPeerConnection; person: {name: string}; setBandwidth(value: number | null): Promise<void>}>}
    }
  }
  synthetic: {
    copied: string
    requests: string[]
    tracks: MediaStreamTrack[]
    film: 'normal' | 'silent' | 'cancel' | 'denied' | 'window'
    denyInput: boolean
    returnVoice: boolean
    playbackMessages: number
    blockedAudio: boolean
    routes: string[]
    failSink: boolean
    rejectedSinks: number
    outputUnmuted: boolean
  }
}

export function installSyntheticMedia(realTab = false, callSeconds = 0) {
  const page = window as unknown as TestWindow
  const state: TestWindow['synthetic'] = page.synthetic = {
    copied: '', requests: [], tracks: [], film: 'normal', denyInput: false,
    returnVoice: false, playbackMessages: 0, blockedAudio: false, routes: [], failSink: false, rejectedSinks: 0, outputUnmuted: false,
  }

  // Force silence even when the app unmutes its processed output. The analyser
  // is upstream of the media element, so it still receives the decoded signal.
  const media = HTMLMediaElement.prototype
  const muted = Object.getOwnPropertyDescriptor(media, 'muted')!
  Object.defineProperty(media, 'muted', {
    ...muted, set(value: boolean) {
      if (this instanceof HTMLAudioElement && !value) state.outputUnmuted = true
      muted.set!.call(this, true)
    },
  })
  const play = media.play
  media.play = function () {
    this.muted = true
    if (state.blockedAudio && this instanceof HTMLAudioElement) {
      return Promise.reject(new DOMException('Playback blocked', 'NotAllowedError'))
    }
    return play.call(this)
  }
  if (typeof media.setSinkId === 'function') {
    const sinks = new WeakMap<HTMLMediaElement, string>()
    Object.defineProperties(media, {
      sinkId: {get() { return sinks.get(this) ?? '' }},
      setSinkId: {value: async function (id: string) {
        if (state.failSink && id !== 'default') {
          state.rejectedSinks++
          throw new DOMException('Disconnected', 'NotFoundError')
        }
        sinks.set(this, id)
        state.routes.push(id)
      }},
    })
  }

  const send = WebSocket.prototype.send
  WebSocket.prototype.send = function (message) {
    if (typeof message === 'string' && JSON.parse(message).data?.playback) state.playbackMessages++
    return send.call(this, message)
  }
  Object.defineProperty(navigator, 'clipboard', {
    value: {writeText: async (value: string) => { state.copied = value }},
  })

  const devices = navigator.mediaDevices
  if (!devices) return
  // WebKit can recreate the JS wrapper after garbage collection. Keep the
  // instrumented instance for the lifetime of this isolated document.
  Object.defineProperty(navigator, 'mediaDevices', {value: devices})
  const list = [
    {kind: 'audioinput', deviceId: 'default', label: 'Microphone'},
    {kind: 'audioinput', deviceId: 'second', label: 'Second microphone'},
    {kind: 'videoinput', deviceId: 'default', label: 'Camera'},
    {kind: 'videoinput', deviceId: 'second-camera', label: 'Second camera'},
    {kind: 'audiooutput', deviceId: 'default', label: 'Speakers'},
    {kind: 'audiooutput', deviceId: 'headphones', label: 'Headphones'},
  ]
  Object.defineProperty(devices, 'enumerateDevices', {value: async () => list})
  function track(source: MediaStreamTrack, label: string, id: string, cleanup: () => void) {
    const settings = source.getSettings.bind(source)
    const stop = source.stop.bind(source)
    Object.defineProperties(source, {
      label: {value: label},
      getSettings: {value: () => ({...settings(), deviceId: id,
        ...(id === 'film' ? {displaySurface: state.film === 'window' ? 'window' : 'browser'} : {})})},
      stop: {value: () => {
        if (source.readyState === 'ended') return
        stop()
        cleanup()
      }},
    })
    state.tracks.push(source)
    return source
  }

  function tone(hz: number, id: string, film: boolean) {
    const context = new AudioContext({sampleRate: 48000})
    const output = context.createMediaStreamDestination()
    const oscillator = context.createOscillator()
    const gain = context.createGain()
    oscillator.frequency.value = hz
    gain.gain.value = 0.16
    oscillator.connect(gain).connect(output)
    oscillator.start()
    void context.resume()
    if (!film && /AppleWebKit/.test(navigator.userAgent) && !/Chrome/.test(navigator.userAgent)) {
      // A constant sine can be removed as background noise by the WebKit
      // microphone pipeline. Keep its frequency but give it a speech envelope.
      for (let second = 0; second <= 60; second++) {
        gain.gain.setValueAtTime(0.16, second)
        gain.gain.linearRampToValueAtTime(0.03, second + 0.3)
        gain.gain.linearRampToValueAtTime(0.16, second + 0.5)
      }
    }
    if (film) {
      // Clock the image and the pulse from the same synthetic sender clock.
      for (let second = 1; second <= (callSeconds ? callSeconds + 360 : 60); second++) {
        gain.gain.setValueAtTime(0.55, second)
        gain.gain.setValueAtTime(0.16, second + 0.12)
      }
    }
    const audio = track(output.stream.getAudioTracks()[0], film ? 'Film' : 'Microphone', id, () => {
      oscillator.stop()
      void context.close()
    })
    return {audio, context}
  }

  function picture(id: string, clock?: AudioContext) {
    const canvas = document.createElement('canvas')
    canvas.width = callSeconds ? (clock ? 1920 : 1280) : 640
    canvas.height = canvas.width * 9 / 16
    const draw = canvas.getContext('2d')!
    const texture = callSeconds && clock ? document.createElement('canvas') : undefined
    if (texture) {
      // Moving fine detail keeps the encoder busy enough to exercise congestion control.
      texture.width = 480
      texture.height = 270
      const layer = texture.getContext('2d')!
      const pixels = layer.createImageData(texture.width, texture.height)
      // Replay identical motion and detail when comparing encoder policies.
      let seed = 1
      for (let i = 0; i < pixels.data.length; i += 4) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
        const value = 80 + Math.floor(seed / 4294967296 * 100)
        pixels.data.set([value, value, value, 255], i)
      }
      layer.putImageData(pixels, 0, 0)
    }
    const stream = canvas.captureStream(30)
    const frame = () => {
      const elapsed = clock?.currentTime ?? performance.now() / 1000
      draw.fillStyle = clock && elapsed >= 1 && elapsed % 1 < 0.12 ? '#fff' : '#162d45'
      draw.fillRect(0, 0, canvas.width, canvas.height)
      draw.fillStyle = '#ff9258'
      draw.fillRect(Math.floor(elapsed * 100) % 600, 150, 40, 40)
      if (callSeconds) {
        // Keep real motion across the frame while leaving the timing pixel clear.
        if (texture) {
          const x = Math.floor(elapsed * 120) % canvas.width
          draw.drawImage(texture, x, 12, canvas.width, canvas.height)
          draw.drawImage(texture, x - canvas.width, 12, canvas.width, canvas.height)
        }
        for (let row = 1; row < 12; row++) {
          const width = canvas.width / 12
          draw.fillStyle = 'hsl(' + (row * 30 + elapsed * 30) % 360 + ' 75% 55%)'
          draw.fillRect((elapsed * (180 + row * 50)) % canvas.width, row * canvas.height / 12, width, canvas.height / 14)
        }
      }
    }
    frame()
    const timer = setInterval(frame, 1000 / 30)
    return track(stream.getVideoTracks()[0], id === 'film' ? 'Film' : 'Camera', id, () => clearInterval(timer))
  }

  Object.defineProperty(devices, 'getUserMedia', {configurable: true, value: async (options: MediaStreamConstraints) => {
    state.requests.push(options.audio ? 'mic' : 'camera')
    if (state.denyInput) throw new DOMException('Denied', 'NotAllowedError')
    const constraint = options.audio || options.video
    const id = typeof constraint === 'object' && typeof constraint.deviceId === 'object' &&
      !Array.isArray(constraint.deviceId) ? constraint.deviceId.exact : undefined
    const device = typeof id === 'string' ? id : 'default'
    return new MediaStream([options.audio
      ? tone(state.returnVoice ? 1100 : 440, device, false).audio
      : picture(device)])
  }})
  if (realTab) return
  Object.defineProperty(devices, 'getDisplayMedia', {value: async (options: DisplayMediaStreamOptions) => {
    state.requests.push('film')
    if (!options.audio || !options.video) throw Error('Expected a single audio and video request')
    if (state.film === 'cancel') throw new DOMException('Cancelled', 'AbortError')
    if (state.film === 'denied') throw new DOMException('Denied', 'NotAllowedError')
    const sound = state.film === 'silent' ? undefined : tone(880, 'film', true)
    const video = picture('film', sound?.context)
    return new MediaStream(sound ? [video, sound.audio] : [video])
  }})
}

export const test = base.extend<{client: (engine?: 'chrome' | 'webkit' | 'firefox') => Promise<Page>}>({
  client: async ({browser}, use) => {
    const service = createRoomService({dbPath: ':memory:'})
    await new Promise<void>((resolve, reject) => {
      service.once('error', reject)
      service.listen(roomPort, '127.0.0.1', resolve)
    })
    let viewer: Browser | undefined
    const contexts: BrowserContext[] = []
    try {
      await use(async (engine = 'chrome') => {
        if (engine === 'webkit') viewer ??= await webkit.launch({channel: undefined, args: []})
        if (engine === 'firefox') viewer ??= await firefox.launch({channel: undefined, args: [], firefoxUserPrefs: {
          'media.volume_scale': '0.0',
          'media.cubeb.force_sample_rate': 48000,
          'media.autoplay.default': 0,
        }})
        const context = await (viewer && engine !== 'chrome' ? viewer : browser).newContext({
          baseURL: webOrigin,
          viewport: {width: 1280, height: 800},
          reducedMotion: 'reduce',
        })
        contexts.push(context)
        await context.addInitScript(installSyntheticMedia)
        const page = await context.newPage()
        page.on('pageerror', error => console.error(engine, 'page error', error.name,
          error.message.replace(/[A-Za-z0-9_-]{32,}/g, '[redacted]').slice(0, 120)))
        return page
      })
    } finally {
      await Promise.all(contexts.map(context => context.close()))
      await viewer?.close()
      await new Promise<void>(resolve => service.close(() => resolve()))
    }
  },
})

export function button(page: Page | Locator, name: string) {
  return page.getByRole('button', {name, exact: true})
}

export async function join(page: Page, name: string, invitation?: string) {
  await page.goto(invitation ?? '/')
  if (invitation) await page.getByRole('link', {name: 'Open in browser'}).click()
  await page.getByLabel('Your name').fill(name)
  await button(page, invitation ? 'Join room' : 'Create a room').click()
  const leave = button(page, 'Leave')
  const error = page.getByRole('alert')
  await expect(leave.or(error).first()).toBeVisible({timeout: 15000})
  if (await error.isVisible()) {
    const message = (await error.innerText()).replace(/[A-Za-z0-9_-]{32,}/g, '[redacted]')
    throw new Error('Joining failed: ' + message)
  }
  await expect(leave).toBeVisible()
}

export async function copyInvitation(page: Page) {
  await button(page, 'Copy invite').click()
  const link = await page.evaluate(() => (window as unknown as TestWindow).synthetic.copied)
  expect(link.startsWith(webOrigin + '/join#')).toBe(true)
  expect(/^[a-zA-Z0-9_-]{32}$/.test(link.slice(webOrigin.length + 6))).toBe(true)
  return link
}

export async function captureState(page: Page) {
  return page.evaluate(() => {
    const {requests, tracks, playbackMessages, routes} = (window as unknown as TestWindow).synthetic
    return {requests, routes, live: tracks.filter(track => track.readyState === 'live').map(track => track.kind), playbackMessages}
  })
}

export async function readings(page: Page) {
  return page.evaluate(() => (window as unknown as TestWindow).roomtoneTest.probe().map(({meter, owner, kind, volume, muted}) => {
    const values = new Float32Array(meter.fftSize)
    meter.getFloatTimeDomainData(values)
    const tone = (hz: number) => {
      let x = 0, y = 0
      for (let i = 0; i < values.length; i++) {
        const angle = 2 * Math.PI * hz * i / meter.context.sampleRate
        x += values[i] * Math.cos(angle)
        y += values[i] * Math.sin(angle)
      }
      return 2 * Math.hypot(x, y) / values.length
    }
    return {owner, kind, volume, muted, voice: tone(440), film: tone(880), returned: tone(1100)}
  }))
}

export async function measureTiming(page: Page, duration: number, audioOnly = false) {
  return page.evaluate(async ({duration, audioOnly}) => {
    const state = window as unknown as TestWindow
    let video: HTMLVideoElement | null = null
    let samples = new Float32Array(0)
    const pixels = document.createElement('canvas').getContext('2d', {willReadFrequently: true})!
    const flashes: {observed: number; presented: number}[] = []
    const pulses: number[] = []
    let lit = false
    let loud = false
    let frame = 0
    function inspect(_now: number, metadata: VideoFrameCallbackMetadata) {
      if (!video?.isConnected) return
      pixels.drawImage(video, 0, 0, 1, 1, 0, 0, 1, 1)
      const white = pixels.getImageData(0, 0, 1, 1).data[0] > 180
      if (white && !lit) flashes.push({observed: performance.now(), presented: metadata.presentationTime})
      lit = white
      frame = video.requestVideoFrameCallback(inspect)
    }
    // Keep measuring across a track replacement or a tile remount.
    function watch() {
      const current = document.querySelector<HTMLVideoElement>('figure[data-kind=share] video')
      if (current === video) return
      video?.cancelVideoFrameCallback(frame)
      video = current
      if (video) frame = video.requestVideoFrameCallback(inspect)
    }
    const observer = new MutationObserver(watch)
    function stopWatching() {
      observer.disconnect()
      video?.cancelVideoFrameCallback(frame)
    }
    if (!audioOnly) {
      observer.observe(document.body, {subtree: true, childList: true})
      watch()
    }
    // Sample the post-gain meters between the one-second tone checks.
    // Keep timing gaps in the sampler separate from silence at the meter.
    const silence = {mic: {samples: 0, quiet: 0, longestMs: 0, since: 0},
      system: {samples: 0, quiet: 0, longestMs: 0, since: 0}}
    let previous = performance.now()
    let maxPollGapMs = 0
    const timer = setInterval(() => {
      const now = performance.now()
      maxPollGapMs = Math.max(maxPollGapMs, now - previous)
      const sources = state.roomtoneTest.probe()
      for (const kind of audioOnly ? ['mic'] as const : ['mic', 'system'] as const) {
        const signal = silence[kind]
        signal.samples++
        if (now - previous > 50) signal.since = 0
        if ((sources.find(item => item.kind === kind)?.level ?? 0) >= 0.01) signal.since = 0
        else {
          signal.quiet++
          signal.since ||= now
          signal.longestMs = Math.max(signal.longestMs, Math.round(now - signal.since))
        }
      }
      previous = now
      const source = sources.find(item => item.kind === 'system')
      if (!source) return
      const {meter, volume} = source
      if (samples.length !== meter.fftSize) samples = new Float32Array(meter.fftSize)
      meter.getFloatTimeDomainData(samples)
      const peak = samples.findIndex(value => Math.abs(value) > 0.3 * volume)
      if (peak >= 0 && !loud) pulses.push(performance.now() - (samples.length - peak) * 1000 / meter.context.sampleRate)
      loud = peak >= 0
    }, 8)
    await new Promise(resolve => setTimeout(resolve, duration))
    stopWatching()
    clearInterval(timer)
    // Match each pulse once. A two-hour run must not compare every flash to all 7,200 pulses.
    const offsets: number[] = []
    const presentationOffsets: number[] = []
    const signed: number[] = []
    const readDelays: number[] = []
    let index = 0
    for (const {observed: flash, presented} of flashes) {
      while (index < pulses.length && pulses[index] < flash - 500) index++
      if (index >= pulses.length || pulses[index] > flash + 500) continue
      if (index + 1 < pulses.length && Math.abs(pulses[index + 1] - flash) < Math.abs(pulses[index] - flash)) index++
      const pulse = pulses[index++]
      offsets.push(Math.abs(flash - pulse))
      signed.push(Math.round(presented - pulse))
      presentationOffsets.push(Math.abs(presented - pulse))
      readDelays.push(flash - presented)
    }
    const p95 = (values: number[]) => values.sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1]
    const byInterval = []
    // Keep the sign to tell late pictures from late audio without recording content.
    for (let i = 0; i < signed.length; i += 10) {
      const group = signed.slice(i, i + 10)
      byInterval.push({firstPulse: i, min: Math.min(...group), max: Math.max(...group)})
    }
    const {mic, system} = silence
    const audio = {maxPollGapMs: Math.round(maxPollGapMs),
      mic: {samples: mic.samples, quiet: mic.quiet, longestMs: mic.longestMs},
      system: audioOnly ? undefined : {samples: system.samples, quiet: system.quiet, longestMs: system.longestMs}}
    return {flashes: flashes.length, pulses: pulses.length, matches: offsets.length, audio,
      p95: p95(offsets), presentationP95: p95(presentationOffsets), readDelayP95: p95(readDelays), byInterval}
  }, {duration, audioOnly})
}

export {expect}
export type {TestWindow}
