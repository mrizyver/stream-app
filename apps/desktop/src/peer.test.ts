import {afterEach, expect, it, vi} from 'vitest'
import {Peer, type Publication} from './peer'
import {Mesh} from './mesh'
import {defaultVideoSettings} from './quality'
import {encodeSource} from './contracts'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

function recoveryPeer() {
  vi.useFakeTimers()
  const log = vi.fn()
  vi.stubGlobal('window', {desktop: {logEvent: log}})
  const restart = vi.fn()
  const rebuild = vi.fn()
  const fail = vi.fn()
  const track = {kind: 'video', readyState: 'live'}
  const receiver = {track}
  const report = {id: 'video', mid: '1', type: 'inbound-rtp', kind: 'video',
    bytesReceived: 100, framesDecoded: 10, timestamp: 2000, freezeCount: 0, totalFreezesDuration: 0}
  const source = {frames: 30}
  const encoder = {type: 'outbound-rtp', kind: 'video', mid: '2', id: 'encoder', mediaSourceId: 'source',
    codecId: 'codec', framesEncoded: 30, framesSent: 30, totalEncodeTime: .3, timestamp: 2000}
  const sender = {getParameters: () => ({encodings: [{}]}), setParameters: vi.fn().mockResolvedValue(undefined)}
  const screen = {getParameters: () => ({encodings: [{}]}), setParameters: vi.fn().mockResolvedValue(undefined)}
  vi.stubGlobal('MediaStream', class {
    addTrack() {}
    removeTrack() {}
    getTracks() { return [] }
  })
  vi.stubGlobal('RTCPeerConnection', class {
    connectionState = 'connected'
    signalingState = 'stable'
    restartIce = restart
    addTrack() { return sender }
    removeTrack() {}
    addTransceiver() { return {mid: '3', sender: screen} }
    getTransceivers() { return [{mid: '2', sender}, {mid: '3', sender: screen}] }
    async getStats() { return new Map<string, object>([[report.id, {...report}], ['source', {...source}],
      ['encoder', {...encoder}], ['codec', {mimeType: 'video/H264'}]]) }
    close() {}
  })
  const peer = new Peer({identity: 'one', name: 'Alex'}, true, true, () => defaultVideoSettings,
    vi.fn(), vi.fn(), fail, rebuild)
  const pc = peer.connection
  const change = (state: RTCPeerConnectionState) => {
    Object.defineProperty(pc, 'connectionState', {value: state, configurable: true})
    pc.onconnectionstatechange?.(new Event('connectionstatechange'))
  }
  pc.ontrack?.({receiver, track, transceiver: {mid: '1'}} as unknown as RTCTrackEvent)
  peer.signal({sources: [{mid: '1', name: encodeSource({kind: 'camera', id: 'camera', label: 'Camera'}), muted: false}]})
  return {peer, change, restart, rebuild, fail, report, log, source, encoder, sender, screen}
}

it.each(['detached', 'timeout', 'closed'])('releases a shared camera once after %s', async mode => {
  vi.useFakeTimers()
  const mesh = new Mesh({identity: 'self', token: 'test', url: 'ws://localhost'},
    () => [], () => defaultVideoSettings, vi.fn(), vi.fn(), vi.fn())
  const stop = vi.fn()
  const track = {kind: 'video', enabled: true, readyState: 'live'} as MediaStreamTrack
  const camera = {source: {id: 'camera', kind: 'camera', label: 'Camera'}, track, muted: false} as const
  let detach!: () => void
  const pending = new Promise<void>(resolve => { detach = resolve })
  const remove = vi.fn(() => pending)
  for (const id of ['one', 'two']) mesh.peers.set(id, {remove, close: vi.fn()} as unknown as Peer)
  try {
    mesh.removePublication(camera, stop)
    expect(track.enabled).toBe(false)
    expect(remove).toHaveBeenCalledTimes(2)
    expect(stop).not.toHaveBeenCalled()
    if (mode === 'closed') mesh.close()
    if (mode === 'timeout') await vi.advanceTimersByTimeAsync(250)
    if (mode === 'detached') detach()
    await vi.advanceTimersByTimeAsync(0)
    expect(stop).toHaveBeenCalledOnce()
    detach()
    await vi.advanceTimersByTimeAsync(250)
    expect(stop).toHaveBeenCalledOnce()
  } finally { mesh.close() }
})

