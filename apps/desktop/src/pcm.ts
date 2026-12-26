import workletUrl from './pcm-worklet.ts?worker&url'
import { capacity, PCMFrames } from './pcm-buffer'

const modules = new WeakMap<AudioContext, Promise<void>>()

export async function createPCM(context: AudioContext, onError?: (message: string) => void, onSignal?: () => void) {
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
    if (onSignal && new Float32Array(bytes).some(sample => Number.isFinite(sample) && sample !== 0)) {
      onSignal()
    }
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
  onSilence?: () => void,
) {
  let waitingForSignal = !!onSilence
  let stopped = false
  let lastSample = performance.now()
  const started = lastSample
  let lastSignal = started
  let activity: 'waiting' | 'silent' | 'signal' = 'waiting'
  const pcm = await createPCM(context, fail, () => {
    waitingForSignal = false
    if (target !== 'system') return
    lastSignal = performance.now()
    if (activity !== 'signal') window.desktop.logEvent?.('source', 'stream audio signal detected')
    activity = 'signal'
  })
  const tabAudio = target === 'system' && window.desktop.tabAudio
  let awaitingTab = tabAudio
  let stalled = false
  // Only warn during startup. Pausing a player should keep its source live.
  const watchdog = setInterval(() => {
    const now = performance.now()
    if (awaitingTab && now - started >= 90000) {
      fail('Tab audio timed out. Unmute the stream and select a tab in Chrome or Edge.')
    } else if (!awaitingTab && now - lastSample >= 5000) {
      // A busy browser can pause delivery while its tab and audio track stay live.
      // Preserve the existing capture and receiver mix during a short stall.
      if (!tabAudio) return fail('No audio samples received. Check playback and audio capture permissions.')
      if (!stalled) {
        stalled = true
        window.desktop.logEvent?.('source', 'tab audio stalled')
      }
      if (now - lastSample >= 20000) fail('Tab audio stopped responding. Unmute stream sound to select the tab again.')
    } else if (waitingForSignal && now - started >= 5000) {
      waitingForSignal = false
      onSilence?.()
    } else if (target === 'system' && !awaitingTab && now - lastSignal >= 5000 && activity !== 'silent') {
      activity = 'silent'
      window.desktop.logEvent?.('source', 'stream audio silent for 5 seconds')
    }
  }, 1000)
  const unsubscribe = window.desktop.onSamples((source, bytes) => {
    if (source !== id || !bytes.byteLength) return
    if (stalled) {
      stalled = false
      window.desktop.logEvent?.('source', 'tab audio resumed after ' + Math.round(performance.now() - lastSample) + ' ms')
    }
    if (awaitingTab) lastSignal = performance.now()
    awaitingTab = false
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
