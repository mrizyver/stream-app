import {decodeSource, encodeSource, type Source} from './contracts'
import {bitrate, encoderLoad, planVideo, type VideoPlan, type VideoSettings} from './quality'

export type Participant = {identity: string; name: string}
export type Publication = {source: Source; track: MediaStreamTrack; muted: boolean}
export type RemoteSource = Publication & {receiver: RTCRtpReceiver}
type Metadata = {mid: string; name: string; muted: boolean}
type Signal = {
  description?: RTCSessionDescriptionInit
  candidate?: RTCIceCandidateInit
  sources?: Metadata[]
}

// Labels are local to this launch and carry no participant or room identity.
let peerNumber = 0

// The receiver must request stereo Opus for application audio. Keep microphone
// and application tracks independent even when they share the same connection.
function stereo(sdp: string) {
  return sdp.replace(/^(a=fmtp:\d+ .*useinbandfec=1[^\r\n]*)/gm, line =>
    line.includes('stereo=') ? line : line + ';stereo=1;sprop-stereo=1')
}

export class Peer {
  readonly connection: RTCPeerConnection
  readonly incoming = new Map<string, RemoteSource>()
  private readonly logNumber = ++peerNumber
  private path = ''
  private inbound = new Map<string, {bytes: number; unchanged: number}>()
  private readonly senders = new Map<Publication, RTCRtpSender>()
  private readonly devices: Partial<Record<'camera' | 'mic', RTCRtpSender>> = {}
  private readonly streams = new Map<string, MediaStream>()
  private readonly received = new Map<string, RTCRtpReceiver>()
  private readonly delays = new Map<RTCRtpReceiver, number>()
  private readonly pendingIce: RTCIceCandidateInit[] = []
  private metadata: Metadata[] = []
  private operations = Promise.resolve()
  private ignoredOffer = false
  private closed = false
  private readonly timer: ReturnType<typeof setInterval>
  private estimate = Infinity
  private override: number | null = null
  private samples = 0
  private load = {reduced: false, samples: 0}
  private constrained = 0
  private recovery = 0
  private lastChange = 0
  private lastMetadata = ''
  private disconnectedAt = 0
  private restarts = 0
  plan: VideoPlan = {camera: 0, share: 0, fps: 0}

