import { afterEach, expect, it, vi } from 'vitest'
import { captureAudio, createPCM } from './pcm'
import { capacity, PCMBuffer, PCMFrames } from './pcm-buffer'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

function stereo(count: number) {
  const bytes = new ArrayBuffer(count * 8)
  const view = new DataView(bytes)
  for (let i = 0; i < count; i++) {
    view.setFloat32(i * 8, i / 16384, true)
    view.setFloat32(i * 8 + 4, -i / 16384, true)
  }
  return bytes
}

function read(buffer: PCMBuffer, count: number) {
  const left = new Float32Array(count)
  const right = new Float32Array(count)
  buffer.render(left, right)
  return { left, right }
}

it('preserves left and right samples through partial floats and split stereo frames', () => {
  const bytes = stereo(2048)
  const frames = new PCMFrames()
  const buffer = new PCMBuffer()
  for (let i = 0; i < bytes.byteLength; i += 13) {
    buffer.push(frames.align(bytes.slice(i, i + 13)))
  }
  const { left, right } = read(buffer, 2048)
  expect(left).toEqual(Float32Array.from(left, (_, i) => i / 16384))
  expect(right).toEqual(Float32Array.from(right, (_, i) => -i / 16384))
})

it('drops stale frames on overflow, outputs silence on underrun and primes again', () => {
  const buffer = new PCMBuffer()
  buffer.push(stereo(capacity + 128))
  const { left } = read(buffer, capacity + 1)
  expect(left[0]).toBe(128 / 16384)
  expect(left[capacity - 1]).toBe((capacity + 127) / 16384)
  expect(left[capacity]).toBe(0)
  buffer.push(stereo(128))
  expect(read(buffer, 128).left.every(sample => sample === 0)).toBe(true)
  buffer.push(stereo(1536))
  expect(read(buffer, 128).left[127]).toBe(127 / 16384)
})

it('preserves unread samples across wraparound and silences non-finite values per channel', () => {
  const buffer = new PCMBuffer()
  buffer.push(stereo(capacity))
  read(buffer, capacity - 2)
  const bytes = stereo(4)
  const view = new DataView(bytes)
  view.setFloat32(8, NaN, true)
  view.setFloat32(20, Infinity, true)
  buffer.push(bytes)
  const {left, right} = read(buffer, 7)
  expect([...left]).toEqual([capacity - 2, capacity - 1, 0, 0, 2, 3, 0].map(n => n / 16384))
  expect(Array.from(right, n => n * 16384)).toEqual([2 - capacity, 1 - capacity, -0, -1, 0, -3, 0])
})

function setupCapture() {
  const track = { stop: vi.fn() }
  const port = { postMessage: vi.fn(), close: vi.fn(), onmessage: null as ((event: {data: number}) => void) | null }
  const disconnect = vi.fn()
  const nodes: AudioWorkletNode[] = []
  vi.stubGlobal('AudioWorkletNode', class {
    port = port
    disconnect = disconnect
    connect = vi.fn()
    constructor() { nodes.push(this as unknown as AudioWorkletNode) }
  })
  const addModule = vi.fn().mockResolvedValue(undefined)
  const context = {
    sampleRate: 48000,
    audioWorklet: { addModule },
    createMediaStreamDestination: () => ({ stream: { getAudioTracks: () => [track] } }),
  } as unknown as AudioContext
  const unsubscribe = vi.fn()
  const desktop = {
    logEvent: vi.fn(),
    onSamples: vi.fn<typeof window.desktop.onSamples>(() => unsubscribe),
    onFailure: vi.fn<typeof window.desktop.onFailure>(() => unsubscribe),
    startCapture: vi.fn<typeof window.desktop.startCapture>().mockResolvedValue(undefined),
    stopCapture: vi.fn().mockResolvedValue(undefined),
  }
  vi.stubGlobal('window', { desktop })
  const onError = vi.fn()
  return {context, addModule, desktop, nodes, port, track, disconnect, unsubscribe, onError}
}

