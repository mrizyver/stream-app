import {mkdir, readFile, writeFile, appendFile, rm} from 'node:fs/promises'
import {isIPv4} from 'node:net'
import {networkInterfaces} from 'node:os'
import {join as path} from 'node:path'
import {fileURLToPath} from 'node:url'
import {setTimeout as delay} from 'node:timers/promises'
import {chromium, type Page} from 'playwright'
import {createServer} from 'vite'
import type {WebCall} from '../src/call'
import {button, captureState, installSyntheticMedia, measureTiming, readings, type TestWindow} from './fixtures'
import {testOrigin} from './runner-room'
import {Uplink} from './runner-link'

const role = process.argv[2]
const presenter = role === 'presenter'
const seconds = Number(process.env.ROOMTONE_CALL_SECONDS)
if (!['viewer', 'presenter'].includes(role) || !Number.isInteger(seconds) || seconds < 30 || seconds > 7200) {
  throw Error('Expected a presenter or viewer and a call duration of 30–7200 seconds')
}
const root = fileURLToPath(new URL('../', import.meta.url))
const origin = await testOrigin()
const local = origin.startsWith('http:')
const direct = process.env.ROOMTONE_WEB_UNSHAPED === '1'
if (direct && !local) throw Error('Unshaped calls require the local test coordinator.')
const lanPeer = process.env.ROOMTONE_WEB_LAN_PEER
if (lanPeer) {
  const localAddresses = Object.values(networkInterfaces()).flatMap(items => items ?? []).map(item => item.address)
  if (!local || !isIPv4(lanPeer) || !/^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(lanPeer) ||
      localAddresses.includes(lanPeer)) throw Error('A LAN test requires a distinct private peer and loopback signaling.')
}
const output = path(root, 'out', lanPeer ? 'runner-lan' : direct ? 'runner-direct' : 'runner-call', role)
const invite = await readFile(path(process.env.RUNNER_TEMP!, 'invite'), 'utf8')
if (!/^[A-Za-z0-9_-]{32}$/.test(invite)) throw Error('Invalid invitation')
const lanPort = lanPeer && !direct ? Number(process.env.ROOMTONE_WEB_LAN_RELAY_PORT ?? 13776) : 0
if (lanPeer && !direct && (!Number.isInteger(lanPort) || lanPort < 1024 || lanPort > 65535)) {
  throw Error('Invalid LAN relay port.')
}
const link = presenter && !direct ? new Uplink(local, lanPeer, lanPort) : undefined
const name = presenter ? 'Presenter' : 'Viewer'
const phases = direct ? [0] : [0, 5320000, 4800000, 1500000, 0]
type Rendering = {count: number; last: number; longest: number; gaps: number; replacements: number; skipped: number}
type Probe = Window & {roomtoneTest: {call: WebCall}; rendering: Record<string, Rendering>}

