import {test, expect, _electron as electron, type ElectronApplication, type Page} from '@playwright/test'
import {mkdtemp, rm} from 'node:fs/promises'
import {networkInterfaces, tmpdir} from 'node:os'
import {join} from 'node:path'
import {createSocket} from 'node:dgram'
import {once} from 'node:events'
import {defaultVideoSettings, planVideo, type VideoPlan} from '../apps/desktop/src/quality'
import {measureCall} from './performance'

type TestWindow = Window & {
  fullResolutionMovie: boolean
  movieMotion: boolean
  testInvite: string
  testBandwidth: (name: string, bitsPerSecond: number | null) => Promise<void>
  testBandwidthState: (name: string) => VideoPlan
  probe: () => {label: string; playing: boolean; tones: number[]; rms: number}[]
  measureMovie: () => {flashes: number[]; pulses: number[]; stop: () => void}
  peers: RTCPeerConnection[]
  trackStreams: Map<string, string>
  signals: WebSocket[]
  remoteId?: string
  receivers: Record<string, RTCRtpReceiver>
  relayCandidate?: (candidate: string) => Promise<string | null>
}

const full: VideoPlan = {camera: 720, share: 1080, fps: 30}
const camera = 'figure[data-kind=person][aria-label=Alex] video'
const share = 'figure[data-kind=share] video'

async function withClients(run: (launch: (name: string, invite?: string) => Promise<Page>) => Promise<void>,
                           relay?: UdpRelay, sustained = false) {
  const clients: ElectronApplication[] = []
  const profiles: string[] = []
  async function launch(name: string, invite?: string) {
    const profile = await mkdtemp(join(tmpdir(), 'roomtone-bandwidth-'))
    profiles.push(profile)
    // Measure decoded frames on a real window without activating the app.
    const env: Record<string, string> = {...process.env, ROOMTONE_TEST: '1',
      ROOMTONE_TEST_WINDOWS: process.env.ROOMTONE_TEST_WINDOWS ?? 'inactive',
      ROOMTONE_SERVER: 'http://127.0.0.1:9787'}
    if ('NO_COLOR' in env) delete env.FORCE_COLOR
    const client = await electron.launch({
      args: ['.', '--user-data-dir=' + profile, '--mute-audio', '--use-fake-device-for-media-stream',
        ...(relay ? ['--disable-features=WebRtcHideLocalIpsWithMdns'] : []),
        // All clients are active test endpoints, even when another Electron
        // window obscures the sender on a single-monitor runner.
        '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding',
        '--disable-background-timer-throttling',
        ...(invite ? [invite] : [])],
      env,
    })
    clients.push(client)
    const page = await client.firstWindow({timeout: 10000})
    expect(await client.evaluate(({BrowserWindow}) =>
      BrowserWindow.getAllWindows()[0].webContents.isAudioMuted())).toBe(true)
    if (relay) await page.exposeFunction('relayCandidate', (candidate: string) =>
      relay.candidate(name === 'Alex' ? 1 : 0, candidate))
    await page.evaluate(sustained => {
      const state = window as unknown as TestWindow
      state.fullResolutionMovie = true
      state.movieMotion = sustained || !!state.relayCandidate
      if (sustained) Object.assign(window, {movieOnly: true})
      state.peers = []
      state.trackStreams = new Map()
      state.signals = []
      const Socket = window.WebSocket
      window.WebSocket = class extends Socket {
        constructor(url: string | URL, protocols?: string | string[]) {
          super(url, protocols)
          state.signals.push(this)
          this.addEventListener('message', event => {
            const message = JSON.parse(event.data)
            if (message.type === 'signal') state.remoteId = message.from
          })
        }
      }
      state.receivers = {}
      const Original = window.RTCPeerConnection
      window.RTCPeerConnection = class extends Original {
        constructor(config?: RTCConfiguration) {
          super(config)
          state.peers.push(this)
          this.addEventListener('track', event => {
            if (event.streams.length) state.trackStreams.set(event.track.id, event.streams[0].id)
          })
        }
        async addIceCandidate(candidate?: RTCIceCandidateInit | null) {
          if (!state.relayCandidate || !candidate?.candidate) return super.addIceCandidate(candidate)
          const address = await state.relayCandidate(candidate.candidate)
          if (address) await super.addIceCandidate({...candidate, candidate: address})
        }
      }
    }, sustained)
    await page.getByLabel('Your name').fill(name)
    await page.getByRole('button', {name: invite ? 'Join room' : 'Create a room', exact: true}).click()
    await page.waitForFunction(() => typeof (window as unknown as TestWindow).testBandwidth === 'function')
    return page
  }
  try {
    await run(launch)
  } finally {
    await Promise.allSettled(clients.map(client => client.close()))
    await Promise.all(profiles.map(profile => rm(profile, {recursive: true, force: true})))
  }
}

