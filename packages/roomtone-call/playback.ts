import {defaultMix, effectiveMix, type Mix} from './contracts'

// Each output has its own graph and device. The meter reads the signal after local gain.
export class Playback {
  readonly element = new Audio()
  private readonly receiver = new Audio()
  readonly meter: AnalyserNode
  private readonly input: MediaStreamAudioSourceNode
  private readonly gain: GainNode
  private readonly destination: MediaStreamAudioDestinationNode
  private route = ''
  private available = false
  private revision = 0
  private switching = Promise.resolve()
  private closed = false
  error = ''

  constructor(context: AudioContext, track: MediaStreamTrack, private changed: () => void,
              private report: (message: string) => void,
              private onSinkFailure?: (device: string) => void, private onOutputChanged?: () => void) {
    // Chromium needs an active media element to pull the remote WebRTC audio.
    // Keep that element silent and route only the processed signal to the output.
    const stream = new MediaStream([track])
    this.receiver.muted = true
    this.receiver.srcObject = stream
    void this.receiver.play().catch(error => {
      if (!this.closed) {
        this.error = String(error)
        this.report(this.error)
        this.changed()
      }
    })
    this.input = context.createMediaStreamSource(stream)
    this.gain = context.createGain()
    this.meter = context.createAnalyser()
    this.destination = context.createMediaStreamDestination()
    this.input.connect(this.gain).connect(this.meter).connect(this.destination)
    this.element.srcObject = this.destination.stream
    this.element.muted = true
  }

  update(mix: Mix = defaultMix, output: string, devices: string[]) {
    if (this.closed) return
    const {volume, device} = effectiveMix(mix, output)
    this.gain.gain.value = volume
    const available = device === 'default' || devices.includes(device)
    // Gain changes and repeated device notifications must not retry a failed fallback.
    if (this.route === device && this.available === available) return
    this.route = device
    this.available = available
    const revision = ++this.revision
    this.element.muted = true
    if (!available) {
      this.failSink(device, 'Output disconnected. Choose another device.')
      return
    }
    this.error = ''
    // Serialize sink changes so a slow previous switch cannot override a newer choice.
    this.switching = this.switching.then(() => this.switchOutput(device, revision))
  }

  private failSink(device: string, message: string) {
    this.error = message
    if (device !== 'default' && this.onSinkFailure) this.onSinkFailure(device)
    else this.report(message)
  }

  private async switchOutput(device: string, revision: number) {
    if (revision !== this.revision) return
    try {
      if (this.element.sinkId !== device && !(device === 'default' && !this.element.sinkId)) {
        await this.element.setSinkId(device)
      }
    } catch (error) {
      if (revision === this.revision) {
        this.failSink(device, String(error))
        if (revision === this.revision) this.changed()
      }
      return
    }
    if (revision !== this.revision) return
    try {
      await this.element.play()
    } catch (error) {
      if (revision === this.revision) {
        this.error = String(error)
        this.report(this.error)
        this.changed()
      }
      return
    }
    if (revision !== this.revision) return
    this.element.muted = false
    if (revision > 1 || device !== 'default') this.onOutputChanged?.()
    this.changed()
  }

  close() {
    this.closed = true
    ++this.revision
    this.element.pause()
    this.receiver.pause()
    this.receiver.srcObject = null
    this.element.srcObject = null
    this.input.disconnect()
    this.gain.disconnect()
    this.meter.disconnect()
    this.destination.stream.getTracks().forEach(track => track.stop())
  }
}

export function level(meter: AnalyserNode) {
  const values = new Float32Array(meter.fftSize)
  meter.getFloatTimeDomainData(values)
  return Math.sqrt(values.reduce((sum, sample) => sum + sample * sample, 0) / values.length)
}
