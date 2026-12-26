import { PCMBuffer } from './pcm-buffer'

declare class AudioWorkletProcessor {
  readonly port: MessagePort
}
declare function registerProcessor(name: string, processor: typeof AudioWorkletProcessor): void

class StereoInput extends AudioWorkletProcessor {
  private readonly buffer = new PCMBuffer()

  constructor() {
    super()
    this.port.onmessage = ({ data }: MessageEvent<ArrayBuffer>) => {
      this.buffer.push(data)
      this.port.postMessage(data.byteLength)
    }
  }

  process(_inputs: Float32Array[][], outputs: Float32Array[][]) {
    const [left, right] = outputs[0]
    this.buffer.render(left, right)
    return true
  }
}

registerProcessor('roomtone-stereo', StereoInput)