it('routes only the requested helper and releases resources once on failure', async () => {
  const {context, desktop, onError, port, unsubscribe, track, disconnect} = setupCapture()
  const capture = await captureAudio(context, 'one', '123', onError)
  const samples = desktop.onSamples.mock.calls[0][0]
  const failure = desktop.onFailure.mock.calls[0][0]
  samples('two', stereo(128))
  samples('one', stereo(128))
  failure('one', 'Player closed')
  capture.stop()
  samples('one', stereo(128))
  expect(port.postMessage).toHaveBeenCalledTimes(1)
  expect(onError).toHaveBeenCalledWith('Player closed')
  expect(unsubscribe).toHaveBeenCalledTimes(2)
  expect(desktop.stopCapture).toHaveBeenCalledTimes(1)
  expect(track.stop).toHaveBeenCalledTimes(1)
  expect(disconnect).toHaveBeenCalledTimes(1)
  expect(port.close).toHaveBeenCalledTimes(1)
})

it('rejects unsupported rates and retries a failed module load once for concurrent sources', async () => {
  const {context, addModule, nodes} = setupCapture()
  await expect(createPCM({...context, sampleRate: 44100} as AudioContext)).rejects.toThrow('48 kHz')
  expect(addModule).not.toHaveBeenCalled()
  addModule.mockRejectedValueOnce(Error('Worklet unavailable'))
  await expect(createPCM(context)).rejects.toThrow('Worklet unavailable')
  const sources = await Promise.all([createPCM(context), createPCM(context)])
  expect(addModule).toHaveBeenCalledTimes(2)
  expect(nodes).toHaveLength(2)
  sources.forEach(source => source.stop())
})

it('bounds queued PCM while suspended and resumes on acknowledgement without splitting a frame', async () => {
  const {context, port} = setupCapture()
  const pcm = await createPCM(context)
  const bytes = stereo(capacity + 2)
  pcm.push(bytes.slice(0, 3))
  expect(port.postMessage).not.toHaveBeenCalled()
  pcm.push(bytes.slice(3))
  pcm.push(stereo(2))
  expect(port.postMessage).toHaveBeenCalledTimes(1)
  expect(port.postMessage.mock.calls[0][0]).toEqual(bytes.slice(16))
  port.onmessage!({data: 16})
  pcm.push(stereo(4))
  expect(port.postMessage.mock.calls[1][0]).toEqual(stereo(4).slice(16))
  pcm.stop()
  pcm.push(stereo(1))
  expect(port.postMessage).toHaveBeenCalledTimes(2)
})

it('times out only after five seconds without samples from the selected helper', async () => {
  vi.useFakeTimers()
  const {context, desktop, onError, track, unsubscribe} = setupCapture()
  const capture = await captureAudio(context, 'one', '123', onError)
  const samples = desktop.onSamples.mock.calls[0][0]
  vi.advanceTimersByTime(4000)
  samples('one', stereo(1))
  vi.advanceTimersByTime(4000)
  samples('two', stereo(1))
  samples('one', new ArrayBuffer(0))
  expect(onError).not.toHaveBeenCalled()
  vi.advanceTimersByTime(1000)
  expect(onError).toHaveBeenCalledWith(expect.stringContaining('No audio samples'))
  vi.advanceTimersByTime(5000)
  capture.stop()
  expect(onError).toHaveBeenCalledTimes(1)
  expect(desktop.stopCapture).toHaveBeenCalledTimes(1)
  expect(track.stop).toHaveBeenCalledTimes(1)
  expect(unsubscribe).toHaveBeenCalledTimes(2)
  expect(vi.getTimerCount()).toBe(0)
})

it('reports silent app audio once without stopping playback when the player starts late', async () => {
  vi.useFakeTimers()
  const {context, desktop, onError, track} = setupCapture()
  const onSilence = vi.fn()
  const capture = await captureAudio(context, 'one', '123', onError, onSilence)
  const samples = desktop.onSamples.mock.calls[0][0]
  const silence = new Float32Array(256).fill(-0).buffer
  for (let i = 0; i < 10; i++) {
    samples('one', silence.slice(0, 3))
    samples('one', silence.slice(3))
    vi.advanceTimersByTime(1000)
  }
  expect(onSilence).toHaveBeenCalledTimes(1)
  expect(onError).not.toHaveBeenCalled()
  expect(track.stop).not.toHaveBeenCalled()
  samples('one', stereo(128))
  capture.stop()
})

