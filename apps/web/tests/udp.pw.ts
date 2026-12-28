import {createSocket} from 'node:dgram'
import {once} from 'node:events'
import {networkInterfaces} from 'node:os'
import type {Page} from '@playwright/test'
import {button, captureState, copyInvitation, expect, join, readings, test, type TestWindow} from './fixtures'
import type {WebCall} from '../src/call'

type Probe = Window & {
  roomtoneTest: {call: WebCall}
  relayCandidate: (candidate: string) => Promise<string | null>
  iceRestarts: number
}

// Keep encrypted packets on this machine. Only relay the two selected host
// endpoints, and reject every other candidate so the call cannot bypass the outage.
class LocalLink {
  private readonly sockets = [createSocket('udp4'), createSocket('udp4')]
  private readonly ports: number[] = []
  private readonly local = Object.values(networkInterfaces()).flatMap(items => items ?? [])
    .filter(item => item.family === 'IPv4' && !item.internal).map(item => item.address)
  private address?: string
  interrupted = false
  readonly blocked = [0, 0]
  forwarded = 0

  constructor() {
    this.sockets.forEach((socket, index) => {
      socket.on('message', (packet, sender) => {
        if (sender.address !== this.address || sender.port !== this.ports[1 - index]) return
        if (this.interrupted) {
          this.blocked[index]++
          return
        }
        this.sockets[1 - index].send(packet, this.ports[index], this.address)
        this.forwarded++
      })
    })
  }

  async connect(page: Page, index: number) {
    await page.exposeFunction('relayCandidate', async (candidate: string) => {
      const fields = candidate.split(' ')
      const address = fields[4]
      if (fields[2]?.toLowerCase() !== 'udp' || fields[7] !== 'host' || !this.local.includes(address)) return null
      if (this.address && address !== this.address) return null
      this.address = address
      const socket = this.sockets[index]
      const port = Number(fields[5])
      if (!this.ports[index]) {
        this.ports[index] = port
        socket.bind(0, address)
        await once(socket, 'listening')
      } else if (this.ports[index] !== port) {
        // A restart may allocate a new local port. Keep the relay endpoint stable.
        this.ports[index] = port
      }
      fields[5] = String(socket.address().port)
      return fields.join(' ')
    })
    await page.addInitScript(() => {
      const state = window as unknown as Probe
      state.iceRestarts = 0
      const restart = RTCPeerConnection.prototype.restartIce
      RTCPeerConnection.prototype.restartIce = function () {
        state.iceRestarts++
        restart.call(this)
      }
      const original = RTCPeerConnection.prototype.addIceCandidate
      RTCPeerConnection.prototype.addIceCandidate = async function (candidate) {
        if (!candidate?.candidate) return
        const local = await (window as unknown as Probe).relayCandidate(candidate.candidate)
        if (local) await Reflect.apply(original, this, [{...candidate, candidate: local}])
      }
    })
  }

  async verify(page: Page, index: number) {
    await expect.poll(() => page.evaluate(async () => {
      const {call} = (window as unknown as Probe).roomtoneTest
      const pc = call.mesh?.peers.values().next().value?.connection
      if (!pc || pc.connectionState !== 'connected') return
      const stats = await pc.getStats()
      const transport = [...stats.values()].find(item => item.type === 'transport' && item.selectedCandidatePairId)
      const pair = transport && stats.get(transport.selectedCandidatePairId)
      return pair && stats.get(pair.remoteCandidateId)?.port
    }), {timeout: 15000}).toBe(this.sockets[index].address().port)
  }

  close() {
    for (const socket of this.sockets) socket.close()
  }
}

async function frames(page: Page) {
  return page.evaluate(async () => {
    const {call} = (window as unknown as Probe).roomtoneTest
    const pc = call.mesh?.peers.values().next().value?.connection
    if (!pc) return 0
    const reports = [...(await pc.getStats()).values()]
    const video = reports.filter(item => item.type === 'inbound-rtp' && item.kind === 'video')
    return video.length === 2 ? Math.min(...video.map(item => item.framesDecoded ?? 0)) : 0
  })
}

for (const restart of [false, true]) {
  test(restart ? 'media and the local mix recover after an ICE restart' :
    'direct media recovers after a 10-second UDP outage without resetting the local mix', async ({client}) => {
    const link = new LocalLink()
    try {
      const host = await client()
      const viewer = await client()
      await link.connect(host, 0)
      await link.connect(viewer, 1)
      await join(host, 'Host')
      await join(viewer, 'Viewer', await copyInvitation(host))
      await button(host, 'Call settings').click()
      if (!restart) await host.getByLabel('Adjust quality to connection').uncheck()
      await button(host, 'Call settings').click()
      await button(host, 'Share film').click()
      await button(host, 'Camera on').click()
      await button(host, 'Microphone on').click()
      await viewer.evaluate(() => { (window as unknown as TestWindow).synthetic.returnVoice = true })
      await button(viewer, 'Microphone on').click()
      await expect.poll(() => frames(viewer), {timeout: 15000}).toBeGreaterThan(10)
      await link.verify(host, 0)
      await link.verify(viewer, 1)
      await viewer.locator('figure[data-kind=share]').hover()
      await button(viewer, 'Stream audio for Host').click()
      await viewer.getByLabel('Stream sound volume').fill('30')
      await viewer.keyboard.press('Escape')
      const audio = async () => {
        const incoming = await readings(viewer)
        return incoming.some(item => item.kind === 'system' && item.volume === 0.3 && item.film > 0.02) &&
          incoming.some(item => item.kind === 'mic' && item.voice > 0.06) &&
          (await readings(host)).some(item => item.returned > 0.06)
      }
      await expect.poll(audio, {timeout: 15000}).toBe(true)
      const restarts = async () => Promise.all([host, viewer].map(page =>
        page.evaluate(() => (window as unknown as Probe).iceRestarts)))
      const packets = link.forwarded
      expect(packets).toBeGreaterThan(0)
      link.interrupted = true
      if (restart) {
        await expect.poll(async () => (await restarts()).some(count => count > 0),
          {timeout: 30000, message: 'Keep packets blocked until the browser initiates ICE recovery'}).toBe(true)
      } else {
        await new Promise(resolve => setTimeout(resolve, 10000))
      }
      const before = await frames(viewer)
      expect(link.blocked.every(count => count > 0)).toBe(true)
      expect(link.forwarded).toBe(packets)
      const restored = performance.now()
      link.interrupted = false
      await expect.poll(async () => await frames(viewer) > before + 2 && await audio(),
        {timeout: 15000, message: 'Both video feeds, both voices and the film must recover'}).toBe(true)
      const elapsed = Math.round(performance.now() - restored)
      console.log('UDP recovery (ms)', elapsed, 'blocked packet counts', link.blocked, 'ICE restarts', await restarts())
      expect((await captureState(host)).requests.sort()).toEqual(['camera', 'film', 'mic'])
      expect((await captureState(viewer)).requests).toEqual(['mic'])
      expect((await readings(viewer)).length).toBe(2)
      expect((await readings(host)).length).toBe(1)
      expect(elapsed).toBeLessThanOrEqual(15000)
      await link.verify(host, 0)
      await link.verify(viewer, 1)
      await button(host, 'Call settings').click()
      await button(host, 'End room').click()
      await button(host, 'Confirm end room').click()
      for (const page of [host, viewer]) {
        await expect(button(page, 'Create a room')).toBeVisible({timeout: 15000})
        expect((await captureState(page)).live).toEqual([])
      }
    } finally {
      link.close()
    }
  })
}