it('releases excess paired delay when video no longer leads audio', async () => {
  const {peer} = recoveryPeer()
  const pc = peer.connection
  const video = {track: {kind: 'video', readyState: 'live'}, jitterBufferTarget: 0}
  const audio = {track: {kind: 'audio', readyState: 'live'}}
  const transceivers = [{mid: '4', receiver: video}, {mid: '5', receiver: audio}]
  vi.spyOn(pc, 'getTransceivers').mockReturnValue(transceivers as unknown as RTCRtpTransceiver[])
  for (const transceiver of transceivers) {
    const receiver = transceiver.receiver
    pc.ontrack?.({receiver, track: receiver.track, transceiver} as unknown as RTCTrackEvent)
  }
  peer.signal({sources: [
    {mid: '4', name: encodeSource({kind: 'share', id: 'film', pair: 'film', label: 'Film'}), muted: false},
    {mid: '5', name: encodeSource({kind: 'system', id: 'sound', pair: 'film', label: 'Sound'}), muted: false},
  ]})
  let drift = 80
  let audioDelay = 0
  let videoDelay = 0
  let emitted = 0
  vi.spyOn(pc, 'getStats').mockImplementation(async () => new Map([
    ['video', {id: 'video', type: 'inbound-rtp', mid: '4', estimatedPlayoutTimestamp: 1000 + drift,
      jitterBufferDelay: videoDelay, jitterBufferEmittedCount: emitted}],
    ['audio', {id: 'audio', type: 'inbound-rtp', mid: '5', estimatedPlayoutTimestamp: 1000,
      jitterBufferDelay: audioDelay, jitterBufferEmittedCount: emitted}],
  ]) as RTCStatsReport)
  try {
    await vi.advanceTimersByTimeAsync(4000)
    expect(video.jitterBufferTarget).toBe(88)
    drift = -12
    await vi.advanceTimersByTimeAsync(2000)
    expect(video.jitterBufferTarget).toBe(78)
    await vi.advanceTimersByTimeAsync(8000)
    expect(video.jitterBufferTarget).toBe(48)
    // The timestamp alone would reduce the delay, even though the audio
    // jitter buffer has started holding an extra 100 ms of sound.
    drift = -100
    emitted += 100
    audioDelay += 15
    videoDelay += 5
    await vi.advanceTimersByTimeAsync(2000)
    expect(video.jitterBufferTarget).toBe(83)
    // Equal buffers must converge to the baseline, not grow on each tick.
    for (let i = 0; i < 6; i++) {
      emitted += 100
      audioDelay += 10
      videoDelay += 10
      await vi.advanceTimersByTimeAsync(2000)
    }
    expect(video.jitterBufferTarget).toBe(48)
    emitted += 100
    audioDelay += 5
    videoDelay += 20
    await vi.advanceTimersByTimeAsync(2000)
    expect(video.jitterBufferTarget).toBe(13)
  } finally { peer.close() }
})

it('retries ICE once, then rebuilds a failed transport without repeating errors', async () => {
  const {peer, change, restart, rebuild, fail} = recoveryPeer()
  try {
    await vi.advanceTimersByTimeAsync(2000)
    change('disconnected')
    await vi.advanceTimersByTimeAsync(4000)
    expect(restart).toHaveBeenCalledOnce()
    change('failed')
    await vi.advanceTimersByTimeAsync(8000)
    expect(restart).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(8000)
    expect(rebuild).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(30000)
    expect(rebuild).toHaveBeenCalledOnce()
    expect(fail).not.toHaveBeenCalled()
  } finally { peer.close() }
})