it('keeps a selected tab through a short packet stall and releases it after a sustained outage', async () => {
  vi.useFakeTimers()
  const {context, desktop, onError, port} = setupCapture()
  Object.assign(desktop, {tabAudio: true})
  const capture = await captureAudio(context, 'one', 'system', onError)
  const samples = desktop.onSamples.mock.calls[0][0]
  samples('one', stereo(128))
  vi.advanceTimersByTime(9000)
  expect(desktop.logEvent).toHaveBeenCalledWith('source', 'tab audio stalled')
  expect(desktop.stopCapture).not.toHaveBeenCalled()
  samples('one', stereo(128))
  expect(desktop.logEvent).toHaveBeenCalledWith('source', 'tab audio resumed after 9000 ms')
  expect(port.postMessage).toHaveBeenCalledTimes(2)
  vi.advanceTimersByTime(19000)
  expect(onError).not.toHaveBeenCalled()
  vi.advanceTimersByTime(1000)
  expect(onError).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('Unmute stream sound'))
  capture.stop()
  expect(desktop.stopCapture).toHaveBeenCalledOnce()
})

it('distinguishes browser approval, silent packets and a returning signal without logging each packet', async () => {
  vi.useFakeTimers()
  const {context, desktop, onError} = setupCapture()
  Object.assign(desktop, {tabAudio: true})
  const capture = await captureAudio(context, 'one', 'system', onError)
  const samples = desktop.onSamples.mock.calls[0][0]
  vi.advanceTimersByTime(6000)
  expect(desktop.logEvent).not.toHaveBeenCalled()
  for (let i = 0; i < 7; i++) {
    samples('one', new ArrayBuffer(1024))
    vi.advanceTimersByTime(1000)
  }
  samples('one', stereo(128))
  samples('one', stereo(128))
  expect(desktop.logEvent.mock.calls).toEqual([
    ['source', 'stream audio silent for 5 seconds'],
    ['source', 'stream audio signal detected'],
  ])
  expect(onError).not.toHaveBeenCalled()
  capture.stop()
})

it('does not warn about a pause after receiving audio', async () => {
  vi.useFakeTimers()
  const {context, desktop, onError} = setupCapture()
  const onSilence = vi.fn()
  const capture = await captureAudio(context, 'one', '123', onError, onSilence)
  const samples = desktop.onSamples.mock.calls[0][0]
  samples('one', stereo(128))
  for (let i = 0; i < 6; i++) {
    samples('one', new ArrayBuffer(1024))
    vi.advanceTimersByTime(1000)
  }
  expect(onSilence).not.toHaveBeenCalled()
  expect(onError).not.toHaveBeenCalled()
  capture.stop()
})

it('unwinds a failed helper launch, including the watchdog and both listeners', async () => {
  vi.useFakeTimers()
  const {context, desktop, onError, unsubscribe, track, port} = setupCapture()
  desktop.startCapture.mockRejectedValueOnce(Error('Helper missing'))
  await expect(captureAudio(context, 'one', '123', onError)).rejects.toThrow('Helper missing')
  expect(unsubscribe).toHaveBeenCalledTimes(2)
  expect(desktop.stopCapture).toHaveBeenCalledWith('one')
  expect(track.stop).toHaveBeenCalledTimes(1)
  expect(port.close).toHaveBeenCalledTimes(1)
  expect(vi.getTimerCount()).toBe(0)
  expect(onError).not.toHaveBeenCalled()
})

it('does not return a usable capture if the processor fails before startup completes', async () => {
  const {context, desktop, nodes, onError, track, port} = setupCapture()
  desktop.startCapture.mockImplementationOnce(async () => {
    nodes[0].onprocessorerror?.(new Event('processorerror') as ErrorEvent)
  })
  await expect(captureAudio(context, 'one', '123', onError)).rejects.toThrow('ended during startup')
  expect(onError).toHaveBeenCalledTimes(1)
  expect(track.stop).toHaveBeenCalledTimes(1)
  expect(port.close).toHaveBeenCalledTimes(1)
  expect(desktop.stopCapture).toHaveBeenCalledTimes(1)
})