async function sample(page: Page) {
  return page.evaluate(async expectedPeer => {
    const probe = window as unknown as Probe
    const call = probe.roomtoneTest.call
    const peer = call.mesh?.peers.values().next().value
    if (!peer) throw Error('Peer departed during measurement')
    const pc = peer.connection
    const sampledAt = Date.now()
    const stats = await pc.getStats()
    // Match the sender by its live track. Keep only numeric counters and
    // quality state, never ICE addresses, track IDs or room credentials.
    const film = call.source('share')
    const sender = film && pc.getSenders().find(item => item.track === film.track)
    const mid = pc.getTransceivers().find(item => item.sender === sender)?.mid
    const outbound = sender && [...stats.values()].find(item => item.type === 'outbound-rtp' && item.mid === mid)
    const sentFilm = outbound && {
      codec: stats.get(outbound.codecId)?.mimeType, encoder: outbound.encoderImplementation,
      captured: stats.get(outbound.mediaSourceId)?.frames, encoded: outbound.framesEncoded,
      frames: outbound.framesSent, height: outbound.frameHeight, packets: outbound.packetsSent,
      delayMs: Math.round((outbound.totalPacketSendDelay ?? 0) * 1000), target: outbound.targetBitrate,
      reason: outbound.qualityLimitationReason, keyframes: outbound.keyFramesEncoded,
    }
    const transport = [...stats.values()].find(item => item.type === 'transport' && item.selectedCandidatePairId)
    const pair = transport && stats.get(transport.selectedCandidatePairId)
    const remote = pair && stats.get(pair.remoteCandidateId)
    const localCandidate = pair && stats.get(pair.localCandidateId)
    const path = {protocol: remote?.protocol, localType: localCandidate?.candidateType, remoteType: remote?.candidateType,
      distinctHosts: !!(localCandidate?.address && remote?.address && localCandidate.address !== remote.address),
      paired: expectedPeer ? remote?.address === expectedPeer : undefined}
    const playout = new Map<string, number>()
    const feeds = [...peer.incoming.values()].map(source => {
      const kind = source.source.kind
      const mid = pc.getTransceivers().find(item => item.receiver === source.receiver)?.mid
      const stream = [...stats.values()].find(item => item.type === 'inbound-rtp' && item.mid === mid)
      if (stream?.estimatedPlayoutTimestamp > 0) playout.set(kind, stream.estimatedPlayoutTimestamp)
      const video = source.track.kind === 'video'
      const render = probe.rendering[kind]
      const visible = video && [...document.querySelectorAll<HTMLVideoElement>('figure video')].some(element =>
        (element.srcObject as MediaStream | null)?.getVideoTracks().includes(source.track))
      const longestGapMs = Math.round(render?.longest ?? 0)
      if (render) render.longest = 0
      return {kind, muted: source.muted, visible, frames: stream?.framesDecoded ?? 0, height: stream?.frameHeight ?? 0,
        packets: stream?.packetsReceived ?? 0, lost: stream?.packetsLost ?? 0, bytes: stream?.bytesReceived ?? 0,
        received: stream?.framesReceived, keyframes: stream?.keyFramesDecoded, pli: stream?.pliCount,
        jitterDelayMs: Math.round((stream?.jitterBufferDelay ?? 0) * 1000), emitted: stream?.jitterBufferEmittedCount,
        targetDelayMs: Math.round((stream?.jitterBufferTargetDelay ?? 0) * 1000),
        minDelayMs: Math.round((stream?.jitterBufferMinimumDelay ?? 0) * 1000),
        requestedMs: source.receiver.jitterBufferTarget,
        freezeMs: Math.round((stream?.totalFreezesDuration ?? 0) * 1000), rendered: render?.count ?? 0,
        longestGapMs, gaps: render?.gaps ?? 0, replacements: render?.replacements ?? 0, skipped: render?.skipped ?? 0,
        progress: video ? stream?.framesDecoded ?? 0 : stream?.packetsReceived ?? 0}
    })
    // Compare both RTP clocks in the same snapshot. Store only their difference.
    const picture = playout.get('share')
    const sound = playout.get('system')
    const offsetMs = picture && sound ? Math.round(picture - sound) : undefined
    return {sampledAt, sentFilm, offsetMs, path, state: pc.connectionState, hidden: document.hidden, feeds, plan: peer.plan, selectedPort: remote?.port,
      rttMs: Math.round((pair?.currentRoundTripTime ?? 0) * 1000), available: pair?.availableOutgoingBitrate,
      limited: [...stats.values()].filter(item => item.type === 'outbound-rtp').map(item => item.qualityLimitationReason).filter(Boolean)}
  }, lanPeer)
}