it('restarts a connected but stalled media path once and ignores an idle video alone', async () => {
  const {peer, restart, report} = recoveryPeer()
  const pc = peer.connection
  const audio = {track: {kind: 'audio', readyState: 'live'}}
  pc.ontrack?.({receiver: audio, track: audio.track, transceiver: {mid: '2'}} as unknown as RTCTrackEvent)
  peer.signal({sources: [
    {mid: '1', name: encodeSource({kind: 'camera', id: 'camera', label: 'Camera'}), muted: false},
    {mid: '2', name: encodeSource({kind: 'mic', id: 'mic', label: 'Mic'}), muted: false},
  ]})
  const sound = {id: 'audio', type: 'inbound-rtp', kind: 'audio', mid: '2', bytesReceived: 100}
  vi.spyOn(pc, 'getStats').mockImplementation(async () => new Map([
    ['video', {...report, timestamp: performance.now()}], ['audio', {...sound, timestamp: performance.now()}],
  ]) as RTCStatsReport)
  try {
    await vi.advanceTimersByTimeAsync(2000)
    for (let i = 0; i < 3; i++) {
      sound.bytesReceived += 100
      await vi.advanceTimersByTimeAsync(2000)
    }
    expect(restart).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(2000)
    expect(restart).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(2000)
    expect(restart).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(10000)
    expect(restart).toHaveBeenCalledOnce()
    report.bytesReceived += 100
    sound.bytesReceived += 100
    await vi.advanceTimersByTimeAsync(2000)
    expect(restart).toHaveBeenCalledOnce()
  } finally { peer.close() }
})

it('logs the first new decoded frame after reconnect and coalesces repeated freezes', async () => {
  const {peer, change, report, log, rebuild} = recoveryPeer()
  try {
    await vi.advanceTimersByTimeAsync(2000)
    change('disconnected')
    await vi.advanceTimersByTimeAsync(4000)
    change('connected')
    await vi.advanceTimersByTimeAsync(200)
    expect(log.mock.calls.flat().join(' ')).not.toContain('first decoded video')
    report.framesDecoded++
    await vi.advanceTimersByTimeAsync(200)
    expect(log.mock.calls.flat().join(' ')).toContain('first decoded video after 4400 ms')
    for (let i = 0; i < 6; i++) {
      report.freezeCount++
      report.totalFreezesDuration += .25
      report.framesDecoded += 60
      report.bytesReceived += 250000
      report.timestamp += 2000
      await vi.advanceTimersByTimeAsync(2000)
    }
    expect(log.mock.calls.filter(([, entry]) => entry.includes('video freeze'))).toHaveLength(1)
    expect(log.mock.calls.flat().join(' ')).toContain('durationMs=250')
    expect(rebuild).not.toHaveBeenCalled()
  } finally { peer.close() }
})

it('distinguishes encoder stalls from idle or deliberately rate-limited shares', async () => {
  const {peer, log, source, encoder} = recoveryPeer()
  try {
    peer.plan = {camera: 480, share: 1080, fps: 15}
    await vi.advanceTimersByTimeAsync(2000)
    encoder.timestamp += 2000
    await vi.advanceTimersByTimeAsync(2000)
    source.frames += 60
    encoder.framesEncoded += 30
    encoder.framesSent += 30
    encoder.timestamp += 2000
    await vi.advanceTimersByTimeAsync(2000)
    expect(log.mock.calls.flat().join(' ')).not.toContain('video sender')
    for (let i = 0; i < 3; i++) {
      source.frames += 60
      encoder.framesEncoded += 6
      encoder.framesSent += 6
      encoder.totalEncodeTime += .3
      encoder.timestamp += 2000
      await vi.advanceTimersByTimeAsync(2000)
    }
    expect(log.mock.calls.filter(([, entry]) => entry.includes('video sender'))).toHaveLength(1)
    expect(log.mock.calls.flat().join(' ')).toContain('video/H264 captured=60 encoded=6 sent=6')
    expect(log.mock.calls.flat().join(' ')).not.toContain('reducing video quality')
  } finally { peer.close() }
})

