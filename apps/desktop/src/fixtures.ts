import type {Call} from './session'

const frequencies = [440, 660, 880, 1100]

// All clients in this test share the same wall clock. Sample the decoded video
// and the post-gain PCM before the muted Electron output, never the speakers.
export function measureMovie(call: Call) {
  const video = [...document.querySelectorAll('figure')].find(tile =>
    tile.querySelector('figcaption span')?.textContent === 'Movie')!.querySelector('video')!
  const meter = [...call.incoming.values()].find(item => item.source.label === 'Movie audio')!.playback!.meter
  const pixels = document.createElement('canvas').getContext('2d', {willReadFrequently: true})!
  const audio = new Float32Array(meter.fftSize)
  const flashes: number[] = []
  const pulses: number[] = []
  let lit = false
  let loud = false
  let frame = 0
  const inspect: VideoFrameRequestCallback = (_, metadata) => {
    pixels.drawImage(video, 0, 0, 1, 1, 0, 0, 1, 1)
    const white = pixels.getImageData(0, 0, 1, 1).data[0] > 180
    // Use the compositor timestamp, even if a busy renderer delivers the
    // callback late. Keep the same epoch as the sender's movie timestamps.
    if (white && !lit) flashes.push(performance.timeOrigin + metadata.presentationTime)
    lit = white
    frame = video.requestVideoFrameCallback(inspect)
  }
  frame = video.requestVideoFrameCallback(inspect)
  const timer = setInterval(() => {
    meter.getFloatTimeDomainData(audio)
    const peak = audio.findIndex(value => Math.abs(value) > 0.3)
    if (peak >= 0 && !loud) {
      const elapsed = (audio.length - peak) * 1000 / meter.context.sampleRate
      pulses.push(performance.timeOrigin + performance.now() - elapsed)
    }
    loud = peak >= 0
  }, 8)
  const stop = () => {
    clearInterval(timer)
    video.cancelVideoFrameCallback(frame)
    call.offClose(stop)
  }
  call.onClose(stop)
  return {flashes, pulses, stop}
}

export function probe(call: Call, tapered = false) {
  return [...call.incoming.values()].flatMap(({source, playback}) => {
    if (!playback) return []
    const {meter, element} = playback
    const data = new Float32Array(meter.fftSize)
    meter.getFloatTimeDomainData(data)
    const rms = Math.sqrt(data.reduce((sum, sample) => sum + sample ** 2, 0) / data.length)
    const tones = frequencies.map(hz => {
      let x = 0, y = 0
      data.forEach((value, i) => {
        const angle = 2 * Math.PI * hz * i / meter.context.sampleRate
        // A Hann window limits spill from the 880 Hz reference into the
        // 1100 Hz return measurement when the meter spans partial periods.
        const weight = tapered ? 1 - Math.cos(2 * Math.PI * i / data.length) : 1
        x += weight * value * Math.cos(angle)
        y += weight * value * Math.sin(angle)
      })
      return 2 * Math.hypot(x, y) / data.length
    })
    return [{label: source.label, rms, tones, sink: element.sinkId, playing: !element.paused && !element.muted}]
  })
}