async function start(page: Page) {
  // Cold Windows runners can spend more than 30 seconds optimizing dependencies.
  await page.goto('/join#' + invite, {timeout: 120000})
  await page.getByRole('link', {name: 'Open in browser'}).click()
  await page.getByLabel('Your name').fill(name)
  await button(page, 'Join room').click()
  await page.waitForFunction(() => (window as unknown as Probe).roomtoneTest?.call.participants.size === 1,
    undefined, {timeout: 300000})
  await page.evaluate(presenter => {
    const state = window as unknown as Probe & TestWindow
    state.synthetic.returnVoice = state.roomtoneTest.call.participants.values().next().value?.name === 'Presenter'
    state.rendering = {}
    const seen = new WeakSet<HTMLVideoElement>()
    const watch = () => {
      for (const video of document.querySelectorAll<HTMLVideoElement>('figure video')) {
        if (seen.has(video) || video.closest('[data-local=true]') || (presenter && video.closest('[data-kind=share]'))) continue
        seen.add(video)
        const kind = video.closest('[data-kind=share]') ? 'share' : 'camera'
        const render = state.rendering[kind] ??= {count: 0, last: 0, longest: 0, gaps: 0, replacements: 0, skipped: 0}
        if (render.count) render.replacements++
        let presented = 0
        const frame: VideoFrameRequestCallback = (_, metadata) => {
          if (!video.isConnected) return
          const gap = metadata.presentationTime - render.last
          if (render.last) {
            render.longest = Math.max(render.longest, gap)
            if (gap >= 500) render.gaps++
            if (presented) render.skipped += Math.max(0, metadata.presentedFrames - presented - 1)
          }
          presented = metadata.presentedFrames
          render.last = metadata.presentationTime
          render.count++
          video.requestVideoFrameCallback(frame)
        }
        video.requestVideoFrameCallback(frame)
      }
    }
    new MutationObserver(watch).observe(document.body, {subtree: true, childList: true})
    watch()
  }, presenter)
  await button(page, 'Camera on').click()
  await button(page, 'Microphone on').click()
  // Establish both directions before adding the paired film tracks. A camera
  // paused by adaptation during the film must have been observed first.
  await page.waitForFunction(() => {
    const probe = window as unknown as Probe
    return probe.rendering.camera?.count > 5 && probe.roomtoneTest.call.incoming.size >= 2
  }, undefined, {timeout: 30000}).catch(async error => {
    const status = await page.evaluate(async expected => {
      const probe = window as unknown as Probe
      const pc = probe.roomtoneTest.call.mesh?.peers.values().next().value?.connection
      if (!pc) return {state: 'peer missing'}
      const stats = [...(await pc.getStats()).values()]
      return {state: pc.connectionState, ice: pc.iceConnectionState,
        local: stats.filter(row => row.type === 'local-candidate').map(row =>
          ({type: row.candidateType, protocol: row.protocol, addressAvailable: !!row.address})),
        remote: stats.filter(row => row.type === 'remote-candidate').map(row =>
          ({type: row.candidateType, protocol: row.protocol, paired: expected ? row.address === expected : undefined})),
        pairs: stats.filter(row => row.type === 'candidate-pair').map(row =>
          ({state: row.state, sent: row.requestsSent, received: row.responsesReceived})),
        received: probe.roomtoneTest.call.incoming.size, camera: probe.rendering.camera?.count}
    }, lanPeer)
    console.log(name, 'initial media', status, link?.status())
    throw error
  })
  if (presenter) await button(page, 'Share film').click()
  await page.waitForFunction(expected => {
    const call = (window as unknown as Probe).roomtoneTest.call
    return call.incoming.size === expected && [...call.incoming.values()].every(item =>
      item.track.kind !== 'audio' || (item.playback?.meter && !item.muted))
  }, presenter ? 2 : 4, {timeout: 45000})
  if (!presenter) {
    await page.locator('figure[data-kind=share]').hover()
    await button(page, 'Stream audio for Presenter').click()
    await page.getByLabel('Stream sound volume').fill('30')
    await page.keyboard.press('Escape')
  }
  await page.waitForFunction(presenter => {
    const state = window as unknown as Probe
    const render = state.rendering[presenter ? 'camera' : 'share']
    return render?.count > 5
  }, presenter, {timeout: 15000}).catch(async error => {
    console.log(name, 'waiting for video', await page.evaluate(() => {
      const probe = window as unknown as Probe
      return {renders: probe.rendering, sources: [...probe.roomtoneTest.call.incoming.values()].map(item =>
        ({kind: item.source.kind, muted: item.muted})),
        videos: [...document.querySelectorAll('figure video')].map(video => ({
          kind: video.closest('figure')?.dataset.kind, width: (video as HTMLVideoElement).videoWidth,
        }))}
    }))
    throw error
  })
  // A track and analyser can exist before the first audio packet arrives.
  // Keep the wait bounded and report it separately from call continuity.
  const started = performance.now()
  const deadline = started + 15000
  while (performance.now() < deadline) {
    const sources = await readings(page)
    const voice = sources.find(item => item.kind === 'mic')
    const film = sources.find(item => item.kind === 'system')
    if (presenter ? (voice?.returned ?? 0) >= 0.03 :
        (voice?.voice ?? 0) >= 0.03 && (film?.film ?? 0) >= 0.01 && film?.volume === 0.3) {
      return Math.round(performance.now() - started)
    }
    await delay(100)
  }
  throw Error('Expected voice and film tones did not arrive before measurement.')
}