async function publish(sender: Page) {
  await sender.getByRole('button', {name: 'Turn camera on', exact: true}).click()
  await sender.getByRole('button', {name: 'Test movie', exact: true}).click()
}

async function twoCameraCall(run: (sender: Page, viewer: Page) => Promise<void>, relay?: UdpRelay) {
  await withClients(async launch => {
    const sender = await launch('Alex')
    const viewer = await launch('Bea', await sender.evaluate(() => window.testInvite))
    for (const page of [sender, viewer]) {
      await expect(page.getByText('connected · 2 people')).toBeVisible()
      await page.getByRole('button', {name: 'Turn microphone on', exact: true}).click()
      await expect(page.getByRole('button', {name: 'Mute microphones', exact: true})).toBeVisible()
    }
    await viewer.getByRole('button', {name: 'Turn camera on', exact: true}).click()
    await publish(sender)
    await expect(viewer.locator(share)).toBeVisible({timeout: 15000})
    await expect(viewer.locator(camera)).toBeVisible({timeout: 15000})
    await run(sender, viewer)
  }, relay, true)
}

test('signaling reconnect keeps healthy media, but rebuilds after a missed negotiation', async () => {
  await twoCameraCall(async (sender, viewer) => {
    const peers = (page: Page) => page.evaluate(() => (window as unknown as TestWindow).peers.map(pc => pc.connectionState))
    for (const page of [sender, viewer]) await expect.poll(() => peers(page)).toEqual(['connected'])
    const video = viewer.locator(share)
    const before = await video.elementHandle()
    // A tile can mount before its first decoded frame. Establish live
    // media before checking that reconnect preserves the same receiver.
    await expect.poll(async () => (await received(viewer, share)).frames, {timeout: 15000}).toBeGreaterThan(5)
    const initial = await received(viewer, share)
    await viewer.evaluate(() => window.reconnect())
    await expect(viewer.getByText('connected · 2 people')).toBeVisible()
    await expect.poll(async () => (await received(viewer, share)).frames, {timeout: 15000}).toBeGreaterThan(initial.frames + 5)
    expect(await before!.evaluate(node => node.isConnected)).toBe(true)
    for (const page of [sender, viewer]) expect(await peers(page)).toEqual(['connected'])
    await expect(viewer.locator(camera)).toBeVisible()

    // Dropping a publication while the socket is down must not leave the
    // previous metadata on screen or strand its sender on the other side.
    const reconnecting = sender.evaluate(() => window.reconnect())
    await expect(sender.getByText('reconnecting · 2 people')).toBeVisible()
    await sender.getByRole('button', {name: 'Turn camera off', exact: true}).click()
    await reconnecting
    await expect(viewer.locator(camera)).toHaveCount(0)
    await expect.poll(() => peers(sender)).toEqual(['closed', 'connected'])
    await expect.poll(() => peers(viewer)).toEqual(['closed', 'connected'])
    await expect.poll(async () => (await received(viewer, share)).frames, {timeout: 15000}).toBeGreaterThan(5)
    await expect(viewer.locator(share)).toHaveCount(1)
  })
})

test('a one-sided departure recovers the call without leaving the room', async () => {
  await twoCameraCall(async (sender, viewer) => {
    // Deliver the coordinator's departure to just one side, then let its
    // grace period expire. The other side still has a live room socket.
    await viewer.evaluate(() => {
      const state = window as unknown as TestWindow
      state.signals.at(-1)!.dispatchEvent(new MessageEvent('message', {
        data: JSON.stringify({type: 'left', identity: state.remoteId}),
      }))
    })
    await expect(viewer.getByText('connected · 1 people')).toBeVisible({timeout: 20000})
    await expect(viewer.getByText('connected · 2 people')).toBeVisible({timeout: 60000})
    await expect.poll(async () => (await received(viewer, share)).frames, {timeout: 15000}).toBeGreaterThan(5)
      .catch(async error => {
        for (const page of [sender, viewer]) {
          console.log('After one-sided departure', await page.evaluate(async () => {
            const state = window as unknown as TestWindow
            const pc = state.peers.at(-1)!
            const stats = [...(await pc.getStats()).values()]
            return {state: pc.connectionState, signaling: pc.signalingState,
              slots: pc.getTransceivers().map(slot => [slot.mid, slot.currentDirection, slot.sender.track?.kind, slot.receiver.track.muted]),
              media: stats.filter(r => ['inbound-rtp', 'outbound-rtp', 'media-source'].includes(r.type))
                .map(r => [r.type, r.mid, r.kind, r.frames, r.framesEncoded, r.framesDecoded, r.packetsSent, r.packetsReceived]),
              videos: [...document.querySelectorAll('video')].map(v => [v.closest('figure')?.dataset.kind, v.videoWidth, v.paused])}
          }))
        }
        throw error
      })
    await expect(viewer.locator(camera)).toBeVisible()
    await expect(viewer.locator(share)).toHaveCount(1)
  })
})

