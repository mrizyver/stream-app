export class AudioInput {
  readonly meter: AnalyserNode
  readonly gain: GainNode
  readonly track: MediaStreamTrack
  private input: MediaStreamAudioSourceNode
  private readonly destination: MediaStreamAudioDestinationNode

  constructor(private readonly context: AudioContext, public capture: MediaStreamTrack) {
    this.input = context.createMediaStreamSource(new MediaStream([capture]))
    this.meter = context.createAnalyser()
    this.gain = context.createGain()
    this.destination = context.createMediaStreamDestination()
    this.input.connect(this.gain).connect(this.meter).connect(this.destination)
    this.track = this.destination.stream.getAudioTracks()[0]
  }

  replace(capture: MediaStreamTrack) {
    const next = this.context.createMediaStreamSource(new MediaStream([capture]))
    this.input.disconnect()
    this.capture.onended = null
    this.capture.stop()
    this.capture = capture
    this.input = next
    this.input.connect(this.gain)
  }

  close(stopCapture?: () => void) {
    this.capture.onended = null
    if (stopCapture) stopCapture()
    else this.capture.stop()
    this.input.disconnect()
    this.gain.disconnect()
    this.meter.disconnect()
    this.track.stop()
  }
}