const round = (value: number) => Math.round(value * 1000) / 1000
const phase = (elapsed: number) => {
  if (direct) return 0
  const scale = seconds / 120
  return elapsed < 20 * scale ? 0 : elapsed < 40 * scale ? 1 : elapsed < 60 * scale ? 2 :
    elapsed < 90 * scale ? 3 : 4
}

async function measure(page: Page, audioReadyMs: number) {
  const file = path(output, 'samples.jsonl')
  await writeFile(file, '')
  const rows: Array<Omit<Awaited<ReturnType<typeof sample>>, 'selectedPort'> & {
    elapsed: number; phase: number; rate: number; sent: number; dropped?: number
    queuePeakMs?: number; voiceMissing: boolean; filmMissing: boolean
  }> = []
  const startTime = performance.now()
  const timing = measureTiming(page, seconds * 1000, presenter).catch(() => undefined)
  const expected = presenter ? ['camera', 'mic'] : ['camera', 'mic', 'share', 'system']
  const stalls = new Map<string, number>()
  const issues = new Set<string>()
  let previous: Omit<Awaited<ReturnType<typeof sample>>, 'selectedPort'> | undefined
  let previousTime = 0
  let index = 0
  let bytes = link?.bytes ?? 0
  for (let second = 0; second <= seconds; second++) {
    await delay(Math.max(0, startTime + second * 1000 - performance.now()))
    const elapsed = Math.round(performance.now() - startTime)
    // Account for bytes under the cap active during the preceding interval.
    const sent = link ? link.bytes - bytes : 0
    const queuePeakMs = link?.takeQueuePeak()
    const rate = link?.rate ?? 0
    bytes = link?.bytes ?? 0
    const next = phase(second)
    if (link && index !== next) {
      link.rate = phases[next]
      console.log('Uplink phase', next, link.rate || 'unlimited')
    }
    const {selectedPort, ...data} = await sample(page)
    if (link) link.verify(selectedPort)
    // The presenter sees its own relay as the remote candidate. Verify the
    // far endpoint at the relay, where packets must return from the paired PC.
    if (lanPeer && link) data.path.paired = link.paired()
    // A peer-reflexive candidate can omit the local address. The two
    // runners already check that the other peer is outside their interfaces.
    if (lanPeer && (!data.path.paired || data.path.protocol !== 'udp' ||
        (!presenter && !direct && selectedPort !== lanPort))) {
      console.log(name, 'LAN route', data.path, {relayPortMatches: selectedPort === lanPort})
      throw Error('The selected ICE pair does not match the two LAN computers.')
    }
    const audio = (await readings(page)).map(item => ({
      kind: item.kind, volume: item.volume, voice: round(item.voice), film: round(item.film), returned: round(item.returned),
    }))
    const mic = audio.find(item => item.kind === 'mic')
    const film = audio.find(item => item.kind === 'system')
    const voiceMissing = !mic || (presenter ? mic.returned : mic.voice) < 0.03
    const filmMissing = !presenter && (!film || film.film < 0.01)
    if (voiceMissing) issues.add('Voice signal missing')
    if (!presenter && (filmMissing || film?.volume !== 0.3 || film.returned > 0.025)) {
      issues.add('Soundtrack missing, mixed with return audio or gain changed')
    }
    if (data.hidden || data.state !== 'connected') issues.add('Hidden page or disconnected peer')
    if (elapsed - previousTime > 2000) issues.add('Sampling gap over two seconds')
    if (data.feeds.length !== expected.length || expected.some(kind => !data.feeds.some(feed => feed.kind === kind))) {
      issues.add('Missing source')
    }
    for (const feed of data.feeds) {
      const prior = previous?.feeds.find(item => item.kind === feed.kind)
      if (feed.kind === 'share' && feed.muted) issues.add('Film paused')
      if (feed.kind === 'share' && !feed.visible) issues.add('Film disappeared')
      if (feed.gaps && feed.kind === 'share') issues.add('Film presentation gap over 500 ms')
      if (prior && feed.progress < prior.progress) issues.add('RTP counter reset')
      const stalled = prior && !feed.muted && (feed.progress === prior.progress || (feed.kind === 'camera' && !feed.visible))
      stalls.set(feed.kind, stalled ? (stalls.get(feed.kind) ?? 0) + elapsed - previousTime : 0)
      if ((stalls.get(feed.kind) ?? 0) > 1500) issues.add('Stalled ' + feed.kind)
    }
    if (link && rate && elapsed > previousTime && sent * 8000 / (elapsed - previousTime) > rate * 1.25) {
      issues.add('Forwarded traffic exceeded the selected cap')
    }
    const row = {elapsed, phase: index, rate, sent, dropped: link?.dropped, queuePeakMs,
      ...data, audio, voiceMissing, filmMissing}
    index = next
    rows.push(row)
    await appendFile(file, JSON.stringify(row) + '\n')
    previous = data
    previousTime = elapsed
    if (second && second % 60 === 0) console.log(name, second, 'seconds', [...issues])
  }
  const measured = await timing
  const offset = presenter ? undefined : measured
  if (!presenter && (!offset || offset.matches < seconds * 0.9)) issues.add('A/V timing coverage below 90%')
  if (offset && (!Number.isFinite(offset.p95) || offset.p95 > 100)) issues.add('A/V p95 above 100 ms')
  const capture = await captureState(page)
  if (capture.requests.length !== (presenter ? 3 : 2) || capture.playbackMessages) issues.add('Unexpected capture or playback command')
  const changes = rows.flatMap((row, i) => {
    const prior = rows[i - 1]?.plan
    if (prior && prior.camera === row.plan.camera && prior.share === row.plan.share && prior.fps === row.plan.fps) return []
    return [{elapsed: row.elapsed, sampledAt: row.sampledAt, rate: row.rate, available: row.available,
      plan: row.plan, queuePeakMs: row.queuePeakMs}]
  })
  const summary = {role, mode: direct ? 'direct' : 'paced', path: rows.at(-1)?.path,
    audioReadyMs, seconds, elapsed: previousTime, samples: rows.length,
    missingSamples: rows.slice(1).reduce((sum, row, i) =>
      sum + Math.max(0, Math.round((row.elapsed - rows[i].elapsed) / 1000) - 1), 0),
    offset, audioContinuity: measured?.audio, issues: [...issues], changes,
    phases: phases.map((rate, index) => {
      const part = rows.filter(row => row.phase === index)
      const first = rows[Math.max(0, rows.indexOf(part[0]) - 1)]
      const last = part.at(-1)!
      return {index, rate, samples: part.length, sent: part.reduce((total, item) => total + item.sent, 0),
        queuePeakMs: link ? Math.max(...part.map(row => row.queuePeakMs ?? 0)) : undefined,
        voiceMissingSamples: part.filter(row => row.voiceMissing).length,
        filmMissingSamples: part.filter(row => row.filmMissing).length,
        dropped: (last.dropped ?? 0) - (first.dropped ?? 0), feeds: expected.map(kind => {
          const initial = first.feeds.find(item => item.kind === kind)
          const samples = part.map(row => row.feeds.find(item => item.kind === kind))
          const feed = samples.slice().reverse().find(item => item) ?? initial
          if (!feed) return {kind, missingSamples: part.length}
          return {kind, frames: feed.frames - (initial?.frames ?? 0), packets: feed.packets - (initial?.packets ?? 0),
            freezeMs: feed.freezeMs - (initial?.freezeMs ?? 0),
            longestGapMs: Math.max(...samples.map(item => item?.longestGapMs ?? 0)),
            gaps: feed.gaps - (initial?.gaps ?? 0),
            skippedCallbacks: feed.skipped - (initial?.skipped ?? 0),
            replacements: feed.replacements - (initial?.replacements ?? 0),
            missingSamples: samples.filter(item => !item).length,
            missingWhileActive: samples.filter(item => item && (item.kind === 'share' || item.kind === 'camera') &&
              !item.muted && !item.visible).length,
            heights: [...new Set(samples.flatMap(item => item?.height ? [item.height] : []))],
            pausedSamples: samples.filter(item => item?.muted).length}
        })}
    })}
  await writeFile(path(output, 'summary.json'), JSON.stringify(summary, null, 2))
  console.log(JSON.stringify({role, seconds, samples: rows.length, offset, issues: summary.issues}))
  return issues.size === 0
}