test('viewer camera probes an audio-only estimate without disappearing', async () => {
  await twoCameraCall(async (sender, viewer) => {
    const tile = sender.locator('figure[aria-label=Bea] video')
    await expect(tile).toBeVisible()
    await tile.evaluate(video => {
      const state = window as unknown as {cameraRemoved: boolean}
      state.cameraRemoved = false
      new MutationObserver(() => {
        if (!video.isConnected) state.cameraRemoved = true
      }).observe(document.body, {subtree: true, childList: true})
    })
    // Keep real media flowing over loopback. Only replace the bandwidth
    // feedback from the viewer, whose microphone and camera share one link.
    await viewer.evaluate(() => {
      const state = window as unknown as TestWindow & {estimate: number}
      const pc = state.peers[0]
      const original = pc.getStats.bind(pc)
      state.estimate = 120000
      pc.getStats = async () => {
        // Chromium can materialize fresh report objects on each lookup.
        const stats = new Map(await original())
        for (const [id, report] of stats) {
          if (report.type === 'candidate-pair') stats.set(id, {...report, availableOutgoingBitrate: state.estimate})
          if (report.type === 'outbound-rtp') stats.set(id, {...report, qualityLimitationReason: 'none'})
        }
        return stats as RTCStatsReport
      }
    })
    const plan = () => viewer.evaluate(() => (window as unknown as TestWindow).testBandwidthState('Alex'))
    await expect.poll(plan, {timeout: 20000}).toEqual({camera: 180, share: 0, fps: 5})
    const before = (await received(sender, 'figure[aria-label=Bea] video')).frames
    await expect.poll(async () => (await received(sender, 'figure[aria-label=Bea] video')).frames,
      {timeout: 15000}).toBeGreaterThan(before + 10)
    await viewer.evaluate(() => Object.assign(window, {estimate: 5000000}))
    await expect(tile).toBeVisible()
    await expect.poll(async () => (await received(sender, 'figure[aria-label=Bea] video')).frames,
      {timeout: 15000}).toBeGreaterThan(5)
    await expect.poll(plan, {timeout: 30000}).toEqual({camera: 720, share: 0, fps: 30})
    expect(await sender.evaluate(() => (window as unknown as {cameraRemoved: boolean}).cameraRemoved)).toBe(false)
    await expect(viewer.locator(share)).toBeVisible()
  })
})

test('sustained 1080p30 presentation with two cameras', async ({}, info) => {
  const seconds = Number(process.env.ROOMTONE_PERFORMANCE_SECONDS ?? 0)
  test.skip(!seconds, 'Set ROOMTONE_PERFORMANCE_SECONDS to enable the sustained run')
  expect(Number.isInteger(seconds) && seconds >= 10 && seconds <= 7200).toBe(true)
  test.setTimeout((seconds + 300) * 1000)
  await twoCameraCall(async (sender, viewer) => { await measureCall(sender, viewer, seconds, info) })
})

test('two-camera call under a shaped UDP uplink', async ({}, info) => {
  test.skip(process.env.ROOMTONE_TEST_UDP !== '1', 'Requires local IPv4 host candidates')
  test.setTimeout(300000)
  const relay = new UdpRelay()
  try {
    await twoCameraCall(async (sender, viewer) => {
      await checkRelayPath(relay, [sender, viewer])
      // Exercise the link independently of the bandwidth estimate used by the planner.
      for (const rate of [5_320_000, 4_800_000, 1_500_000, Infinity]) {
        relay.rate = rate
        const dropped = relay.dropped
        console.log('UDP limit', rate)
        const samples = await measureCall(sender, viewer, 30, info, String(rate))
        expect(samples.senderAudio).toBeGreaterThan(0)
        expect(samples.viewerAudio).toBeGreaterThan(0)
        console.log('Relay packet drops', relay.dropped - dropped)
      }
    }, relay)
  } finally {
    relay.close()
  }
})