it('responds to sustained slow encoding when Chrome reports no CPU limit', async () => {
  const {peer, log, source, encoder} = recoveryPeer()
  try {
    await peer.publish({source: {id: 'camera', kind: 'camera', label: 'Camera'}, muted: false,
      track: {kind: 'video', enabled: true, getSettings: () => ({height: 720})} as MediaStreamTrack})
    await vi.advanceTimersByTimeAsync(2000)
    for (let i = 0; i < 2; i++) {
      source.frames += 60
      encoder.framesEncoded += 16
      encoder.framesSent += 16
      encoder.totalEncodeTime += .7
      encoder.timestamp += 2000
      await vi.advanceTimersByTimeAsync(2000)
    }
    expect(log.mock.calls.flat().join(' ')).toContain('reducing video quality')
    expect(peer.plan).toEqual({camera: 480, share: 0, fps: 15})
  } finally { peer.close() }
})

it('detects an overloaded encoder even when slow input leaves no frames to drop', async () => {
  const {peer, source, encoder} = recoveryPeer()
  try {
    await peer.publish({source: {id: 'share', kind: 'share', label: 'Film'}, muted: false,
      track: {kind: 'video', enabled: true, getSettings: () => ({height: 1080})} as MediaStreamTrack})
    encoder.mid = '3'
    await vi.advanceTimersByTimeAsync(2000)
    for (let i = 0; i < 2; i++) {
      source.frames += 26
      encoder.framesEncoded += 26
      encoder.framesSent += 26
      encoder.totalEncodeTime += 1.2
      encoder.timestamp += 2000
      await vi.advanceTimersByTimeAsync(2000)
    }
    expect(peer.plan).toEqual({camera: 0, share: 720, fps: 15})
  } finally { peer.close() }
})

it('reduces camera work before reducing a presentation under sustained encoder pressure', async () => {
  const {peer, source, encoder, sender, screen} = recoveryPeer()
  try {
    for (const kind of ['camera', 'share'] as const) {
      await peer.publish({source: {id: kind, kind, label: kind}, muted: false,
        track: {kind: 'video', enabled: true, getSettings: () => ({height: kind === 'camera' ? 720 : 1080})} as MediaStreamTrack})
    }
    encoder.mid = '3'
    await vi.advanceTimersByTimeAsync(2000)
    async function overloaded() {
      source.frames += 60
      encoder.framesEncoded += 16
      encoder.framesSent += 16
      encoder.totalEncodeTime += .7
      encoder.timestamp += 2000
      await vi.advanceTimersByTimeAsync(2000)
    }
    await overloaded()
    await overloaded()
    expect(peer.plan).toEqual({camera: 480, share: 1080, fps: 30})
    expect(sender.setParameters).toHaveBeenLastCalledWith(expect.objectContaining({
      encodings: [expect.objectContaining({maxFramerate: 15})],
    }))
    expect(screen.setParameters).toHaveBeenLastCalledWith(expect.objectContaining({
      encodings: [expect.objectContaining({maxFramerate: 30})],
    }))
    await overloaded()
    await overloaded()
    expect(peer.plan).toEqual({camera: 480, share: 720, fps: 15})
  } finally { peer.close() }
})

