// Native helpers deliver stereo Float32LE, with no alignment guarantee on pipe reads.
export class PCMFrames {
  private remainder = new Uint8Array(0)

  align(bytes: ArrayBuffer): ArrayBuffer {
    if (!this.remainder.length && bytes.byteLength % 8 === 0) return bytes
    const data = new Uint8Array(this.remainder.length + bytes.byteLength)
    data.set(this.remainder)
    data.set(new Uint8Array(bytes), this.remainder.length)
    const end = data.length - data.length % 8
    this.remainder = data.slice(end)
    return data.buffer.slice(0, end)
  }
}

export const capacity = 8192

export class PCMBuffer {
  private readonly samples = new Float32Array(capacity * 2)
  private read = 0
  private available = 0
  private playing = false

  push(bytes: ArrayBuffer) {
    const view = new DataView(bytes)
    // Keep the most recent audio when the producer outruns playback.
    const start = Math.max(0, bytes.byteLength - capacity * 8)
    for (let offset = start; offset < bytes.byteLength; offset += 8) {
      const index = (this.read + this.available) % capacity
      const left = view.getFloat32(offset, true)
      const right = view.getFloat32(offset + 4, true)
      this.samples[index * 2] = Number.isFinite(left) ? left : 0
      this.samples[index * 2 + 1] = Number.isFinite(right) ? right : 0
      if (this.available === capacity) this.read = (this.read + 1) % capacity
      else this.available++
    }
  }

  render(left: Float32Array, right: Float32Array) {
    // Prime with 32 ms of audio after startup or an underrun.
    if (this.available >= 1536) this.playing = true
    const frames = this.playing ? Math.min(left.length, this.available) : 0
    for (let i = 0; i < frames; i++) {
      left[i] = this.samples[this.read * 2]
      right[i] = this.samples[this.read * 2 + 1]
      this.read = (this.read + 1) % capacity
    }
    this.available -= frames
    if (frames < left.length) {
      left.fill(0, frames)
      right.fill(0, frames)
      this.playing = false
    }
  }
}