// The counter and tone envelope use the same sample clock. A flash marks each second.
export async function publishFixture(call: Call, returnOnly: boolean) {
  if (!window.desktop.testMode) throw Error('Test inputs are disabled.')
  const context = call.context
  const pair = crypto.randomUUID()
  const labels = returnOnly ? ['Call return'] : (window as Window & {movieOnly?: boolean}).movieOnly
    ? ['Movie audio'] : ['Mic A', 'Mic B', 'Movie audio']
  const canvas = document.createElement('canvas')
  const options = window as Window & {fullResolutionMovie?: boolean; movieMotion?: boolean}
  canvas.width = options.fullResolutionMovie ? 1920 : 640
  canvas.height = options.fullResolutionMovie ? 1080 : 360
  const draw = canvas.getContext('2d')!
  const texture = document.createElement('canvas')
  if (options.movieMotion) {
    texture.width = Math.floor(canvas.width / 3)
    texture.height = Math.floor(canvas.height / 3)
    const ctx = texture.getContext('2d')!
    const pixels = ctx.createImageData(texture.width, texture.height)
    for (let i = 0; i < pixels.data.length; i += 4) {
      pixels.data[i] = pixels.data[i + 1] = pixels.data[i + 2] = Math.random() * 100
      pixels.data[i + 3] = 255
    }
    ctx.putImageData(pixels, 0, 0)
  }
  const video = canvas.captureStream(30).getVideoTracks()[0]
  // Use the same encoder hint as a desktop screen capture.
  video.contentHint = 'motion'
  // Run the fixture on the audio thread so renderer stalls cannot erase a
  // pulse or shift the film clock. Use one sample-aligned loop per source.
  const start = context.currentTime
  const inputs = labels.map((label, index) => {
    const movie = label === 'Movie audio'
    const hz = frequencies[returnOnly ? 3 : movie ? 2 : index]
    const buffer = context.createBuffer(2, 48000, 48000)
    const samples = buffer.getChannelData(0)
    for (let i = 0; i < samples.length; i++) {
      const amplitude = movie && i < 4800 ? 0.55 : 0.16
      samples[i] = Math.sin(2 * Math.PI * hz * i / 48000) * amplitude
    }
    buffer.copyToChannel(samples, 1)
    const node = context.createBufferSource()
    const destination = context.createMediaStreamDestination()
    node.buffer = buffer
    node.loop = true
    node.connect(destination)
    node.start(start)
    const track = destination.stream.getAudioTracks()[0]
    return {track, stop() {
      node.stop()
      node.disconnect()
      track.stop()
    }}
  })
  const timestamps: number[] = []
  if (!returnOnly) Object.assign(window, {movieTimestamps: timestamps})
  let lastVideo = -1
  const timer = setInterval(() => {
    const number = Math.floor((context.currentTime - start) * 30)
    if (number === lastVideo) return
    if (Math.floor(number / 30) !== Math.floor(lastVideo / 30)) timestamps.push(Date.now())
    lastVideo = number
    // Keep the marker visible on downscaled frames without forcing a
    // full-frame scene cut twice each second on the timing-only fixture.
    const flash = number % 30 < 3
    draw.fillStyle = flash && (options.movieMotion || !options.fullResolutionMovie) ? 'white' : '#162d45'
    draw.fillRect(0, 0, canvas.width, canvas.height)
    if (flash && !options.movieMotion && options.fullResolutionMovie) {
      draw.fillStyle = 'white'
      draw.fillRect(0, 0, 96, 96)
    }
    if (options.movieMotion && !flash) {
      const x = number * 4 % texture.width
      draw.drawImage(texture, x, 0, canvas.width / 2, canvas.height / 2)
      draw.drawImage(texture, x - texture.width, 0, canvas.width / 2, canvas.height / 2)
    }
    draw.fillStyle = '#ff9258'
    draw.font = 'bold 84px monospace'
    draw.fillText(String(number).padStart(6, '0'), 155, 204)
  }, 10)
  const stop = () => {
    clearInterval(timer)
    inputs.forEach(input => input.stop())
    video.stop()
  }
  try {
    const sources = inputs.map((input, i) => ({
      id: crypto.randomUUID(), kind: labels[i] === 'Movie audio' ? 'app' : 'mic',
      label: labels[i], pair: labels[i] === 'Movie audio' ? pair : undefined,
    } as const))
    for (const [i, input] of inputs.entries()) {
      await call.publish(sources[i], input.track, () => {
        input.stop()
        if (inputs.every(item => item.track.readyState === 'ended')) clearInterval(timer)
      })
    }
    if (returnOnly) video.stop()
    else {
      await call.publish({id: pair, kind: 'share', label: 'Movie', pair}, video)
      await call.enablePlayback(pair)
    }
  } catch (error) {
    stop()
    throw error
  }
}