it('reduces a moving presentation after recurring input dips without stopping either feed', async () => {
  const {peer, source, encoder, screen} = recoveryPeer()
  try {
    for (const kind of ['camera', 'share'] as const) {
      await peer.publish({source: {id: kind, kind, label: kind}, muted: false,
        track: {kind: 'video', enabled: true, getSettings: () => ({height: kind === 'camera' ? 720 : 1080})} as MediaStreamTrack})
    }
    encoder.mid = '3'
    await vi.advanceTimersByTimeAsync(2000)
    for (const frames of [60, 60, 60, 8, 60, 30, 60, 25]) {
      source.frames += frames
      encoder.framesEncoded += frames
      encoder.framesSent += frames
      encoder.timestamp += 2000
      await vi.advanceTimersByTimeAsync(2000)
    }
    expect(peer.plan).toEqual({camera: 480, share: 720, fps: 24})
    expect(screen.setParameters).toHaveBeenLastCalledWith(expect.objectContaining({
      encodings: [expect.objectContaining({active: true, maxFramerate: 24, scaleResolutionDownBy: 1.5})],
    }))
    await peer.setBandwidth(10_000_000)
    expect(peer.plan).toEqual({camera: 720, share: 1080, fps: 30})
  } finally { peer.close() }
})

it.each([
  {filmTab: true, contentHint: '', preference: 'maintain-framerate', maximum: 3_000_000},
  {filmTab: undefined, contentHint: 'motion', preference: 'maintain-framerate', maximum: 3_000_000},
  {filmTab: undefined, contentHint: 'detail', preference: 'maintain-resolution', maximum: 5_000_000},
])('prioritizes moving shares in automatic mode (filmTab=$filmTab, hint=$contentHint)', async ({
  filmTab, contentHint, preference, maximum,
}) => {
  const {peer, screen} = recoveryPeer()
  const track = {kind: 'video', enabled: true, contentHint, getSettings: () => ({height: 1080})} as MediaStreamTrack
  const expectSender = (degradationPreference: string, maxBitrate: number) => {
    expect(screen.setParameters).toHaveBeenLastCalledWith(expect.objectContaining({
      degradationPreference,
      encodings: [expect.objectContaining({maxBitrate, maxFramerate: 30, scaleResolutionDownBy: 1})],
    }))
  }
  try {
    await peer.publish({source: {id: 'share', kind: 'share', label: 'Film'}, muted: false, track, filmTab})
    expectSender(preference, maximum)
    await peer.setBandwidth(8_000_000)
    expectSender('maintain-resolution', 5_000_000)
    await peer.setBandwidth(null)
    expectSender(preference, maximum)
  } finally { peer.close() }
})

it('keeps the automatic film bitrate per frame steady when lowering 1080p to 24 fps', async () => {
  const {peer, screen} = recoveryPeer()
  vi.spyOn(peer.connection, 'getStats').mockResolvedValue(new Map([
    ['transport', {type: 'transport', selectedCandidatePairId: 'path'}],
    ['path', {type: 'candidate-pair', availableOutgoingBitrate: 4_500_000}],
    ['film', {type: 'outbound-rtp', qualityLimitationReason: 'bandwidth'}],
  ]) as RTCStatsReport)
  try {
    await peer.publish({
      source: {id: 'share', kind: 'share', label: 'Film'}, muted: false, filmTab: true,
      track: {kind: 'video', enabled: true, getSettings: () => ({height: 1080})} as MediaStreamTrack,
    })
    await vi.advanceTimersByTimeAsync(2000)
    expect(peer.plan).toEqual({camera: 0, share: 1080, fps: 24})
    expect(screen.setParameters).toHaveBeenLastCalledWith(expect.objectContaining({
      encodings: [expect.objectContaining({maxBitrate: 2_400_000, maxFramerate: 24})],
    }))
  } finally { peer.close() }
})

