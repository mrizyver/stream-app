import {createSocket} from 'node:dgram'
import {once} from 'node:events'
import {isIPv4} from 'node:net'
import {networkInterfaces} from 'node:os'
import type {Page} from 'playwright'

// Only the presenter shapes packets. The viewer's return path stays open.
// Rewrite the remote candidate before Chrome can select an unshaped path.
export class Uplink {
  private socket = createSocket('udp4')
  private local = Object.values(networkInterfaces()).flatMap(items => items ?? [])
    .filter(item => item.family === 'IPv4' && !item.internal).map(item => item.address)
  private browser?: {address: string; port: number}
  private viewer?: {address: string; port: number}
  private timers = new Set<NodeJS.Timeout>()
  private next = 0
  private failure?: Error
  rate = 0
  bytes = 0
  dropped = 0
  returned = 0
  private maxQueueMs = 0

  constructor(private loopback: boolean, private lanViewer?: string, private lanPort = 0) {
    this.socket.on('error', () => { this.failure = Error('UDP relay failed') })
    this.socket.on('message', (packet, sender) => {
      if (!this.viewer) return
      if (sender.address === this.viewer.address && sender.port === this.viewer.port) {
        if (this.browser) {
          this.socket.send(packet, this.browser.port, this.browser.address)
          this.returned++
        }
        return
      }
      if (!this.local.includes(sender.address)) return
      this.browser ??= {address: sender.address, port: sender.port}
      if (sender.address !== this.browser.address || sender.port !== this.browser.port) return
      const transmit = () => {
        this.socket.send(packet, this.viewer!.port, this.viewer!.address)
        this.bytes += packet.length
      }
      if (!this.rate) return transmit()
      const now = performance.now()
      const due = Math.max(now, this.next) + packet.length * 8000 / this.rate
      if (due - now > 150) {
        this.dropped++
        return
      }
      this.next = due
      this.maxQueueMs = Math.max(this.maxQueueMs, due - now)
      const timer = setTimeout(() => {
        this.timers.delete(timer)
        transmit()
      }, due - now)
      this.timers.add(timer)
    })
  }

  takeQueuePeak() {
    const peak = Math.round(this.maxQueueMs)
    this.maxQueueMs = 0
    return peak
  }

  async attach(page: Page) {
    await page.exposeFunction('shapeCandidate', async (candidate: string) => {
      const fields = candidate.split(' ')
      const address = fields[4]
      if (fields[2]?.toLowerCase() !== 'udp' || !isIPv4(address) ||
          fields[7] !== (this.loopback ? 'host' : 'srflx') || this.viewer) return null
      if (this.lanViewer && address !== this.lanViewer) return null
      if (this.loopback && !this.lanViewer && !this.local.includes(address)) return null
      this.viewer = {address, port: Number(fields[5])}
      // For a second computer, use the route to that host rather than
      // trying to bind the viewer's address on the presenter's machine.
      const sameHost = this.loopback && !this.lanViewer
      this.socket.bind(this.lanPort, sameHost ? address : '0.0.0.0')
      await once(this.socket, 'listening')
      if (!sameHost) {
        this.socket.connect(this.viewer.port, address)
        await once(this.socket, 'connect')
        fields[4] = this.socket.address().address
        this.socket.disconnect()
      }
      fields[5] = String(this.socket.address().port)
      return fields.join(' ')
    })
    await page.addInitScript(() => {
      const original = RTCPeerConnection.prototype.addIceCandidate
      RTCPeerConnection.prototype.addIceCandidate = async function (candidate) {
        if (!candidate?.candidate) return
        const local = await (window as unknown as {shapeCandidate: (value: string) => Promise<string | null>})
          .shapeCandidate(candidate.candidate)
        if (local) await Reflect.apply(original, this, [{...candidate, candidate: local}])
      }
    })
  }

  paired() {
    return !!this.lanViewer && this.viewer?.address === this.lanViewer && this.returned > 0
  }

  status() {
    return {candidate: !!this.viewer, browser: !!this.browser, returned: this.returned, bytes: this.bytes,
      failed: !!this.failure}
  }

  verify(selectedPort: number) {
    if (this.failure) throw this.failure
    if (!this.viewer || selectedPort !== this.socket.address().port || !this.returned) {
      throw Error('ICE bypass or missing UDP path: ' + JSON.stringify({
        ...this.status(), selected: selectedPort !== undefined,
        match: this.viewer && selectedPort === this.socket.address().port,
      }))
    }
  }

  close() {
    for (const timer of this.timers) clearTimeout(timer)
    this.socket.close()
  }
}