test('presenter camera remains visible at reduced quality and returns after recovery', async () => {
  await twoCameraCall(async (sender, viewer) => {
    const setBudget = (rate: number) => sender.evaluate(async rate => {
      const state = window as unknown as TestWindow
      await state.testBandwidth('Bea', rate)
      return state.testBandwidthState('Bea')
    }, rate)
    const video = viewer.locator(share)
    const otherCamera = sender.locator('figure[aria-label=Bea] video')
    await expect(otherCamera).toBeVisible()
    for (const [rate, plan] of [
      [8_000_000, full],
      [5_320_000, {share: 1080, camera: 480, fps: 24}],
      [4_800_000, {share: 1080, camera: 480, fps: 24}],
      [3_000_000, {share: 720, camera: 480, fps: 24}],
      [1_500_000, {share: 480, camera: 480, fps: 15}],
      [850_000, {share: 480, camera: 0, fps: 15}],
      [8_000_000, full],
    ] as const) {
      expect(await setBudget(rate)).toEqual(plan)
      await expect(viewer.locator(camera)).toHaveCount(plan.camera ? 1 : 0)
      await expect(otherCamera).toBeVisible()
      if (plan.camera) {
        await expect.poll(async () => Math.abs((await received(viewer, camera)).height - plan.camera),
          {timeout: 15000}).toBeLessThanOrEqual(8)
      }
      await expect.poll(async () => (await received(viewer, share)).height, {timeout: 15000}).toBe(plan.share)
      const start = await received(viewer, share)
      await expect.poll(async () => (await received(viewer, share)).frames - start.frames).toBeGreaterThan(10)
      await expect(video).toBeVisible()
      console.log('Estimated bps', rate, 'sender plan', plan, 'decoded share', await received(viewer, share))
    }
    await expect.poll(async () => (await received(viewer, camera)).frames).toBeGreaterThan(10)
  })
})

async function received(page: Page, selector: string) {
  return page.evaluate(async selector => {
    const state = window as unknown as TestWindow
    const video = document.querySelector<HTMLVideoElement>(selector)
    const track = (video?.srcObject as MediaStream | null)?.getVideoTracks()[0]
    // Keep the receiver when a paused camera disappears from the stage.
    const receiver = track ? state.peers.flatMap(peer => peer.getReceivers()).find(item => item.track === track)
      : state.receivers[selector]
    if (!receiver) return {height: 0, frames: 0}
    state.receivers[selector] = receiver
    const report = await receiver.getStats()
    const stream: RTCInboundRtpStreamStats | undefined = [...report.values()].find(item => item.type === 'inbound-rtp')
    return {height: stream?.frameHeight ?? 0, frames: stream?.framesDecoded ?? 0}
  }, selector)
}

async function checkAudio(page: Page) {
  await expect.poll(() => page.evaluate(() => {
    const readings = (window as unknown as TestWindow).probe()
    return ['Mic A', 'Mic B', 'Movie audio'].every((label, index) => {
      const row = readings.find(item => item.label === label)
      return row?.playing && row.tones[index] > 0.06
    })
  }), {timeout: 12000}).toBe(true)
}