it('reacts to severe film congestion before the regular sample and stops checking on removal', async () => {
  const {peer} = recoveryPeer()
  let availableOutgoingBitrate = 1_500_000
  let totalPacketSendDelay = 0
  let packetsSent = 0
  const stats = vi.spyOn(peer.connection, 'getStats').mockImplementation(async () => new Map([
    ['transport', {type: 'transport', selectedCandidatePairId: 'path'}],
    ['path', {type: 'candidate-pair', availableOutgoingBitrate}],
    ['film', {id: 'film', type: 'outbound-rtp', kind: 'video', mid: '3', packetsSent, totalPacketSendDelay}],
  ]) as RTCStatsReport)
  const film: Publication = {
    source: {id: 'share', kind: 'share', label: 'Film'}, muted: false, filmTab: true,
    track: {kind: 'video', enabled: true, getSettings: () => ({height: 1080})} as MediaStreamTrack,
  }
  try {
    await peer.publish(film)
    await vi.advanceTimersByTimeAsync(250)
    packetsSent = 10
    await vi.advanceTimersByTimeAsync(250)
    expect(peer.plan.share).toBe(1080)
    availableOutgoingBitrate = 6_000_000
    packetsSent = 20
    totalPacketSendDelay = 1
    await vi.advanceTimersByTimeAsync(250)
    expect(peer.plan.share).toBe(1080)
    availableOutgoingBitrate = 1_500_000
    packetsSent = 30
    totalPacketSendDelay = 2
    await vi.advanceTimersByTimeAsync(250)
    expect(peer.plan).toEqual({camera: 0, share: 720, fps: 15})
    peer.remove(film)
    await vi.advanceTimersByTimeAsync(500)
    expect(stats).toHaveBeenCalledTimes(4)
  } finally { peer.close() }
})

it('requires fresh film recovery samples after an explicit bandwidth override', async () => {
  const {peer} = recoveryPeer()
  let availableOutgoingBitrate = 800_000
  vi.spyOn(peer.connection, 'getStats').mockImplementation(async () => new Map([
    ['transport', {type: 'transport', selectedCandidatePairId: 'path'}],
    ['path', {type: 'candidate-pair', availableOutgoingBitrate}],
    ['film', {type: 'outbound-rtp', qualityLimitationReason: 'bandwidth'}],
  ]) as RTCStatsReport)
  try {
    await peer.publish({
      source: {id: 'share', kind: 'share', label: 'Film'}, muted: false, filmTab: true,
      track: {kind: 'video', enabled: true, getSettings: () => ({height: 1080})} as MediaStreamTrack,
    })
    await vi.advanceTimersByTimeAsync(2000)
    expect(peer.plan.share).toBe(480)
    availableOutgoingBitrate = 1_900_000
    await vi.advanceTimersByTimeAsync(10_000)
    expect(peer.plan.share).toBe(480)
    await peer.setBandwidth(8_000_000)
    await peer.setBandwidth(null)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(peer.plan.share).toBe(480)
    await vi.advanceTimersByTimeAsync(2000)
    expect(peer.plan.share).toBe(720)
  } finally { peer.close() }
})

it('restarts a stalled screen sender once while live input continues', async () => {
  const {peer, source, encoder, screen} = recoveryPeer()
  const track = {kind: 'video', enabled: true, getSettings: () => ({height: 1080})} as MediaStreamTrack
  const replaceTrack = vi.fn().mockResolvedValue(undefined)
  Object.assign(screen, {track, replaceTrack})
  try {
    await peer.publish({source: {id: 'share', kind: 'share', label: 'Film'}, muted: false, track})
    encoder.mid = '3'
    await vi.advanceTimersByTimeAsync(2000)
    for (let i = 0; i < 6; i++) {
      source.frames += 60
      encoder.timestamp += 2000
      await vi.advanceTimersByTimeAsync(2000)
    }
    expect(replaceTrack.mock.calls).toEqual([[null], [track]])
  } finally { peer.close() }
})

