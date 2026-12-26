import workletUrl from './pcm-worklet.ts?worker&url'
import { capacity, PCMFrames } from './pcm-buffer'

const modules = new WeakMap<AudioContext, Promise<void>>()

export async function createPCM(context: AudioContext, onError?: (message: string) => void) {
  if (context.sampleRate !== 48000) throw Error('Capture requires a 48 kHz audio context.')
  let module = modules.get(context)
  if (!module) {
    module = context.audioWorklet.addModule(workletUrl)
    modules.set(context, module)
    module.catch(() => modules.delete(context))
  }
  await module
  const node = new AudioWorkletNode(context, 'roomtone-stereo', {
    numberOfInputs: 0,
    numberOfOutputs: 1,
    outputChannelCount: [2],
  })
  const destination = context.createMediaStreamDestination()
  node.connect(destination)
  const track = destination.stream.getAudioTracks()[0]
  let stopped = false
  const frames = new PCMFrames()
  let queued = 0
  node.port.onmessage = ({ data }: MessageEvent<number>) => { queued -= data }
  node.onprocessorerror = () => {
    stop()
    onError?.('Audio processing stopped. Restart this source.')
  }

  function push(bytes: ArrayBuffer) {
    if (stopped || !bytes.byteLength) return
    // Bound the port backlog even when the context is suspended.
    bytes = frames.align(bytes)
    const remaining = capacity * 8 - queued
    if (!bytes.byteLength || !remaining) return
    if (bytes.byteLength > remaining) bytes = bytes.slice(-remaining)
    queued += bytes.byteLength
    node.port.postMessage(bytes, [bytes])
  }

  function stop() {
    if (stopped) return
    stopped = true
    node.onprocessorerror = null
    node.port.onmessage = null
    node.port.close()
    node.disconnect()
    track.stop()
  }
  return { track, push, stop }
}

export async function captureAudio(
  context: AudioContext,
  id: string,
  target: string,
  onError: (message: string) => void,
) {
  const pcm = await createPCM(context, fail)
  let stopped = false
  let lastSample = performance.now()
  const watchdog = setInterval(() => {
    if (performance.now() - lastSample >= 5000) {
      fail('No audio samples received. Check playback and audio capture permissions.')
    }
  }, 1000)
  const unsubscribe = window.desktop.onSamples((source, bytes) => {
    if (source !== id || !bytes.byteLength) return
    lastSample = performance.now()
    pcm.push(bytes)
  })
  const unsubscribeFailure = window.desktop.onFailure((source, message) => {
    if (source === id) fail(message)
  })
  function fail(message: string) {
    if (stopped) return
    stop()
    onError(message)
  }
  function stop() {
    if (stopped) return
    stopped = true
    clearInterval(watchdog)
    unsubscribe()
    unsubscribeFailure()
    pcm.stop()
    void window.desktop.stopCapture(id).catch(() => {})
  }
  try {
    await window.desktop.startCapture(id, target)
    if (stopped) throw Error('Audio capture ended during startup.')
    return { track: pcm.track, stop }
  } catch (error) {
    stop()
    throw error
  }
}