  constructor(readonly person: Participant, private polite: boolean, local: boolean,
              private settings: () => VideoSettings, private send: (signal: Signal) => void,
              private changed: () => void, private fail: (error: unknown) => void) {
    this.connection = new RTCPeerConnection({
      iceServers: local ? [] : [{urls: 'stun:stun.cloudflare.com:3478'}],
      bundlePolicy: 'max-bundle',
    })
    const pc = this.connection
    // Only the impolite peer reserves empty slots. The answering peer adopts
    // those same transceivers so a simultaneous offer cannot strand a sender.
    if (!polite) {
      this.devices.camera = pc.addTransceiver('video', {direction: 'sendrecv'}).sender
      this.devices.mic = pc.addTransceiver('audio', {direction: 'sendrecv'}).sender
    }
    pc.onicecandidate = event => {
      if (event.candidate && !this.closed) this.send({candidate: event.candidate.toJSON()})
    }
    pc.onnegotiationneeded = () => this.queue(async () => {
      if (pc.signalingState === 'stable') await this.describe('offer')
    })
    pc.ontrack = event => {
      const {mid} = event.transceiver
      if (mid !== null) this.received.set(mid, event.receiver)
      event.track.onended = () => this.receiveSources()
      this.receiveSources()
    }
    pc.onconnectionstatechange = () => {
      if (this.closed) return
      this.log(pc.connectionState)
      if (pc.connectionState === 'connected') {
        this.disconnectedAt = 0
        this.restarts = 0
      } else if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') {
        this.path = ''
        this.inbound.clear()
        this.disconnectedAt ||= performance.now()
      }
      this.changed()
    }
    this.timer = setInterval(() => this.queue(() => this.sample()), 2000)
  }

  private log(detail: string) {
    globalThis.window?.desktop?.logEvent?.('connection', 'peer ' + this.logNumber + ' ' + detail)
  }

  private queue(action: () => Promise<void>) {
    this.operations = this.operations.then(async () => {
      if (!this.closed) await action()
    }).catch(error => {
      if (!this.closed) this.fail(error)
    })
    return this.operations
  }

  private sources() {
    const sources: Metadata[] = []
    const share = [...this.senders.keys()].find(item => item.source.kind === 'share')
    for (const [entry, sender] of this.senders) {
      const mid = this.connection.getTransceivers().find(item => item.sender === sender)?.mid
      if (mid == null) continue
      const paused = (entry.source.kind === 'camera' && !this.plan.camera) ||
        (entry.source.kind === 'share' && !this.plan.share)
      const source = entry.source.kind === 'app' && !entry.source.pair && share
        ? {...entry.source, pair: share.source.id} : entry.source
      sources.push({mid, name: encodeSource(source), muted: paused || !entry.track.enabled})
    }
    return sources
  }

  private async describe(type: 'offer' | 'answer') {
    const pc = this.connection
    const description = type === 'offer' ? await pc.createOffer() : await pc.createAnswer()
    description.sdp = stereo(description.sdp!)
    await pc.setLocalDescription(description)
    const sources = this.sources()
    this.lastMetadata = JSON.stringify(sources)
    // Send candidates only through trickle ICE, including after renegotiation.
    const sdp = description.sdp.replace(/^a=candidate:.*\r?\n/gm, '')
    this.send({description: {type, sdp}, sources})
  }

  signal(data: Signal) {
    if (data.sources && (!Array.isArray(data.sources) || data.sources.length > 64 ||
        data.sources.some(item => typeof item?.mid !== 'string' || typeof item.name !== 'string' ||
          typeof item.muted !== 'boolean'))) return
    if (data.description && (!['offer', 'answer'].includes(data.description.type) ||
        typeof data.description.sdp !== 'string')) return
    if (data.candidate && typeof data.candidate.candidate !== 'string') return
    this.queue(async () => {
      const pc = this.connection
      if (data.description) {
        // All operations are serialized. Only the polite side rolls back a
        // simultaneous offer; the other ignores that offer and its candidates.
        const collision = data.description.type === 'offer' && pc.signalingState !== 'stable'
        this.ignoredOffer = collision && !this.polite
        if (this.ignoredOffer) return
        if (collision) await pc.setLocalDescription({type: 'rollback'})
        if (data.description.type === 'answer' && pc.signalingState !== 'have-local-offer') return
        this.metadata = data.sources ?? []
        await pc.setRemoteDescription(data.description)
        this.receiveSources()
        for (const candidate of this.pendingIce.splice(0)) {
          if (!candidate.usernameFragment || data.description.sdp?.includes('a=ice-ufrag:' + candidate.usernameFragment)) {
            await pc.addIceCandidate(candidate)
          }
        }
        if (data.description.type === 'offer') {
          this.adoptDevices()
          await this.describe('answer')
        }
        await this.applyPlan()
      } else if (data.candidate) {
        if (pc.remoteDescription && !this.ignoredOffer) await pc.addIceCandidate(data.candidate)
        else if (this.pendingIce.length < 128) this.pendingIce.push(data.candidate)
      } else if (data.sources && !this.ignoredOffer) {
        this.metadata = data.sources
        this.receiveSources()
      }
    })
  }

  private adoptDevices() {
    for (const kind of ['camera', 'mic'] as const) {
      if (this.devices[kind]) continue
      const media = kind === 'camera' ? 'video' : 'audio'
      const slot = this.connection.getTransceivers().find(item =>
        item.mid !== null && !item.sender.track && item.direction === 'recvonly' &&
        item.receiver.track.kind === media)
      if (!slot) continue
      slot.direction = 'sendrecv'
      this.devices[kind] = slot.sender
    }
  }

  private receiveSources() {
    if (this.closed) return
    const next = new Map<string, RemoteSource>()
    for (const item of this.metadata) {
      const receiver = this.received.get(item.mid)
      const source = decodeSource(item.name)
      if (!source || !receiver || receiver.track.readyState === 'ended') continue
      if ((receiver.track.kind === 'video') !== ['camera', 'share'].includes(source.kind)) continue
      next.set(source.id, {track: receiver.track, receiver, source, muted: item.muted})
    }
    this.incoming.clear()
    for (const [id, entry] of next) {
      this.incoming.set(id, entry)
      if (entry.source.kind !== 'share') continue
      const paired = [...next.values()].some(other => ['app', 'system'].includes(other.source.kind) &&
        other.source.pair && other.source.pair === entry.source.pair)
      // The audio worklet and local mixer add latency beyond RTP playout.
      // Keep paired tracks on the same MediaStream and compensate only video.
      if (!paired || !this.delays.has(entry.receiver)) this.setDelay(entry.receiver, paired ? 48 : 0)
    }
    this.changed()
  }

  private setDelay(receiver: RTCRtpReceiver, milliseconds: number) {
    if (milliseconds) this.delays.set(receiver, milliseconds)
    else this.delays.delete(receiver)
    if ('jitterBufferTarget' in receiver) receiver.jitterBufferTarget = milliseconds || null
    else if ('playoutDelayHint' in receiver) {
      (receiver as RTCRtpReceiver & {playoutDelayHint: number}).playoutDelayHint = milliseconds / 1000
    }
  }

  private align(stats: RTCStatsReport) {
    const timestamps = new Map<string, number>()
    stats.forEach(report => {
      if (report.type === 'inbound-rtp' && report.estimatedPlayoutTimestamp > 0) {
        timestamps.set(report.mid, report.estimatedPlayoutTimestamp)
      }
    })
    const time = (entry: RemoteSource) => {
      const mid = this.connection.getTransceivers().find(item => item.receiver === entry.receiver)?.mid
      return mid ? timestamps.get(mid) : undefined
    }
    for (const video of this.incoming.values()) {
      const delay = this.delays.get(video.receiver)
      if (!delay || video.muted) continue
      const audio = [...this.incoming.values()].find(item => ['app', 'system'].includes(item.source.kind) &&
        !item.muted && item.source.pair === video.source.pair)
      if (!audio) continue
      const sound = time(audio)
      const picture = time(video)
      if (!sound || !picture) continue
      // Both RTP clocks refer to the same media timeline. Correct slowly
      // to avoid chasing individual frame intervals or abrupt network jitter.
      const drift = picture - sound
      if (Math.abs(drift) < 35 || Math.abs(drift) > 500) continue
      const correction = Math.max(-20, Math.min(20, drift / 2))
      this.setDelay(video.receiver, Math.max(12, Math.min(160, delay + correction)))
    }
  }

  private group(entry: Publication) {
    // Sharing a screen and choosing audio independently must work in either
    // order, and stopping the screen must leave independent app audio live.
    return ['share', 'app', 'system'].includes(entry.source.kind) ? 'presentation' : entry.source.id
  }

  publish(entry: Publication) {
    const kind = entry.source.kind
    if (kind === 'camera' || kind === 'mic') {
      const sender = this.devices[kind]
      if (!sender) {
        // A live device can arrive before the first offer, or from a peer
        // without reserved slots. addTrack permits matching an incoming offer.
        const active = this.connection.addTrack(entry.track)
        this.devices[kind] = active
        this.senders.set(entry, active)
        return this.refresh()
      }
      if (![...this.senders.values()].includes(sender)) {
        this.senders.set(entry, sender)
        return this.queue(async () => {
          if (this.senders.get(entry) !== sender) return
          await sender.replaceTrack(entry.track)
          await this.applyPlan()
        })
      }
    }
    const group = this.group(entry)
    let stream = this.streams.get(group)
    if (!stream) {
      stream = new MediaStream()
      this.streams.set(group, stream)
    }
    stream.addTrack(entry.track)
    // addTrack can reuse an empty device slot before its first negotiation.
    const sender = this.connection.addTransceiver(entry.track, {streams: [stream]}).sender
    this.senders.set(entry, sender)
    return this.refresh()
  }

  remove(entry: Publication) {
    const sender = this.senders.get(entry)
    if (!sender || this.closed) return
    this.senders.delete(entry)
    if (sender === this.devices.camera || sender === this.devices.mic) {
      void this.queue(async () => {
        await sender.replaceTrack(null)
        await this.applyPlan()
      })
      return
    }
    this.connection.removeTrack(sender)
    const group = this.group(entry)
    const stream = this.streams.get(group)
    stream?.removeTrack(entry.track)
    if (!stream?.getTracks().length) this.streams.delete(group)
    void this.refresh()
  }

  refresh() {
    return this.queue(() => this.applyPlan())
  }

  setBandwidth(value: number | null) {
    this.override = value
    return this.refresh()
  }

  private async applyPlan() {
    const entries = [...this.senders.keys()]
    const settings = this.settings()
    const sharing = entries.some(entry => entry.source.kind === 'share')
    const camera = entries.some(entry => entry.source.kind === 'camera')
    const audio = entries.filter(entry => entry.track.kind === 'audio').length
    const plan = planVideo(settings, sharing, camera, audio, this.override ?? this.estimate, this.load.reduced)
    const changed = JSON.stringify(plan) !== JSON.stringify(this.plan)
    for (const [entry, sender] of this.senders) {
      if (this.closed || this.senders.get(entry) !== sender) continue
      const parameters = sender.getParameters()
      const encoding = parameters.encodings[0]
      if (!encoding) continue
      const screen = entry.source.kind === 'share'
      const height = screen ? plan.share : plan.camera
      const sound = entry.track.kind === 'audio'
      const priority = sound ? 'high' : screen ? 'medium' : 'low'
      const active = sound || height > 0
      const maximum = sound ? (entry.source.kind === 'mic' ? 64_000 : 128_000) :
        bitrate(height || 480, plan.fps || 15, screen)
      const actual = entry.track.getSettings().height ?? (screen ? settings.share : settings.camera)
      const scale = height ? Math.max(1, actual / height) : 1
      if (encoding.active === active && encoding.maxBitrate === maximum && encoding.priority === priority &&
          (sound || (encoding.scaleResolutionDownBy === scale && encoding.maxFramerate === (plan.fps || 15)))) continue
      Object.assign(encoding, {priority, active, maxBitrate: maximum})
      if (!sound) {
        encoding.maxFramerate = plan.fps || 15
        encoding.scaleResolutionDownBy = scale
        parameters.degradationPreference = 'maintain-resolution'
      }
      try {
        await sender.setParameters(parameters)
      } catch (error) {
        if (!this.closed && this.senders.get(entry) === sender) throw error
      }
    }
    this.plan = plan
    const sources = this.sources()
    const metadata = JSON.stringify(sources)
    if (metadata !== this.lastMetadata) {
      this.lastMetadata = metadata
      this.send({sources})
    }
    if (changed) this.changed()
  }

  private diagnose(stats: RTCStatsReport) {
    const next = new Map<string, {bytes: number; unchanged: number}>()
    stats.forEach(report => {
      if (report.type === 'transport' && report.selectedCandidatePairId) {
        const pair = stats.get(report.selectedCandidatePairId)
        if (!pair) return
        const local = stats.get(pair.localCandidateId)
        const remote = stats.get(pair.remoteCandidateId)
        const path = [local?.candidateType, remote?.candidateType, local?.protocol].map(value =>
          ['host', 'srflx', 'prflx', 'relay', 'udp', 'tcp'].includes(value) ? value : 'unknown').join(' ')
        if (path !== this.path) {
          this.path = path
          this.log('ICE path ' + path)
        }
      }
      if (report.type !== 'inbound-rtp' || typeof report.bytesReceived !== 'number') return
      const receiver = this.received.get(report.mid)
      const entry = [...this.incoming.values()].find(item => item.receiver === receiver)
      if (!entry || entry.muted) return
      const previous = this.inbound.get(report.id)
      const bytes = report.bytesReceived
      // Only flag a previously flowing, active track after three unchanged samples.
      const unchanged = previous && bytes > 0 && bytes === previous.bytes ? previous.unchanged + 1 : 0
      if (unchanged === 3) this.log(entry.source.kind + ' inbound RTP unchanged for three samples')
      if (previous && previous.unchanged >= 3 && bytes > previous.bytes) {
        this.log(entry.source.kind + ' inbound RTP resumed')
      }
      next.set(report.id, {bytes, unchanged})
    })
    this.inbound = next
  }

  private async sample() {
    const pc = this.connection
    if (this.disconnectedAt && performance.now() - this.disconnectedAt > 4000) {
      if (this.restarts++ === 0) {
        this.log('ICE restart')
        pc.restartIce()
      } else if (this.restarts === 4) this.fail(Error('Direct connection failed. Try another network.'))
    }
    if (pc.connectionState !== 'connected') return
    const stats = await pc.getStats()
    this.diagnose(stats)
    this.align(stats)
    if (this.override !== null || !this.settings().adaptive) return
    let available: number | undefined
    let limited = false
    let cpuLimited = false
    stats.forEach(report => {
      if (report.type === 'transport' && report.selectedCandidatePairId) {
        available = stats.get(report.selectedCandidatePairId)?.availableOutgoingBitrate
      }
      if (report.type === 'outbound-rtp' && report.qualityLimitationReason === 'bandwidth') limited = true
      if (report.type === 'outbound-rtp' && report.qualityLimitationReason === 'cpu') cpuLimited = true
    })
    if (!this.senders.size) return
    const reduced = this.load.reduced
    this.load = encoderLoad(this.load, cpuLimited)
    if (reduced !== this.load.reduced) {
      this.log(reduced ? 'encoder CPU recovered' : 'encoder CPU limited, reducing video quality')
      await this.applyPlan()
    }
    if (available === undefined) return
    // Allow congestion control to ramp up. Require sustained improvement
    // before restoring video, and probe periodically after a full pause.
    if (++this.samples < 3 && !limited) return
    const now = performance.now()
    const target = this.plan.share ? bitrate(this.plan.share, this.plan.fps, true) : 0
    const camera = this.plan.camera ? bitrate(this.plan.camera, this.plan.fps, false) : 0
    // Chromium can report "none" while its congestion controller is
    // throttling the sender. Check the selected path's estimate too.
    const low = available < (target + camera) * 0.8
    this.constrained = low ? this.constrained + 1 : 0
    this.recovery = available > this.estimate * 1.15 ? this.recovery + 1 : 0
    if (available < this.estimate && (limited || this.constrained >= 2)) {
      this.estimate = available
      this.recovery = 0
      this.lastChange = now
    } else if (this.recovery >= 3) {
      this.estimate = available
      this.recovery = 0
      this.lastChange = now
    } else if (Number.isFinite(this.estimate) && !limited && !low && now - this.lastChange > 15000) {
      this.estimate = Infinity
      this.lastChange = now
    }
    await this.applyPlan()
  }

  close() {
    this.closed = true
    clearInterval(this.timer)
    this.connection.close()
    this.incoming.clear()
    this.senders.clear()
    this.streams.clear()
  }
}