async function checkMedia(page: Page, plan: VideoPlan, current?: () => Promise<VideoPlan>, sender?: Page) {
  await checkAudio(page)
  const videos = [[camera, plan.camera], [share, plan.share]] as const
  for (const [selector, height] of videos) {
    if (height) {
      await expect.poll(async () => Math.abs((await received(page, selector)).height - height),
        {timeout: 15000, message: selector + ' decoded height'}).toBeLessThanOrEqual(8)
    }
  }
  if (!plan.camera) await expect(page.locator(camera)).toHaveCount(0)
  // Wait for buffered frames sent before the pause to finish decoding.
  for (const [selector, height] of videos) {
    if (!height) {
      await expect(page.locator(selector)).toHaveCount(0)
      await expect.poll(async () => {
        const start = await received(page, selector)
        await new Promise(resolve => setTimeout(resolve, 350))
        return (await received(page, selector)).frames - start.frames
      }).toBe(0)
    }
  }
  // Measure steady-state timing after the decoder has received a keyframe.
  if (plan.share) await expect.poll(async () => (await received(page, share)).frames,
    {timeout: 20000}).toBeGreaterThan(60)
  const start = await Promise.all(videos.map(([selector]) => received(page, selector)))
  // Keep the five-second UDP check. For the automatic quality test
  // take ten full pulses at each tier, including under heavy CPU load.
  const duration = plan.share ? (sender ? 10200 : 5200) : 1500
  const timing = await page.evaluate(async ({active, duration}) => {
    const sample = active ? (window as unknown as TestWindow).measureMovie() : undefined
    await new Promise(resolve => setTimeout(resolve, duration))
    sample?.stop()
    return sample && {pulses: sample.pulses, flashes: sample.flashes}
  }, {active: !!plan.share, duration})
  const end = await Promise.all(videos.map(([selector]) => received(page, selector)))
  await checkAudio(page)
  // Under real shaping the sender can advance to a different tier during
  // the timing window. Never compare the new decoder height to a stale plan.
  const actual = await current?.()
  const changed = actual && (actual.share !== plan.share || actual.camera !== plan.camera || actual.fps !== plan.fps)
  if (changed) {
    console.log('Sender changed quality during measurement', plan, actual)
    expect(actual.share).toBeGreaterThan(0)
    expect(end[1].frames).toBeGreaterThan(start[1].frames)
    if (!sender) return
  }
  for (const [index, [selector, height]] of videos.entries()) {
    const decoded = end[index].frames - start[index].frames
    if (height) {
      if (!changed) expect(Math.abs(end[index].height - height), selector).toBeLessThanOrEqual(8)
      expect(decoded, selector).toBeGreaterThan(10)
    } else {
      expect(decoded, selector + ' paused').toBe(0)
    }
  }
  if (!timing) return
  const signed = timing.pulses.map(pulse => timing.flashes.map(flash => flash - pulse)
    .sort((a, b) => Math.abs(a) - Math.abs(b))[0]).filter(offset => Math.abs(offset) < 500)
  if (sender) {
    const sent = await sender.evaluate(() => window.movieTimestamps)
    const latency = (points: number[]) => points.map(point => Math.round(point -
      sent.reduce((best, stamp) => Math.abs(stamp - point) < Math.abs(best - point) ? stamp : best, Infinity)))
    console.log('Film markers (ms)', {video: latency(timing.flashes), audio: latency(timing.pulses)})
  }
  console.log('Video minus audio (ms)', signed.map(Math.round), await page.evaluate(async () => {
    const state = window as unknown as TestWindow
    const tile = document.querySelector<HTMLVideoElement>('figure[data-kind=share] video')
    const track = (tile?.srcObject as MediaStream | null)?.getVideoTracks()[0]
    const peer = state.peers.find(pc => pc.getReceivers().some(receiver => receiver.track === track))
    const group = track && state.trackStreams.get(track.id)
    if (!peer || !group) return {missing: 'presentation receiver'}
    const reports = [...(await peer.getStats()).values()]
    const paired = reports.filter(row => row.type === 'inbound-rtp' && group && state.trackStreams.get(row.trackIdentifier) === group)
    const video = paired.find(row => row.kind === 'video')
    const audio = paired.find(row => row.kind === 'audio')
    const receiver = peer.getTransceivers().find(item => item.mid === video?.mid)?.receiver
    return {height: video?.frameHeight, target: receiver?.jitterBufferTarget,
      rtp: Math.round(video?.estimatedPlayoutTimestamp - audio?.estimatedPlayoutTimestamp),
      fps: video?.framesPerSecond, audioMs: Math.round(1000 * audio?.jitterBufferDelay / audio?.jitterBufferEmittedCount),
      buffer: Math.round(1000 * video?.jitterBufferDelay / video?.jitterBufferEmittedCount)}
  }))
  const offsets = signed.map(Math.abs)
  expect(offsets.length).toBeGreaterThanOrEqual(sender ? 4 : 2)
  return offsets
}

