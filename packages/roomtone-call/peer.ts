import {decodeSource, encodeSource, type Source} from './contracts'
import {bitrate, encoderLoad, planVideo, screenLoad, updateBandwidth, type ScreenLoad, type VideoPlan, type VideoSettings} from './quality'

export type Participant = {identity: string; name: string}
export type Publication = {source: Source; track: MediaStreamTrack; muted: boolean; filmTab?: boolean}
export type RemoteSource = Publication & {receiver: RTCRtpReceiver}
type Metadata = {mid: string; name: string; muted: boolean; playback?: Source['playback']}
type InboundSample = {bytes: number; frames: number; freezes: number; freezeMs: number; unchanged: number; timestamp: number}
type EncoderSample = {captured: number; encoded: number; sent: number; time: number; timestamp: number;
  packets: number; sendDelay: number}
type Signal = {
  description?: RTCSessionDescriptionInit
  candidate?: RTCIceCandidateInit
  sources?: Metadata[]
}

// Labels are local to this launch and carry no participant or room identity.
let peerNumber = 0

// Probe once per renderer, in parallel with room setup. H.264 can be much
// faster on a hardware encoder, but the software fallback may drop more
// frames than VP8. Probe the actual WebRTC profiles, not just the MIME type.
let preferredScreenCodecs: RTCRtpCodec[] | undefined
let probingScreenCodecs = false
async function probeScreenCodecs() {
  if (probingScreenCodecs || !globalThis.navigator?.mediaCapabilities || !globalThis.RTCRtpSender) return
  probingScreenCodecs = true
  const codecs = RTCRtpSender.getCapabilities('video')?.codecs
  if (!codecs) return
  const profiles = codecs.filter(codec => codec.mimeType === 'video/H264' && codec.sdpFmtpLine)
  const results = await Promise.all(profiles.map(async codec => {
    try {
      const {supported, smooth, powerEfficient} = await navigator.mediaCapabilities.encodingInfo({
        type: 'webrtc', video: {contentType: codec.mimeType + ';' + codec.sdpFmtpLine,
          width: 1920, height: 1080, bitrate: 5000000, framerate: 30},
      })
      return supported && smooth && powerEfficient
    } catch { return false }
  }))
  const accelerated = profiles.filter((_, index) => results[index])
  if (accelerated.length) preferredScreenCodecs = [...accelerated, ...codecs.filter(codec => !accelerated.includes(codec))]
}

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
  private inbound = new Map<string, InboundSample>()
  private readonly encoders = new Map<string, EncoderSample>()
  private readonly stalledEncoders = new Map<string, number>()
  private readonly restartedEncoders = new Set<RTCRtpSender>()
  private readonly diagnostics = new Map<string, {at: number; suppressed: number}>()
  private link = ''
  private frameCheck?: ReturnType<typeof setTimeout>
  private filmCheck?: ReturnType<typeof setTimeout>
  private readonly senders = new Map<Publication, RTCRtpSender>()
  private readonly devices: Partial<Record<'camera' | 'mic', RTCRtpSender>> = {}
  private readonly streams = new Map<string, MediaStream>()
  private readonly received = new Map<string, RTCRtpReceiver>()
  private readonly delays = new Map<RTCRtpReceiver, number>()
  private buffers = new Map<string, {emitted: number; delay: number}>()
  private readonly pendingIce: RTCIceCandidateInit[] = []
  private metadata: Metadata[] = []
  private operations = Promise.resolve()
  private ignoredOffer = false
  private closed = false
  private readonly timer: ReturnType<typeof setInterval>
  private bandwidth = {estimate: Infinity, constrained: 0, recovery: 0}
  private override: number | null = null
  private samples = 0
  private lastPlan = ''
  private load = {reduced: false, samples: 0}
  private cameraLoad = {reduced: false, samples: 0}
  private screenLoad: ScreenLoad = {reduced: false, samples: []}
  private lastMetadata = ''
  private disconnectedAt = 0
  private restarts = 0
  private lastMediaRestart = -Infinity
  plan: VideoPlan = {camera: 0, share: 0, fps: 0}

  constructor(readonly person: Participant, private polite: boolean, local: boolean,
              private settings: () => VideoSettings, private send: (signal: Signal) => void,
              private changed: () => void, private fail: (error: unknown) => void,
              private rebuild?: () => void, public recoveryStart?: number,
              private reportConnection?: (detail: string) => void) {
    this.connection = new RTCPeerConnection({
      iceServers: local ? [] : [{urls: 'stun:stun.cloudflare.com:3478'}],
      bundlePolicy: 'max-bundle',
    })
    const pc = this.connection
    void probeScreenCodecs()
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
        if (this.recoveryStart !== undefined) {
          this.log('transport restored after ' + Math.round(performance.now() - this.recoveryStart) + ' ms')
          this.checkFirstFrame()
        }
        this.disconnectedAt = 0
        this.restarts = 0
      } else if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') {
        this.path = ''
        clearTimeout(this.frameCheck)
        this.disconnectedAt ||= performance.now()
        this.recoveryStart ??= this.disconnectedAt
      }
      this.changed()
    }
    this.timer = setInterval(() => this.queue(() => this.sample()), 2000)
  }

  private log(detail: string) {
    this.report('peer ' + this.logNumber + ' ' + detail)
  }

  protected report(detail: string) {
    this.reportConnection?.(detail)
  }

  get healthy() {
    return this.connection.connectionState === 'connected' && this.connection.signalingState === 'stable'
  }

  private event(kind: string, detail: string) {
    const now = performance.now()
    const previous = this.diagnostics.get(kind)
    if (previous && now - previous.at < 30000) {
      previous.suppressed++
      return
    }
    this.log(detail + (previous?.suppressed ? ' repeated=' + previous.suppressed : ''))
    this.diagnostics.set(kind, {at: now, suppressed: 0})
  }

  // Only poll during recovery. Use the decoder counter, not a loaded video
  // element or the ICE state, to confirm that pictures are flowing again.
  private checkFirstFrame() {
    const start = this.recoveryStart
    if (start === undefined) return
    const connected = performance.now()
    const baseline = this.inbound
    const check = async () => {
      if (this.closed || this.connection.connectionState !== 'connected' || this.recoveryStart !== start) return
      const stats = await this.connection.getStats().catch(() => undefined)
      if (this.closed || this.recoveryStart !== start || this.connection.connectionState !== 'connected') return
      const frame = stats && [...stats.values()].find(r => r.type === 'inbound-rtp' && r.kind === 'video' &&
        r.framesDecoded > (baseline.get(r.id)?.frames ?? 0))
      if (frame) {
        this.log('first decoded video after ' + Math.round(performance.now() - start) + ' ms')
      } else if (performance.now() - connected < 10000) {
        this.frameCheck = setTimeout(check, 200)
        return
      } else if ([...this.incoming.values()].some(entry => entry.track.kind === 'video' && !entry.muted)) {
        this.log('no decoded video within 10 seconds of transport recovery')
      }
      this.recoveryStart = undefined
    }
    void check()
  }

  private queue(action: () => Promise<void>, publication = false) {
    const operation = this.operations.then(async () => {
      if (!this.closed) await action()
    })
    // Keep the signaling queue usable after a failed operation, while
    // allowing the publisher to roll back a rejected track replacement.
    this.operations = operation.catch(error => {
      if (!this.closed) this.fail(error)
    })
    return publication ? operation : this.operations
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
      sources.push({mid, name: encodeSource(source), muted: paused || !entry.track.enabled,
        playback: source.kind === 'share' ? source.playback : undefined})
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
      if (source.kind === 'share' && item.playback && ['web', 'desktop', 'permission', 'unavailable'].includes(item.playback)) {
        source.playback = item.playback
      }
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
      if (paired !== this.delays.has(entry.receiver)) this.setDelay(entry.receiver, paired ? 48 : 0)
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
    const buffers = new Map<string, {emitted: number; delay: number}>()
    const recent = new Map<string, number>()
    stats.forEach(report => {
      if (report.type !== 'inbound-rtp') return
      if (report.estimatedPlayoutTimestamp > 0) timestamps.set(report.mid, report.estimatedPlayoutTimestamp)
      const {mid, jitterBufferDelay: delay, jitterBufferEmittedCount: emitted} = report
      if (!Number.isFinite(delay) || !Number.isFinite(emitted)) return
      const previous = this.buffers.get(report.id)
      buffers.set(report.id, {emitted, delay})
      if (previous && emitted > previous.emitted && delay >= previous.delay) {
        recent.set(mid, (delay - previous.delay) * 1000 / (emitted - previous.emitted))
      }
    })
    this.buffers = buffers
    const slots = this.connection.getTransceivers()
    const mid = (entry: RemoteSource) => slots.find(item => item.receiver === entry.receiver)?.mid ?? ''
    for (const video of this.incoming.values()) {
      const delay = this.delays.get(video.receiver)
      if (!delay || video.muted) continue
      const audio = [...this.incoming.values()].find(item => ['app', 'system'].includes(item.source.kind) &&
        !item.muted && item.source.pair === video.source.pair)
      if (!audio) continue
      const sound = timestamps.get(mid(audio))
      const picture = timestamps.get(mid(video))
      const audioBuffer = recent.get(mid(audio))
      const videoBuffer = recent.get(mid(video))
      // A paired stream can increase both buffers together. The mixer
      // allowance is a baseline, not a new delay to add every two seconds.
      // Set an absolute target from recent differential buffering, releasing
      // excess delay on a recovered link even if both clocks are still late.
      if (audioBuffer !== undefined && videoBuffer !== undefined) {
        const target = Math.max(12, Math.min(160, 48 + audioBuffer - videoBuffer))
        if (Math.abs(target - delay) > 15) {
          const correction = Math.max(-35, Math.min(35, target - delay))
          this.setDelay(video.receiver, Math.round(delay + correction))
        }
        continue
      }
      // Older receivers can expose only the estimated playout timestamps.
      if (!sound || !picture) continue
      const drift = picture - sound
      if (Math.abs(drift) > 500) continue
      // Both clients can retain a large requested delay after a slow path
      // recovers. Release excess delay once video is no longer ahead.
      if (Math.abs(drift) < 35) {
        if (delay > 48 && drift < 0) {
          this.setDelay(video.receiver, Math.max(48, delay - 10))
        }
        continue
      }
      const correction = Math.max(-20, Math.min(20, drift / 2))
      this.setDelay(video.receiver, Math.max(12, Math.min(160, delay + correction)))
    }
  }

  private motion(entry: Publication) {
    return entry.source.kind === 'share' && (entry.filmTab || entry.track.contentHint === 'motion')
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
        }, true)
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
    const transceiver = this.connection.addTransceiver(entry.track, {streams: [stream]})
    // Adaptive motion needs smooth changes in frame size and rate. Let
    // the browser negotiate its normal codec for adaptive and recovery paths.
    if (kind === 'share' && !(entry.filmTab && this.settings().adaptive) && this.recoveryStart === undefined &&
        preferredScreenCodecs && transceiver.setCodecPreferences) {
      try {
        transceiver.setCodecPreferences(preferredScreenCodecs)
      } catch {
        this.log('screen codec preference unavailable, using default negotiation')
      }
    }
    const sender = transceiver.sender
    this.senders.set(entry, sender)
    return this.refresh()
  }

  remove(entry: Publication) {
    const sender = this.senders.get(entry)
    if (!sender || this.closed) return
    this.senders.delete(entry)
    this.restartedEncoders.delete(sender)
    if (sender === this.devices.camera || sender === this.devices.mic) {
      return this.queue(async () => {
        await sender.replaceTrack(null)
        await this.applyPlan()
      })
    }
    this.connection.removeTrack(sender)
    const group = this.group(entry)
    const stream = this.streams.get(group)
    stream?.removeTrack(entry.track)
    if (!stream?.getTracks().length) this.streams.delete(group)
    return this.refresh()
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
    const sourcesKey = [
      sharing, camera, audio, settings.camera, settings.share, settings.fps, settings.adaptive, this.override,
    ].join('/')
    if (this.lastPlan !== sourcesKey) {
      this.lastPlan = sourcesKey
      this.bandwidth = {estimate: this.bandwidth.estimate, constrained: 0, recovery: 0}
      this.screenLoad = {reduced: false, samples: []}
    }
    if (this.override !== null) this.screenLoad = {reduced: false, samples: []}
    if (!sharing || !camera || !settings.adaptive || this.override !== null) {
      this.cameraLoad = {reduced: false, samples: 0}
    }
    const plan = planVideo(this.effectiveSettings(settings), sharing, camera, audio,
      this.override ?? this.bandwidth.estimate, this.load.reduced)
    if ((this.cameraLoad.reduced || this.screenLoad.reduced) && plan.camera) plan.camera = Math.min(plan.camera, 480)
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
      const fps = (this.cameraLoad.reduced || this.screenLoad.reduced || height === 180) && !screen
        ? Math.min(plan.fps || 15, height === 180 ? 5 : 15) : plan.fps || 15
      let maximum = sound ? (entry.source.kind === 'mic' ? 64_000 : 128_000) :
        bitrate(height || 480, fps, screen)
      // Leave room for keyframes and audio when the sender is already
      // accumulating packets. A smaller frame alone can still burst at
      // the previous rate when the available uplink falls abruptly.
      const adaptiveScreen = screen && settings.adaptive && this.override === null
      const motion = adaptiveScreen && this.motion(entry)
      // Keep the film budget proportional to frame rate. A fixed ceiling
      // at 24 fps would allow larger bursts precisely when the link is slower.
      if (motion && height === 1080) maximum = Math.min(3_000_000, Math.round(maximum * .6))
      if (adaptiveScreen && height === 720) maximum = Math.min(maximum, 1_000_000)
      const actual = entry.track.getSettings().height ?? (screen ? settings.share : settings.camera)
      const scale = height ? Math.max(1, actual / height) : 1
      // Let the encoder reduce detail rather than discard moving frames
      // while the per-viewer policy catches up.
      const preference = motion ? 'maintain-framerate' : 'maintain-resolution'
      if (encoding.active === active && encoding.maxBitrate === maximum && encoding.priority === priority &&
          (sound || (encoding.scaleResolutionDownBy === scale && encoding.maxFramerate === fps &&
            parameters.degradationPreference === preference))) continue
      Object.assign(encoding, {priority, active, maxBitrate: maximum})
      if (!sound) {
        encoding.maxFramerate = fps
        encoding.scaleResolutionDownBy = scale
        parameters.degradationPreference = preference
      }
      try {
        await sender.setParameters(parameters)
      } catch (error) {
        if (!this.closed && this.senders.get(entry) === sender) throw error
      }
    }
    if (changed && (camera || sharing)) {
      const quality = 'video camera=' + plan.camera + ' share=' + plan.share + ' fps=' + plan.fps
      const paused = (camera && !plan.camera) || (sharing && !plan.share)
      const restored = (camera && !this.plan.camera && !!plan.camera) || (sharing && !this.plan.share && !!plan.share)
      this.event(paused ? 'paused' : restored ? 'restored' : 'quality',
        quality + (paused ? ' paused' : restored ? ' active' : '') + this.link)
    }
    this.plan = plan
    if (!settings.adaptive || this.override !== null || plan.share < 720 || !entries.some(entry => this.motion(entry))) {
      clearTimeout(this.filmCheck)
      this.filmCheck = undefined
    } else if (!this.filmCheck) {
      this.watchFilm()
    }
    const sources = this.sources()
    const metadata = JSON.stringify(sources)
    if (metadata !== this.lastMetadata) {
      this.lastMetadata = metadata
      this.send({sources})
    }
    if (changed) this.changed()
  }

  // A sudden loss of uplink can fill the packet queue before the regular
  // two-second sample. Check high-resolution tab and desktop motion shares.
  // Leave recovery, CPU checks and playback alignment on their normal clock.
  private watchFilm(previous?: RTCOutboundRtpStreamStats) {
    const timer = setTimeout(() => this.queue(async () => {
      if (this.filmCheck !== timer) return
      let video: RTCOutboundRtpStreamStats | undefined
      if (this.connection.connectionState === 'connected') {
        const stats = await this.connection.getStats()
        const film = [...this.senders].find(([entry]) => this.motion(entry))
        const mid = this.connection.getTransceivers().find(item => item.sender === film?.[1])?.mid
        const reports = [...stats.values()]
        const transport = reports.find(item => item.type === 'transport' && item.selectedCandidatePairId)
        const available = stats.get(transport?.selectedCandidatePairId)?.availableOutgoingBitrate
        video = reports.find(item => item.type === 'outbound-rtp' && item.mid === mid && item.kind === 'video')
        if (video && previous && video.id === previous.id && this.override === null && this.settings().adaptive) {
          const packets = (video.packetsSent ?? 0) - (previous.packetsSent ?? 0)
          const delay = (video.totalPacketSendDelay ?? 0) - (previous.totalPacketSendDelay ?? 0)
          const budget = bitrate(this.plan.share, this.plan.fps, true)
          // A brief bitrate dip on an empty queue is common even on a fast path.
          if (packets > 0 && delay / packets >= .05 && available > 0 && available < budget / 2) {
            this.bandwidth = {estimate: available, constrained: 0, recovery: 0}
            await this.applyPlan()
          }
        }
      }
      if (!this.closed && this.filmCheck === timer) this.watchFilm(video)
    }), 250)
    this.filmCheck = timer
  }

  private effectiveSettings(settings: VideoSettings): VideoSettings {
    if (!this.screenLoad.reduced) return settings
    return {...settings, camera: 480, share: settings.share === 1080 ? 720 : settings.share,
      fps: settings.fps > 24 ? 24 : settings.fps}
  }

  private diagnose(stats: RTCStatsReport) {
    const next = new Map<string, InboundSample>()
    let encoderOverrun = false
    let stalledAudio = false
    let stalledVideo = false
    stats.forEach(report => {
      if (report.type === 'outbound-rtp' && report.kind === 'video' && this.diagnoseEncoder(stats, report)) {
        encoderOverrun = true
      }
      if (report.type === 'transport' && report.selectedCandidatePairId) {
        const pair = stats.get(report.selectedCandidatePairId)
        if (!pair) return
        this.link = ' availableKbps=' + Math.round((pair.availableOutgoingBitrate ?? 0) / 1000) +
          ' rttMs=' + Math.round((pair.currentRoundTripTime ?? 0) * 1000)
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
      const frames = report.framesDecoded ?? 0
      const freezes = report.freezeCount ?? 0
      const freezeMs = Math.round((report.totalFreezesDuration ?? 0) * 1000)
      const kind = entry.source.kind
      // Only flag a previously flowing, active track after three unchanged samples.
      const unchanged = previous && bytes > 0 && bytes === previous.bytes ? previous.unchanged + 1 : 0
      if (unchanged >= 2 && previous && report.timestamp > previous.timestamp) {
        if (entry.track.kind === 'audio') stalledAudio = true
        else stalledVideo = true
      }
      if (unchanged === 3) this.event(kind + ' stalled', kind + ' inbound RTP unchanged for three samples' + this.link)
      if (previous && previous.unchanged >= 3 && bytes > previous.bytes) {
        this.event(kind + ' resumed', kind + ' inbound RTP resumed')
      }
      if (previous && freezes > previous.freezes) {
        const elapsed = Math.max(1, report.timestamp - previous.timestamp)
        this.event(kind + ' freeze', kind + ' video freeze count=' + (freezes - previous.freezes) +
          ' durationMs=' + (freezeMs - previous.freezeMs) +
          ' decodedFps=' + Math.round((frames - previous.frames) * 1000 / elapsed) +
          ' receivedKbps=' + Math.round((bytes - previous.bytes) * 8 / elapsed) +
          ' lostPackets=' + (report.packetsLost ?? 0) + this.link)
      }
      next.set(report.id, {bytes, frames, freezes, freezeMs, unchanged, timestamp: report.timestamp})
    })
    this.inbound = next
    // A connected ICE pair can stop delivering media. Require previously
    // flowing audio and video to stall together for two complete intervals.
    // A static screen, muted input or short dropout must not renegotiate.
    if (stalledAudio && stalledVideo && next.size === [...this.incoming.values()].filter(item => !item.muted).length &&
        [...next.values()].every(item => item.unchanged >= 2) && this.healthy &&
        performance.now() - this.lastMediaRestart >= 30000) {
      this.lastMediaRestart = performance.now()
      this.log('all inbound media stalled while connected, requesting ICE restart' + this.link)
      this.connection.restartIce()
    }
    return encoderOverrun
  }

  private diagnoseEncoder(stats: RTCStatsReport, report: RTCOutboundRtpStreamStats) {
    const source = stats.get(report.mediaSourceId ?? '')
    if (!source || typeof source.frames !== 'number' || report.framesEncoded === undefined ||
        report.framesSent === undefined || report.totalEncodeTime === undefined) return
    const sample = {captured: source.frames, encoded: report.framesEncoded, sent: report.framesSent,
      time: report.totalEncodeTime, timestamp: report.timestamp,
      packets: report.packetsSent ?? 0, sendDelay: report.totalPacketSendDelay ?? 0}
    const previous = this.encoders.get(report.id)
    this.encoders.set(report.id, sample)
    if (!previous || !this.plan.fps || report.active === false) return
    const elapsed = (sample.timestamp - previous.timestamp) / 1000
    const captured = sample.captured - previous.captured
    const encoded = sample.encoded - previous.encoded
    const sent = sample.sent - previous.sent
    // An idle desktop can legitimately produce no new frames. Compare actual
    // camera/screen input with the configured sender cap before flagging gaps.
    const sender = this.connection.getTransceivers().find(item => item.mid === report.mid)?.sender
    const fps = sender?.getParameters().encodings[0]?.maxFramerate ?? this.plan.fps
    const expected = Math.min(captured, elapsed * fps)
    if (elapsed <= 0 || captured < 0 || encoded < 0 || sent < 0) return
    const screen = [...this.senders].some(([entry, output]) => output === sender && entry.source.kind === 'share')
    if (screen && sender && captured > 0 && encoded === 0 && report.qualityLimitationReason !== 'bandwidth') {
      this.stalledEncoders.set(report.id, (this.stalledEncoders.get(report.id) ?? 0) + 1)
      if (this.stalledEncoders.get(report.id) === 2 && !this.restartedEncoders.has(sender)) {
        this.restartedEncoders.add(sender)
        this.log('screen encoder stopped with live input, restarting sender')
        void this.queue(async () => {
          const track = sender.track
          if (!track || !this.plan.share) return
          await sender.replaceTrack(null)
          if (this.closed || ![...this.senders.values()].includes(sender)) return
          try {
            await sender.replaceTrack(track)
          } catch (error) {
            if (this.closed || ![...this.senders.values()].includes(sender)) return
            if (this.rebuild) this.rebuild()
            else throw error
          }
        })
      }
    } else this.stalledEncoders.delete(report.id)
    if (screen && this.settings().adaptive && this.override === null && report.qualityLimitationReason !== 'bandwidth') {
      const packets = sample.packets - previous.packets
      const queueMs = packets > 0 ? 1000 * (sample.sendDelay - previous.sendDelay) / packets : 0
      const fraction = Math.min(captured, sent) / (elapsed * fps)
      // The encoder can keep up while packets wait several frame intervals
      // for transmission. Reduce the workload before receiver playback stalls.
      this.screenLoad = screenLoad(this.screenLoad, fraction, queueMs)
    }
    if (expected < 10) return
    const mean = Math.round(1000 * (sample.time - previous.time) / Math.max(1, encoded))
    // On a busy renderer the capture clock itself slows. An encoder can
    // process every supplied frame and still exceed the requested budget.
    // Require motion and actual encoding pressure before reducing quality.
    const overloaded = encoded > 0 && mean * fps >= 800 &&
      (encoded < expected * .7 || (screen && sent < elapsed * fps * .7)) &&
      report.qualityLimitationReason !== 'bandwidth'
    if (sent >= expected * .7 && !overloaded) return
    const codec = stats.get(report.codecId ?? '')?.mimeType
    const name = ['video/H264', 'video/VP8', 'video/VP9', 'video/AV1'].includes(codec) ? codec : 'unknown'
    this.event('encoder ' + report.mid, 'video sender ' + name + ' captured=' + captured +
      ' encoded=' + encoded + ' sent=' + sent + ' elapsedMs=' + Math.round(elapsed * 1000) +
      ' encodeMs=' + mean + this.link)
    // Chromium can report "none" during severe frame loss. Treat slow
    // encoding as CPU pressure only when input is moving and the encoder
    // itself misses its frame budget, excluding pacing and network delays.
    return overloaded
  }

  private async sample() {
    const pc = this.connection
    if (this.disconnectedAt) {
      const elapsed = performance.now() - this.disconnectedAt
      if (this.restarts < 2 && elapsed >= 4000 + this.restarts * 8000) {
        this.log('ICE restart attempt=' + ++this.restarts)
        pc.restartIce()
      } else if (elapsed >= 20000) {
        this.disconnectedAt = 0
        if (this.rebuild) this.rebuild()
        else this.fail(Error('Direct connection failed. Try another network.'))
      }
    }
    if (pc.connectionState !== 'connected') return
    const stats = await pc.getStats()
    const screenReduced = this.screenLoad.reduced
    const encoderOverrun = this.diagnose(stats)
    this.align(stats)
    if (this.override !== null || !this.settings().adaptive) return
    let available: number | undefined
    let limited = false
    let cpuLimited = encoderOverrun
    stats.forEach(report => {
      if (report.type === 'transport' && report.selectedCandidatePairId) {
        available = stats.get(report.selectedCandidatePairId)?.availableOutgoingBitrate
      }
      if (report.type === 'outbound-rtp' && report.qualityLimitationReason === 'bandwidth') limited = true
      if (report.type === 'outbound-rtp' && report.qualityLimitationReason === 'cpu') cpuLimited = true
    })
    if (!this.senders.size) return
    // Shed camera work first. Only reduce the presentation if the encoder
    // remains overloaded after two further samples at the lower camera cap.
    const cameraReduced = this.cameraLoad.reduced
    const shared = this.plan.camera > 0 && this.plan.share > 0
    this.cameraLoad = encoderLoad(this.cameraLoad, cpuLimited && shared)
    const reduced = this.load.reduced
    this.load = encoderLoad(this.load, cpuLimited && (!shared || cameraReduced))
    if (reduced !== this.load.reduced) {
      this.log(reduced ? 'encoder CPU recovered' : 'encoder CPU limited, reducing video quality')
      if (reduced && this.plan.fps && this.override === null) {
        const audio = [...this.senders.keys()].filter(entry => entry.track.kind === 'audio').length
        const current = Math.max(300000, audio * 160000) +
          (this.plan.share ? bitrate(this.plan.share, this.plan.fps, true) : 0) +
          (this.plan.camera ? bitrate(this.plan.camera, this.plan.fps, false) : 0)
        this.bandwidth = {estimate: current, constrained: 0, recovery: 0}
      }
    }
    if (screenReduced !== this.screenLoad.reduced) {
      this.log(screenReduced ? 'screen delivery recovered' : 'screen frame or packet delays, reducing video load')
    }
    if (cameraReduced !== this.cameraLoad.reduced || reduced !== this.load.reduced ||
        screenReduced !== this.screenLoad.reduced) await this.applyPlan()
    if (++this.samples < 5 && !limited) return
    const entries = [...this.senders.keys()]
    const previous = this.bandwidth.estimate
    this.bandwidth = updateBandwidth(this.bandwidth, this.effectiveSettings(this.settings()),
      entries.some(entry => entry.source.kind === 'share'), entries.some(entry => entry.source.kind === 'camera'),
      entries.filter(entry => entry.track.kind === 'audio').length, available ?? NaN, limited, this.load.reduced,
      entries.some(entry => this.motion(entry)))
    if (previous !== this.bandwidth.estimate) await this.applyPlan()
  }

  close() {
    this.closed = true
    clearInterval(this.timer)
    clearTimeout(this.filmCheck)
    clearTimeout(this.frameCheck)
    this.connection.close()
    this.buffers.clear()
    this.encoders.clear()
    this.stalledEncoders.clear()
    this.restartedEncoders.clear()
    this.incoming.clear()
    this.senders.clear()
    this.streams.clear()
  }
}