it('keeps negotiated device senders independent and reserves separate slots for screen media', async () => {
  vi.useFakeTimers()
  const slots: {sender: {replaceTrack: ReturnType<typeof vi.fn>}; mid: string}[] = []
  const removeTrack = vi.fn()
  vi.stubGlobal('RTCPeerConnection', class {
    addTransceiver() {
      const sender = {
        replaceTrack: vi.fn().mockResolvedValue(undefined),
        getParameters: () => ({encodings: [{}]}),
        setParameters: vi.fn().mockResolvedValue(undefined),
      }
      const slot = {sender, mid: String(slots.length)}
      slots.push(slot)
      return slot
    }
    getTransceivers() { return slots }
    removeTrack = removeTrack
    close() {}
  })
  vi.stubGlobal('MediaStream', class {
    addTrack() {}
    removeTrack() {}
    getTracks() { return [] }
  })
  const fail = vi.fn()
  const peer = new Peer({identity: 'one', name: 'Alex'}, false, true, () => defaultVideoSettings,
    vi.fn(), vi.fn(), fail)
  const publication = (kind: 'camera' | 'mic' | 'system' | 'share'): Publication => ({
    source: {kind, id: kind, label: kind},
    track: {kind: kind === 'mic' || kind === 'system' ? 'audio' : 'video',
      getSettings: () => ({}), enabled: true} as MediaStreamTrack,
    muted: false,
  })
  try {
    const mic = publication('mic')
    const camera = publication('camera')
    await peer.publish(publication('share'))
    await peer.publish(publication('system'))
    await peer.publish(mic)
    await peer.publish(camera)
    peer.remove(camera)
    const replacement = publication('camera')
    await peer.publish(replacement)
    mic.track.enabled = false
    await peer.refresh()
    mic.track.enabled = true
    await peer.refresh()
    expect(slots).toHaveLength(4)
    expect(slots[0].sender.replaceTrack.mock.calls).toEqual([[camera.track], [null], [replacement.track]])
    expect(slots[1].sender.replaceTrack).toHaveBeenCalledExactlyOnceWith(mic.track)
    expect(removeTrack).not.toHaveBeenCalled()
    expect(fail).not.toHaveBeenCalled()
  } finally {
    peer.close()
  }
})

it('adopts the offered device slots after a simultaneous offer rolls back', async () => {
  vi.useFakeTimers()
  const slots = ['video', 'audio'].map((kind, index) => ({
    mid: String(index),
    direction: 'recvonly',
    receiver: {track: {kind}},
    sender: {
      replaceTrack: vi.fn().mockResolvedValue(undefined),
      getParameters: () => ({encodings: [{}]}),
      setParameters: vi.fn().mockResolvedValue(undefined),
    },
  }))
  const rollback = vi.fn()
  const answer = vi.fn()
  vi.stubGlobal('RTCPeerConnection', class {
    signalingState = 'have-local-offer'
    setLocalDescription(description: RTCSessionDescriptionInit) {
      if (description.type === 'rollback') rollback()
      if (description.type === 'answer') answer(slots.map(slot => slot.direction))
    }
    setRemoteDescription() {}
    getTransceivers() { return slots }
    createAnswer() { return {type: 'answer', sdp: 'v=0'} }
    close() {}
  })
  const fail = vi.fn()
  const peer = new Peer({identity: 'one', name: 'Alex'}, true, true, () => defaultVideoSettings,
    vi.fn(), vi.fn(), fail)
  try {
    peer.signal({description: {type: 'offer', sdp: 'v=0'}})
    await peer.refresh()
    expect(rollback).toHaveBeenCalledOnce()
    expect(answer).toHaveBeenCalledWith(['sendrecv', 'sendrecv'])
    for (const [index, kind] of ['camera', 'mic'].entries()) {
      const track = {kind: slots[index].receiver.track.kind, getSettings: () => ({}), enabled: true} as MediaStreamTrack
      await peer.publish({source: {id: kind, label: kind, kind: kind as 'camera' | 'mic'}, track, muted: false})
      expect(slots[index].sender.replaceTrack).toHaveBeenCalledExactlyOnceWith(track)
    }
    expect(fail).not.toHaveBeenCalled()
  } finally {
    peer.close()
  }
})