test('silent P2P adapts each viewer independently, preserves movie audio and recovers video', async () => {
  test.setTimeout(240000)
  await withClients(async launch => {
    const sender = await launch('Alex')
    const invite = await sender.evaluate(() => (window as unknown as TestWindow).testInvite)
    const limited = await launch('Bea', invite)
    const healthy = await launch('Chris', invite)
    await expect(sender.getByText('connected · 3 people')).toBeVisible()
    await publish(sender)
    const offsets: number[] = []
    const steps: [number | null, VideoPlan][] = [
      [12_000_000, full],
      [6_000_000, {camera: 480, share: 1080, fps: 30}],
      [3_000_000, {camera: 480, share: 720, fps: 24}],
      [200_000, {camera: 0, share: 0, fps: 0}],
      [12_000_000, full],
      [null, full],
    ]
    for (const [bitsPerSecond, plan] of steps) {
      await test.step('Bea: ' + (bitsPerSecond ?? 'automatic') + ' bps', async () => {
        await sender.evaluate(async rate => {
          const state = window as unknown as TestWindow
          await state.testBandwidth('Chris', 12_000_000)
          await state.testBandwidth('Bea', rate)
        }, bitsPerSecond)
        const current = (name: string) => sender.evaluate(name => (window as unknown as TestWindow).testBandwidthState(name), name)
        await expect.poll(() => current('Bea')).toEqual(plan)
        await expect.poll(() => current('Chris')).toEqual(full)
        const automatic = bitsPerSecond === null ? () => current('Bea') : undefined
        const results = await Promise.all([
          checkMedia(limited, plan, automatic, sender), checkMedia(healthy, full, undefined, sender),
        ])
        if (automatic) {
          // A real estimate can change the tier while the timing sample
          // runs. Verify the final decoded dimensions against that tier.
          for (const [selector, feed] of [[camera, 'camera'], [share, 'share']] as const) {
            await expect.poll(async () => {
              const expected = (await automatic())[feed]
              const actual = await received(limited, selector)
              return expected > 0 && Math.abs(actual.height - expected) <= 8
            }, {timeout: 15000, message: selector + ' automatic recovery'}).toBe(true)
          }
        }
        offsets.push(...results.flatMap(values => values ?? []))
      })
    }
    offsets.sort((a, b) => a - b)
    const p95 = offsets[Math.ceil(offsets.length * 0.95) - 1]
    console.log('Absolute P2P movie offset p95 (ms)', p95, 'samples', offsets.length)
    expect.soft(p95).toBeLessThanOrEqual(100)
    await sender.getByRole('button', {name: 'Call settings', exact: true}).click()
    await sender.getByLabel('Camera resolution').selectOption('480')
    await sender.getByLabel('Screen share resolution').selectOption('720')
    await sender.getByLabel('Frame rate').selectOption('15')
    await sender.getByLabel('Adjust quality to connection').uncheck()
    await expect.poll(() => sender.evaluate(() => (window as unknown as TestWindow).testBandwidthState('Chris')))
      .toEqual({camera: 480, share: 720, fps: 15})
    await expect.poll(() => sender.evaluate(() => {
      const pc = (window as unknown as TestWindow).peers[0]
      return pc.getSenders().filter(item => item.track?.kind === 'video')
        .map(item => item.getParameters().encodings[0].maxFramerate)
    })).toEqual([15, 15])
  })
})

// Each browser sees the other endpoint's relay socket as its remote ICE candidate.
// Send from the opposite socket so the packet source matches the advertised candidate.
class UdpRelay {
  private readonly sockets = [createSocket('udp4'), createSocket('udp4')]
  private readonly endpoints: number[] = []
  private readonly local = Object.values(networkInterfaces()).flatMap(entries => entries ?? [])
    .filter(entry => entry.family === 'IPv4' && !entry.internal).map(entry => entry.address)
  private address?: string
  private nextPacket = 0
  private readonly timers = new Set<NodeJS.Timeout>()
  rate = Infinity
  forwarded = 0
  dropped = 0
  interrupted = false
  readonly blocked = [0, 0]

  constructor() {
    this.sockets.forEach((socket, index) => {
      socket.on('message', (packet, sender) => {
        const other = 1 - index
        if (sender.address !== this.address || sender.port !== this.endpoints[other]) return
        if (this.interrupted) {
          this.blocked[index]++
          return
        }
        const transmit = () => {
          this.sockets[other].send(packet, this.endpoints[index], this.address)
          if (index === 1) this.forwarded += packet.length
        }
        if (index === 0 || !Number.isFinite(this.rate)) return transmit()
        const now = performance.now()
        const due = Math.max(now, this.nextPacket) + packet.length * 8000 / this.rate
        if (due - now > 150) {
          this.dropped++
          return
        }
        this.nextPacket = due
        const timer = setTimeout(() => {
          this.timers.delete(timer)
          transmit()
        }, due - now)
        this.timers.add(timer)
      })
    })
  }