await mkdir(output, {recursive: true})
await rm(path(output, 'summary.json'), {force: true})
await rm(path(output, 'samples.jsonl'), {force: true})
process.env.ROOMTONE_WEB_TEST = '1'
const server = await createServer({root, server: {host: '127.0.0.1', port: presenter ? 12774 : 12775, strictPort: true, watch: null, hmr: false},
  define: {'import.meta.env.VITE_ROOM_ORIGIN': JSON.stringify(origin)}})
// Only branded Chrome can present. Rehearse the Windows viewer engine locally on request.
const shellViewer = !presenter && (!local || process.env.ROOMTONE_WEB_SHELL_VIEWER === '1')
const browser = await chromium.launch({channel: shellViewer ? undefined : 'chrome',
  args: ['--mute-audio', '--use-fake-device-for-media-stream', '--disable-features=WebRtcHideLocalIpsWithMdns',
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding']})
try {
  console.log(name, shellViewer ? 'Chromium headless shell' : 'Google Chrome', browser.version())
  await server.listen()
  const baseURL = server.resolvedUrls!.local[0]
  const context = await browser.newContext({baseURL})
  await context.addInitScript('globalThis.__name = value => value; (' + installSyntheticMedia.toString() + ')(false, ' + seconds + ')')
  await context.route('**/api/**', async route => {
    if (route.request().url() !== baseURL + 'api/join' || route.request().method() !== 'POST') return route.abort()
    const result = await fetch(origin + '/join', {method: 'POST', headers: {'content-type': 'application/json'},
      body: route.request().postData(), redirect: 'error', signal: AbortSignal.timeout(12000)})
    await route.fulfill({status: result.status, contentType: 'application/json', body: await result.text()})
  })
  const page = await context.newPage()
  if (link) await link.attach(page)
  else if (lanPeer && !direct) {
    // The Windows viewer must initiate its own outbound ICE checks. Target
    // the same relay as the presenter so it cannot bypass the paced path.
    await page.addInitScript(({lanPeer, lanPort}) => {
      const original = RTCPeerConnection.prototype.addIceCandidate
      RTCPeerConnection.prototype.addIceCandidate = async function (candidate) {
        if (!candidate?.candidate) return
        const fields = candidate.candidate.split(' ')
        if (fields[2]?.toLowerCase() !== 'udp' || fields[4] !== lanPeer || fields[7] !== 'host') return
        fields[5] = String(lanPort)
        await Reflect.apply(original, this, [{...candidate, candidate: fields.join(' ')}])
      }
    }, {lanPeer, lanPort})
  } else if (!direct) {
    // The viewer must learn the presenter through the relayed ICE checks.
    // Accepting the original candidates would provide a direct bypass.
    await page.addInitScript(() => { RTCPeerConnection.prototype.addIceCandidate = async () => {} })
  }
  const audioReadyMs = await start(page)
  console.log(name, 'audio ready after video (ms)', audioReadyMs)
  const passed = await measure(page, audioReadyMs)
  if (presenter) {
    // The viewer starts its clock after setting its local mixer. Let it finish
    // the final sample while the presenter continues to send media.
    await page.waitForFunction(() => (window as unknown as Probe).roomtoneTest.call.participants.size === 0,
      undefined, {timeout: 30000})
  }
  await button(page, 'Leave').click()
  await button(page, 'Confirm leave').click()
  await button(page, 'Create a room').waitFor()
  if ((await captureState(page)).live.length) throw Error('Live input after leaving')
  if (!passed) throw Error('Call failed continuity checks. See summary.json.')
} catch (error) {
  // Playwright errors can include the invitation URL. Never print it in runner logs.
  console.error(error instanceof Error ? error.message.replaceAll(invite, '[redacted]') : 'Call failed')
  process.exitCode = 1
} finally {
  link?.close()
  await browser.close()
  await server.close()
}
