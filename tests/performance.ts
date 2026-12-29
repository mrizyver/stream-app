import {expect, type Page, type TestInfo} from '@playwright/test'
import {appendFile, writeFile} from 'node:fs/promises'
import {join} from 'node:path'

const streams = ['share', 'presenterCamera', 'viewerCamera'] as const
type Feed = typeof streams[number]
type Rendering = {element: HTMLVideoElement; last: number; frames: number; gaps: number; longest: number;
  interruptions: number; interruptedMs: number; skipped: number; presented: number; verifiedGap: number}
type Probe = {
  peers: RTCPeerConnection[]
  trackStreams: Map<string, string>
  rendering: Record<string, Rendering>
  mids: Record<string, string>
  testBandwidthState(name: string): {camera: number; share: number; fps: number}
}

// Keep sender and receiver evidence separate. A paused track can lose its
// video element entirely, so the receiver is identified by its transceiver.
async function observe(page: Page, presenter: boolean) {
  return page.evaluate(async presenter => {
    const state = window as unknown as Probe
    const pc = state.peers.at(-1)!
    const stats = [...(await pc.getStats()).values()]
    const pair = stats.find(r => r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded')
    const plan = pc.connectionState === 'closed' ? {camera: 0, share: 0, fps: 0} :
      state.testBandwidthState(presenter ? 'Bea' : 'Alex')
    const signals = stats.filter(r => r.type === 'inbound-rtp' && r.kind === 'audio')
    const feeds = presenter ? ['viewerCamera'] : ['share', 'presenterCamera']
    state.rendering ??= {}
    state.mids ??= {}
    const inbound = feeds.map(feed => {
      const selector = feed === 'share' ? 'figure[data-kind=share] video' :
        'figure[data-kind=person][data-local=false] video'
      const video = document.querySelector<HTMLVideoElement>(selector)
      let render = state.rendering[feed]
      if (video && render?.element !== video) {
        render = state.rendering[feed] = {element: video, last: 0, frames: 0, gaps: 0, longest: 0,
          interruptions: 0, interruptedMs: 0, skipped: 0, presented: 0, verifiedGap: 0}
        const frame = (_now: number, metadata: VideoFrameCallbackMetadata) => {
          if (!video.isConnected) return
          const gap = metadata.presentationTime - render.last
          if (render.last) {
            if (gap >= 500) render.gaps++
            if (gap >= 180) {
              render.interruptions++
              render.interruptedMs += gap
            }
            render.longest = Math.max(render.longest, gap)
            if (metadata.presentedFrames === render.presented + 1) render.verifiedGap = Math.max(render.verifiedGap, gap)
            render.skipped += Math.max(0, metadata.presentedFrames - render.presented - 1)
          }
          render.last = metadata.presentationTime
          render.presented = metadata.presentedFrames
          render.frames++
          video.requestVideoFrameCallback(frame)
        }
        video.requestVideoFrameCallback(frame)
      }
      const track = (video?.srcObject as MediaStream | null)?.getVideoTracks()[0]
      const mid = pc.getTransceivers().find(t => t.receiver.track === track)?.mid
      if (mid != null) state.mids[feed] = mid
      const stream = stats.find(r => r.type === 'inbound-rtp' && r.kind === 'video' && r.mid === state.mids[feed])
      const receiver = pc.getTransceivers().find(t => t.mid === state.mids[feed])?.receiver
      const group = track && state.trackStreams.get(track.id)
      const audio = group && signals.find(r => state.trackStreams.get(r.trackIdentifier) === group)
      return {feed, visible: !!video, frames: stream?.framesDecoded ?? 0, height: stream?.frameHeight ?? 0,
        width: stream?.frameWidth ?? 0, dropped: stream?.framesDropped ?? 0, bytes: stream?.bytesReceived ?? 0,
        lost: stream?.packetsLost ?? 0, freezeMs: Math.round((stream?.totalFreezesDuration ?? 0) * 1000),
        rendered: render?.frames ?? 0, gaps: render?.gaps ?? 0, longest: Math.round(render?.longest ?? 0),
        interruptions: render?.interruptions ?? 0, interruptedMs: Math.round(render?.interruptedMs ?? 0),
        skipped: render?.skipped ?? 0, received: stream?.framesReceived ?? 0, freezes: stream?.freezeCount ?? 0,
        jitterMs: Math.round((stream?.jitter ?? 0) * 1000), bufferMs: Math.round((stream?.jitterBufferDelay ?? 0) * 1000),
        emitted: stream?.jitterBufferEmittedCount ?? 0, decodeMs: Math.round((stream?.totalDecodeTime ?? 0) * 1000),
        targetMs: Math.round((stream?.jitterBufferTargetDelay ?? 0) * 1000), nack: stream?.nackCount ?? 0,
        pli: stream?.pliCount ?? 0, codec: stats.find(item => item.id === stream?.codecId)?.mimeType,
        requestedMs: receiver?.jitterBufferTarget, verifiedGap: Math.round(render?.verifiedGap ?? 0),
        offsetMs: audio?.estimatedPlayoutTimestamp && stream?.estimatedPlayoutTimestamp
          ? Math.round(stream.estimatedPlayoutTimestamp - audio.estimatedPlayoutTimestamp) : undefined}
    })
    const outgoing = stats.filter(r => r.type === 'outbound-rtp' && r.kind === 'video').map(r => ({
      mid: r.mid, height: r.frameHeight, fps: r.framesPerSecond, encoded: r.framesEncoded, reason: r.qualityLimitationReason,
      captured: stats.find(s => s.id === r.mediaSourceId)?.frames, sent: r.framesSent,
      keyFrames: r.keyFramesEncoded, target: r.targetBitrate, sendDelay: Math.round(r.totalPacketSendDelay * 1000),
      packets: r.packetsSent, qp: r.qpSum,
      encoder: r.encoderImplementation, efficient: r.powerEfficientEncoder,
      encodeMs: Math.round(r.totalEncodeTime * 1000), bytes: r.bytesSent,
      inputFps: stats.find(s => s.id === r.mediaSourceId)?.framesPerSecond,
    }))
    return {plan, inbound, outgoing, state: pc.connectionState, hidden: document.hidden,
      mids: state.mids, available: pair?.availableOutgoingBitrate, rttMs: Math.round((pair?.currentRoundTripTime ?? 0) * 1000),
      audioBytes: signals.reduce((sum, r) => sum + r.bytesReceived, 0), audioTracks: signals.length}
  }, presenter)
}

type Sample = Awaited<ReturnType<typeof observe>>
type Row = {ms: number; sender: Sample; viewer: Sample}
const percentile = (values: number[], fraction: number) =>
  values.sort((a, b) => a - b)[Math.floor((values.length - 1) * fraction)] ?? 0

function summarize(rows: Row[], feed: Feed) {
  const values = rows.map(row => {
    const source = feed === 'viewerCamera' ? row.viewer : row.sender
    const sink = feed === 'viewerCamera' ? row.sender : row.viewer
    return {...sink.inbound.find(item => item.feed === feed)!, ms: row.ms,
      planned: feed === 'share' ? source.plan.share : source.plan.camera, connected: source.state === 'connected'}
  })
  const rates: number[] = []
  let missing = 0, paused = 0, stalled = 0, longest = 0, run = 0, frames = 0, bytes = 0, gaps = 0
  let changes = 0, missingEvents = 0, stallEvents = 0, rendered = 0, freezeMs = 0, dropped = 0, lost = 0
  const heights: Record<number, number> = {}
  const planMs: Record<number, number> = {}
  let missingWhilePlannedMs = 0, longestMissingMs = 0, missingRun = 0
  for (let i = 1; i < values.length; i++) {
    const previous = values[i - 1], current = values[i]
    const duration = current.ms - previous.ms
    const count = Math.max(0, current.frames - previous.frames)
    if (current.planned !== previous.planned) changes++
    planMs[current.planned] = (planMs[current.planned] ?? 0) + duration
    if (current.connected && !current.planned) paused += duration
    if (!current.visible) {
      missing += duration
      if (current.planned) missingWhilePlannedMs += duration
      missingRun += duration
      longestMissingMs = Math.max(longestMissingMs, missingRun)
      if (previous.visible) missingEvents++
    } else missingRun = 0
    if (current.visible && previous.visible) {
      frames += count
      bytes += Math.max(0, current.bytes - previous.bytes)
      gaps += Math.max(0, current.gaps - previous.gaps)
      rendered += Math.max(0, current.rendered - previous.rendered)
      freezeMs += Math.max(0, current.freezeMs - previous.freezeMs)
      dropped += Math.max(0, current.dropped - previous.dropped)
      lost += Math.max(0, current.lost - previous.lost)
      rates.push(count * 1000 / duration)
      heights[current.height] = (heights[current.height] ?? 0) + 1
    }
    if (current.planned && current.visible && !count) {
      if (!run) stallEvents++
      run += duration
      stalled += duration
      longest = Math.max(longest, run)
    } else run = 0
  }
  const elapsed = values.at(-1)!.ms - values[0].ms
  const first = values[0], last = values.at(-1)!
  const outbound = rows.map(row => {
    const source = feed === 'viewerCamera' ? row.viewer : row.sender
    const sink = feed === 'viewerCamera' ? row.sender : row.viewer
    return source.outgoing.find(item => item.mid === sink.mids[feed])
  })
  const start = outbound[0], end = outbound.at(-1)
  const encoded = (end?.encoded ?? 0) - (start?.encoded ?? 0)
  const captured = (end?.captured ?? 0) - (start?.captured ?? 0)
  const sent = (end?.sent ?? 0) - (start?.sent ?? 0)
  const offsets = values.flatMap(item => item.offsetMs === undefined ? [] : [Math.abs(item.offsetMs)])
  const worst = values.slice(1).map((current, i) => ({
    second: Math.round(current.ms / 1000), freezeMs: current.freezeMs - values[i].freezeMs,
    encoded: (outbound[i + 1]?.encoded ?? 0) - (outbound[i]?.encoded ?? 0),
    decoded: current.frames - values[i].frames,
    captured: (outbound[i + 1]?.captured ?? 0) - (outbound[i]?.captured ?? 0),
  })).sort((a, b) => b.freezeMs - a.freezeMs).slice(0, 3)
  let fullResolutionMs = 0, inputLimited = 0, encoderLimited = 0, deliveryLimited = 0
  for (let i = 1; i < values.length; i++) {
    const duration = values[i].ms - values[i - 1].ms
    const before = outbound[i - 1], after = outbound[i]
    if (values[i].height === 1080) fullResolutionMs += duration
    if (!before || !after || before.mid !== after.mid || duration < 500) continue
    const input = (after.captured ?? 0) - (before.captured ?? 0)
    const sentFrames = (after.sent ?? 0) - (before.sent ?? 0)
    const decoded = values[i].frames - values[i - 1].frames
    const source = feed === 'viewerCamera' ? rows[i].viewer : rows[i].sender
    const expected = duration * source.plan.fps / 1000
    if (expected <= 0 || input < 0 || sentFrames < 0 || decoded < 0) continue
    if (input < expected * .7) inputLimited++
    if (sentFrames < Math.min(input, expected) * .7) encoderLimited++
    if (decoded < sentFrames * .7) deliveryLimited++
  }
  return {feed, frames, meanFps: +(frames * 1000 / elapsed).toFixed(2), p05Fps: +percentile(rates, .05).toFixed(2),
    Mbps: +(bytes * 8 / elapsed / 1000).toFixed(2), heights, changes, pausedMs: paused, missingMs: missing,
    missingEvents, missingWhilePlannedMs, longestMissingMs, planMs, stalledMs: stalled, stallEvents,
    longestStallMs: longest, renderGaps: gaps,
    longestRenderGapMs: Math.max(...values.map(v => v.longest)), rendered, dropped, lost, freezeMs,
    freezeCount: values.at(-1)!.freezes - values[0].freezes,
    interruptions: values.at(-1)!.interruptions - values[0].interruptions,
    interruptedMs: values.at(-1)!.interruptedMs - values[0].interruptedMs,
    skipped: last.skipped - first.skipped, longestConfirmedGapMs: Math.max(...values.map(v => v.verifiedGap)),
    codec: last.codec, encoder: end?.encoder, efficient: end?.efficient, captured, encoded, sent,
    encodedFps: +(encoded * 1000 / elapsed).toFixed(2), received: last.received - first.received,
    meanEncodeMs: +(((end?.encodeMs ?? 0) - (start?.encodeMs ?? 0)) / Math.max(1, encoded)).toFixed(2),
    averageSendMs: +(((end?.sendDelay ?? 0) - (start?.sendDelay ?? 0)) /
      Math.max(1, (end?.packets ?? 0) - (start?.packets ?? 0))).toFixed(2),
    offsetSamples: offsets.length, offsetP95Ms: percentile(offsets, .95), worst,
    fullResolutionMs, inputLimited, encoderLimited, deliveryLimited,
    bufferMs: Math.round((last.bufferMs - first.bufferMs) / Math.max(1, last.emitted - first.emitted)),
    meanDecodeMs: +((last.decodeMs - first.decodeMs) / Math.max(1, frames)).toFixed(2)}
}

export async function measureCall(sender: Page, viewer: Page, seconds: number, info: TestInfo, phase?: string) {
  for (const page of [sender, viewer]) {
    await page.waitForFunction(() => (window as unknown as Probe).peers.at(-1)?.connectionState === 'connected')
    await page.evaluate(() => {
      const state = window as unknown as Probe
      for (const render of Object.values(state.rendering ?? {})) {
        render.longest = 0
        render.verifiedGap = 0
        render.last = 0
      }
    })
  }
  const read = async () => {
    const [host, guest] = await Promise.all([observe(sender, true), observe(viewer, false)])
    return {sender: host, viewer: guest}
  }
  if (!phase) await expect.poll(async () => {
    const {sender, viewer} = await read()
    return sender.audioBytes > 0 && viewer.audioBytes > 0 &&
      [...sender.inbound, ...viewer.inbound].every(item => item.frames > 0) &&
      viewer.inbound[0].height === 1080 && viewer.inbound[0].width === 1920
  }, {timeout: 45000, message: 'Both cameras, both audio directions and a decoded 1920×1080 stream'}).toBe(true).catch(async error => {
    const {sender, viewer} = await read()
    console.log('Startup quality', sender.plan, sender.outgoing, viewer.inbound, sender.audioBytes, viewer.audioBytes)
    throw error
  })
  const rows: Row[] = []
  const start = performance.now()
  const path = info.outputPath(phase ? phase + '-samples.jsonl' : 'samples.jsonl')
  await writeFile(path, '')
  try {
    do {
      const row = {ms: Math.round(performance.now() - start), ...await read()}
      rows.push(row)
      await appendFile(path, JSON.stringify(row) + '\n')
      if (row.ms >= seconds * 1000) break
      await new Promise(resolve => setTimeout(resolve, Math.max(1, rows.length * 1000 - row.ms)))
    } while (true)
  } finally {
    if (rows.length >= 2) {
      const results = streams.map(feed => summarize(rows, feed))
      const report = {seconds: rows.at(-1)!.ms / 1000, samples: rows.length, results,
        hiddenSamples: rows.filter(r => r.sender.hidden || r.viewer.hidden).length,
        disconnectedSamples: rows.filter(r => r.sender.state !== 'connected' || r.viewer.state !== 'connected').length,
        cpuLimitedSamples: rows.filter(r => [...r.sender.outgoing, ...r.viewer.outgoing].some(v => v.reason === 'cpu')).length,
        bandwidthLimitedSamples: rows.filter(r => [...r.sender.outgoing, ...r.viewer.outgoing].some(v => v.reason === 'bandwidth')).length,
        rttP95Ms: percentile(rows.map(r => r.sender.rttMs), .95)}
      const json = JSON.stringify(report, null, 2)
      console.log(json)
      await writeFile(join(info.outputDir, phase ? phase + '-summary.json' : 'summary.json'), json)
      if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, '### Call performance\n\n```json\n' + json + '\n```\n')
    }
  }
  expect(rows.at(-1)!.ms).toBeGreaterThanOrEqual(seconds * 1000)
  const audio = {senderAudio: rows.at(-1)!.sender.audioBytes - rows[0].sender.audioBytes,
    viewerAudio: rows.at(-1)!.viewer.audioBytes - rows[0].viewer.audioBytes}
  if (phase) return audio
  for (const feed of streams) {
    const result = summarize(rows, feed)
    expect(result.frames, feed).toBeGreaterThan(0)
    expect(result.longestStallMs, feed).toBeLessThan(10000)
    expect(result.missingMs, feed).toBeLessThan(10000)
    if (process.env.GITHUB_REF_NAME === 'call-macos-soak') {
      expect(result.missingMs, feed).toBe(0)
      expect(result.pausedMs, feed).toBe(0)
      if (feed === 'share') {
        // Compare with the previous two-hour macOS run on the same workload.
        expect(result.freezeMs, 'total freeze time').toBeLessThan(274344)
        expect(result.renderGaps, 'presentation gaps of at least 500 ms').toBeLessThan(136)
      }
    }
  }
  expect(audio.senderAudio).toBeGreaterThan(0)
  expect(audio.viewerAudio).toBeGreaterThan(0)
  return audio
}