  async candidate(index: number, candidate: string) {
    const fields = candidate.split(' ')
    const address = fields[4]
    if (fields[2]?.toLowerCase() !== 'udp' || fields[7] !== 'host' || !this.local.includes(address)) return null
    if (this.address && address !== this.address) return null
    this.address = address
    if (this.endpoints[index]) return null
    this.endpoints[index] = Number(fields[5])
    const socket = this.sockets[index]
    socket.bind(0, address)
    await once(socket, 'listening')
    fields[5] = String(socket.address().port)
    return fields.join(' ')
  }

  port(index: number) {
    return this.sockets[index].address().port
  }

  close() {
    for (const timer of this.timers) clearTimeout(timer)
    for (const socket of this.sockets) socket.close()
  }
}

async function checkRelayPath(relay: UdpRelay, pages: Page[]) {
  for (const [index, page] of pages.entries()) {
    await expect.poll(async () => page.evaluate(async () => {
      const peer = (window as unknown as TestWindow).peers.find(item => item.connectionState === 'connected')
      if (!peer) return
      const stats = await peer.getStats()
      const transport = [...stats.values()].find(item => item.type === 'transport' && item.selectedCandidatePairId)
      const pair = stats.get(transport.selectedCandidatePairId)
      return stats.get(pair.remoteCandidateId).port
    })).toBe(relay.port(1 - index))
  }
  expect(relay.forwarded).toBeGreaterThan(0)
}

test('silent P2P reacts to a real UDP bottleneck and recovers', async () => {
  test.skip(process.env.ROOMTONE_TEST_UDP !== '1', 'Requires local IPv4 host candidates')
  const relay = new UdpRelay()
  try {
    await withClients(async launch => {
      const sender = await launch('Alex')
      const invite = await sender.evaluate(() => (window as unknown as TestWindow).testInvite)
      const viewer = await launch('Bea', invite)
      await expect(sender.getByText('connected · 2 people')).toBeVisible()
      await publish(sender)
      const state = () => sender.evaluate(() => (window as unknown as TestWindow).testBandwidthState('Bea'))
      await expect.poll(state, {timeout: 20000}).toEqual(full)
      await checkRelayPath(relay, [sender, viewer])
      const stableMedia = async () => {
        for (let attempt = 0; attempt < 4; attempt++) {
          const plan = await state()
          expect(plan.share).toBeGreaterThan(0)
          if (await checkMedia(viewer, plan, state)) return plan
        }
        throw Error('No stable five-second video tier')
      }
      const baseline = await stableMedia()
      expect(baseline.share).toBe(full.share)
      expect(baseline.camera).toBeGreaterThan(0)
      relay.rate = 1_500_000
      const before = relay.forwarded
      const sample = async () => {
        const plan = await state()
        const stats = await sender.evaluate(async () => {
          const pc = (window as unknown as TestWindow).peers[0]
          const reports = [...(await pc.getStats()).values()]
          const pair = reports.find(item => item.type === 'candidate-pair' && item.nominated)
          return {available: pair?.availableOutgoingBitrate, reason: reports.filter(item =>
            item.type === 'outbound-rtp' && item.kind === 'video').map(item => item.qualityLimitationReason)}
        })
        console.log('UDP outgoing', plan, stats, relay.forwarded - before, relay.dropped)
        return {plan, ...stats}
      }
      await expect.poll(async () => {
        const {plan} = await sample()
        return plan.camera < full.camera && plan.share > 0 && plan.share < full.share
      }, {timeout: 35000, intervals: [2000]}).toBe(true)
      const reduced = await stableMedia()
      expect(reduced.share).toBeLessThan(full.share)
      console.log('UDP bottleneck', {reduced, dropped: relay.dropped})
      relay.rate = Infinity
      // Removing the packet cap does not guarantee a high WebRTC estimate.
      // Watch the real path for enough samples to upgrade and verify media at
      // the supported tier. A low estimate must not force a full-rate probe.
      let recovered = reduced
      let eligible = 0
      for (let i = 0; i < 20; i++) {
        await new Promise(resolve => setTimeout(resolve, 2000))
        const {plan, available, reason} = await sample()
        const supported = planVideo(defaultVideoSettings, true, true, 3, (available ?? 0) / 1.15)
        const spare = supported.share > plan.share || (supported.share === plan.share && supported.camera > plan.camera) ||
          (supported.share === plan.share && supported.camera === plan.camera && supported.fps > plan.fps)
        const changed = plan.share !== recovered.share || plan.camera !== recovered.camera || plan.fps !== recovered.fps
        eligible = !changed && spare && !reason.includes('bandwidth') ? eligible + 1 : 0
        // A paused camera uses six samples before it resumes. Active feeds
        // use three. The test polls independently of the sender's timer.
        const required = plan.camera ? 3 : 6
        expect(eligible, 'The sender should advance after sustained headroom').toBeLessThan(required + 2)
        recovered = plan
        if (plan.share === full.share && plan.camera === full.camera && plan.fps === full.fps) break
      }
      expect(recovered.share).toBeGreaterThan(0)
      await stableMedia()
    }, relay)
  } finally {
    relay.close()
  }
})

test('silent P2P restores media and local mix after a 10-second UDP outage', async () => {
  test.skip(process.env.ROOMTONE_TEST_UDP !== '1', 'Requires local IPv4 host candidates')
  const relay = new UdpRelay()
  try {
    await withClients(async launch => {
      const sender = await launch('Alex')
      const invite = await sender.evaluate(() => (window as unknown as TestWindow).testInvite)
      const viewer = await launch('Bea', invite)
      await expect(sender.getByText('connected · 2 people')).toBeVisible()
      // Isolate transport recovery from the separate adaptive quality test.
      await sender.getByRole('button', {name: 'Call settings'}).click()
      await sender.getByLabel('Adjust quality to connection').uncheck()
      await sender.getByRole('button', {name: 'Call settings'}).click()
      await publish(sender)
      await viewer.getByRole('button', {name: 'Test return'}).click()
      await checkRelayPath(relay, [sender, viewer])
      await checkAudio(viewer)
      const participantAudio = viewer.getByRole('button', {name: 'Audio for Alex', exact: true})
      const streamAudio = viewer.getByRole('button', {name: 'Stream audio for Alex', exact: true})
      await viewer.locator('figure[aria-label=Alex]').hover()
      await participantAudio.click()
      const mic = viewer.locator('[data-source="Mic B"]')
      const volume = viewer.getByLabel('Movie audio volume')
      await mic.getByRole('button', {name: 'Mute', exact: true}).click()
      await viewer.keyboard.press('Escape')
      await viewer.locator('figure[data-kind=share]').hover()
      await streamAudio.click()
      await volume.fill('30')
      await viewer.keyboard.press('Escape')

      const audioIsLive = async () => {
        const [incoming, returned] = await Promise.all([viewer, sender].map(page =>
          page.evaluate(() => (window as unknown as TestWindow).probe())))
        const micA = incoming.find(row => row.label === 'Mic A')
        const micB = incoming.find(row => row.label === 'Mic B')
        const movie = incoming.find(row => row.label === 'Movie audio')
        return incoming.length === 3 && returned.length === 1 && returned[0].label === 'Call return' &&
          returned[0].tones[3] > 0.06 && !!micA && micA.tones[0] > 0.06 &&
          !!micB && micB.rms < 0.0001 && !!movie && movie.tones[2] > 0.01
      }
      await expect.poll(audioIsLive, {timeout: 12000}).toBe(true)
      const videoFrames = async () => Promise.all([camera, share].map(async selector =>
        (await received(viewer, selector)).frames))
      await expect.poll(async () => Math.min(...await videoFrames()), {timeout: 15000}).toBeGreaterThan(10)
      const forwarded = relay.forwarded
      relay.interrupted = true
      await new Promise(resolve => setTimeout(resolve, 10000))
      const before = await videoFrames()
      expect(relay.blocked.every(count => count > 0)).toBe(true)
      expect(relay.forwarded).toBe(forwarded)
      const restored = performance.now()
      relay.interrupted = false
      await expect.poll(async () => {
        const video = await videoFrames()
        return video.every((frames, index) => frames > before[index] + 2) && await audioIsLive()
      }, {timeout: 15000, message: 'Both video feeds and both audio directions must recover'}).toBe(true)
      const elapsed = performance.now() - restored
      console.log('Media recovery after UDP interruption (ms)', Math.round(elapsed))
      expect(elapsed).toBeLessThanOrEqual(15000)
      await expect(viewer.locator('video')).toHaveCount(2)
      await viewer.locator('figure[aria-label=Alex]').hover()
      await participantAudio.click()
      await expect(mic.getByRole('button', {name: 'Unmute', exact: true})).toBeVisible()
      await viewer.keyboard.press('Escape')
      await viewer.locator('figure[data-kind=share]').hover()
      await streamAudio.click()
      await expect(volume).toHaveValue('30')
    }, relay)
  } finally {
    relay.close()
  }
})
