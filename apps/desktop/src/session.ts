import {Room, RoomEvent, Track, type RemoteVideoTrack} from 'livekit-client'
import {decodeSource, defaultMix, encodeSource, type Device, type JoinReply, type Mix, type Source} from './contracts'
import {captureAudio} from './pcm'
import {Playback} from './playback'
import {AudioInput} from './input'
import {cameraConstraints, openDevice, selectedInput} from './devices'
import {Mesh} from './mesh'
import {PlaybackControl} from './playback-control'
import type {PlaybackAction, SeekDirection} from './contracts'
import {screenConstraints, type VideoSettings} from './quality'
import {availableChoice, remember, type Preferences} from './preferences'

type Incoming = {
  source: Source
  key: string
  track: MediaStreamTrack
  muted: boolean
  playback?: Playback
  video?: RemoteVideoTrack
}
type Outgoing = {
  source: Source
  track: MediaStreamTrack
  publication?: {mute: () => Promise<unknown>; unmute: () => Promise<unknown>}
  stop: () => void
  input?: string
  audio?: AudioInput
  stopCapture?: () => void
  muted: boolean
}

const kinds = {
  mic: Track.Source.Microphone, app: Track.Source.Unknown, system: Track.Source.Unknown,
  share: Track.Source.ScreenShare, camera: Track.Source.Camera,
}

export class Call {
  readonly room = new Room({adaptiveStream: true, dynacast: true})
  private mesh?: Mesh
  private playbackShare?: string
  private requestingPlayback?: string
  pendingPlaybackRetry?: string
  requestPlayback?: () => Promise<boolean>
  playbackNotice?: {peer: string; share: string; id: number; direction?: SeekDirection}
  private noticeTimer?: ReturnType<typeof setTimeout>
  private noticeId = 0
  private readonly playback = new PlaybackControl(
    (peer, share, local) => {
      if (this.closed || this.mesh?.state !== 'connected' || !this.mesh.peers.has(peer)) return false
      const entry = local ? this.outgoing.get(share) : this.incoming.get(peer + '/' + share)
      return (!local || this.playbackShare === share) && entry?.source.kind === 'share' && entry.track.readyState === 'live' &&
        (!entry.source.playback || entry.source.playback === 'desktop')
    },
    (peer, message) => this.mesh?.sendPlayback(peer, message) ?? false,
    () => window.desktop.playPause(),
    () => this.changed(),
    error => this.fail(error),
    peer => !this.closed && this.mesh?.state === 'connected' && this.mesh.peers.has(peer),
    (peer, share, action) => {
      if (!this.hasPlaybackGrant(share, peer)) return
      this.playbackNotice = {peer, share, id: ++this.noticeId, direction: action === 'play-pause' ? undefined : action}
      clearTimeout(this.noticeTimer)
      this.noticeTimer = setTimeout(() => {
        this.playbackNotice = undefined
        this.changed()
      }, 350)
      this.changed()
    },
    {
      supported: share => {
        const input = this.outgoing.get(share)?.input
        return this.supportsSeeking && (input?.startsWith('share:window:') || (!input && window.desktop.testMode))
      },
      send: direction => window.desktop.seek(direction),
    },
    detail => window.desktop.logEvent?.('source', detail),
  )
  readonly context = new AudioContext({sampleRate: 48000})
  readonly incoming = new Map<string, Incoming>()
  readonly outgoing = new Map<string, Outgoing>()
  readonly mixes = new Map<string, Mix>()
  private readonly closing = new Set<() => void>()
  private captureGeneration = 0
  microphonesMuted = false
  private readonly starting = new Set<string>()
  private closed = false
  private devices: string[] = []
  private readonly failedOutputs = new Set<string>()
  private readonly overrides = new Map<string, string[]>()
  output = ''
  speakersMuted = false
  constructor(private changed: () => void, private report: (error: unknown) => void,
              readonly preferences: Preferences) {
    this.speakersMuted = preferences.speakersMuted
    const sync = () => this.sync()
    this.room.on(RoomEvent.TrackSubscribed, sync)
      .on(RoomEvent.TrackUnsubscribed, sync)
      .on(RoomEvent.TrackUnpublished, sync)
      .on(RoomEvent.TrackMuted, sync)
      .on(RoomEvent.TrackUnmuted, sync)
      .on(RoomEvent.ParticipantConnected, sync)
      .on(RoomEvent.ParticipantDisconnected, sync)
      .on(RoomEvent.ConnectionStateChanged, sync)
      .on(RoomEvent.Reconnected, sync)
      .on(RoomEvent.Disconnected, () => this.close())
      .on(RoomEvent.TrackSubscriptionFailed, () => this.fail('Unable to receive a source.'))
  }

  async connect(reply: JoinReply) {
    await this.context.resume()
    if (reply.transport === 'p2p') {
      this.mesh = new Mesh(reply, () => this.outgoing.values(), () => this.videoSettings,
        () => this.sync(), error => this.fail(error), () => this.close(),
        (peer, message) => void this.playback.receive(peer, message))
      await this.mesh.connect()
      return
    }
    const local = ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(reply.url).hostname)
    // The local SFU advertises loopback candidates. Public STUN is only needed for remote deployments.
    await this.room.connect(reply.url, reply.token, local ? {rtcConfig: {iceServers: []}} : {})
    this.sync()
  }

  get participants() { return this.mesh?.participants ?? this.room.remoteParticipants }
  get identity() { return this.mesh?.reply.identity ?? this.room.localParticipant.identity }
  get state() { return this.mesh?.state ?? this.room.state }
  get supportsPlayback() { return this.mesh?.state === 'connected' }
  get supportsSeeking() { return window.desktop.platform === 'darwin' || window.desktop.platform === 'win32' }
  canSeek(owner: string, share: string) {
    if (!this.supportsSeeking) return false
    if (owner !== this.identity) return this.playback.canSeek(owner, share)
    return this.canControlPlayback(owner, share) && this.playback.supportsSeeking(share)
  }
  get canGrantPlayback() { return this.supportsPlayback && !!this.playbackShare }
  hasPlaybackGrant(share: string, peer: string) { return this.playback.hasGrant(share, peer) }
  setPlaybackGrant(share: string, peer: string, allowed: boolean) {
    if (!allowed) this.pendingPlaybackRetry = undefined
    this.playback.setGrant(share, peer, allowed)
  }
  async enablePlayback(share: string) {
    const entry = this.outgoing.get(share)
    if (!this.supportsPlayback || entry?.source.kind !== 'share' || this.requestingPlayback === share) return
    this.requestingPlayback = share
    try {
      if (this.requestPlayback && !await this.requestPlayback()) return
      if (this.outgoing.get(share) !== entry || this.closed) return
      const access = await window.desktop.requestPlaybackAccess()
      if (this.outgoing.get(share) !== entry || this.closed) return
      this.pendingPlaybackRetry = undefined
      this.updatePlaybackStatus(entry, 'desktop')
      this.playback.setSeekOnly(access === 'seek-only' ? share : undefined)
      this.playbackShare = share
      this.syncPlayback()
      this.changed()
    } catch (error) {
      if (this.outgoing.get(share) === entry && !this.closed) {
        const denied = error instanceof Error && error.message.includes('Privacy & Security → Accessibility')
        this.pendingPlaybackRetry = denied ? share : undefined
        this.updatePlaybackStatus(entry, denied ? 'permission' : 'unavailable')
        this.fail(error)
      }
    } finally {
      if (this.requestingPlayback === share) this.requestingPlayback = undefined
    }
  }
  private updatePlaybackStatus(entry: Outgoing, status: Source['playback']) {
    if (entry.source.playback === status) return
    entry.source.playback = status
    void this.refreshPeers().catch(error => this.fail(error))
  }
  canControlPlayback(owner: string, share: string) {
    if (owner !== this.identity) return this.playback.canControl(owner, share)
    const entry = this.outgoing.get(share)
    return this.supportsPlayback && entry?.source.kind === 'share' && entry.track.readyState === 'live'
  }
  canTogglePlayback(owner: string, share: string) {
    return owner === this.identity ? this.canControlPlayback(owner, share) : this.playback.canToggle(owner, share)
  }
  togglePlayback(owner: string, share: string, action: PlaybackAction = 'play-pause') {
    if (owner !== this.identity) return this.playback.toggle(owner, share, action)
    if (!this.canControlPlayback(owner, share)) return Promise.reject(Error('Playback control unavailable.'))
    return this.playback.toggleLocal(action, share)
  }
  get videoSettings() { return this.preferences.videoSettings }
  get videoStatus() {
    const peers = [...(this.mesh?.peers.values() ?? [])]
    const camera = [...this.outgoing.values()].some(entry => entry.source.kind === 'camera')
    const share = [...this.outgoing.values()].some(entry => entry.source.kind === 'share')
    if (peers.some(({plan}) => share && !plan.share)) return 'Screen paused for a slow connection'
    if (peers.some(({plan}) => share && plan.share < this.videoSettings.share)) return 'Screen quality reduced'
    if (peers.some(({plan}) => camera && !plan.camera)) return 'Camera paused for a slow connection'
    if (peers.some(({plan}) => camera && plan.camera < this.videoSettings.camera)) return 'Camera quality reduced'
    return ''
  }

  async setVideoSettings(settings: VideoSettings) {
    this.preferences.videoSettings = settings
    this.preferences.save()
    this.changed()
    for (const entry of this.outgoing.values()) {
      if (entry.source.kind === 'camera') await entry.track.applyConstraints(cameraConstraints(settings))
      if (entry.source.kind === 'share') await entry.track.applyConstraints(screenConstraints(settings))
    }
    await this.refreshPeers()
  }

  private async refreshPeers() {
    await Promise.all([...(this.mesh?.peers.values() ?? [])].map(peer => peer.refresh()))
  }

  private testPeer(name: string) {
    const peer = [...(this.mesh?.peers.values() ?? [])].find(item => item.person.name === name)
    if (!window.desktop.testMode || !peer) throw Error('Test peer unavailable')
    return peer
  }

  testBandwidth(name: string, value: number | null) { return this.testPeer(name).setBandwidth(value) }
  testBandwidthState(name: string) { return this.testPeer(name).plan }

  async reconnect() {
    if (this.mesh) return this.mesh.reconnect()
    const ready = new Promise<void>(resolve => this.room.once(RoomEvent.Reconnected, () => resolve()))
    await this.room.simulateScenario('full-reconnect')
    await ready
  }

  fail(error: unknown) {
    this.report(error)
  }

  onClose(fn: () => void) {
    if (this.closed) fn()
    else this.closing.add(fn)
  }

  offClose(fn: () => void) {
    this.closing.delete(fn)
  }

  private sync() {
    if (this.closed) return
    const live = new Set<string>()
    for (const [identity, peer] of this.mesh?.peers ?? []) {
      for (const entry of peer.incoming.values()) {
        const key = identity + '/' + entry.source.id
        live.add(key)
        this.receive({key, source: entry.source, track: entry.track, muted: entry.muted})
      }
    }
    for (const participant of this.room.remoteParticipants.values()) {
      const pairs = new Set([...participant.trackPublications.values()]
        .filter(pub => pub.track?.kind === Track.Kind.Audio)
        .map(pub => decodeSource(pub.trackName)?.pair))
      for (const pub of participant.trackPublications.values()) {
        const source = decodeSource(pub.trackName)
        if (!source) continue
        const key = participant.identity + '/' + source.id
        const track = pub.track?.mediaStreamTrack
        if (!track || (track.kind === 'video') !== ['camera','share'].includes(source.kind)) continue
        if (source.kind === 'share' && source.pair && pub.track?.receiver) {
          // A paired soundtrack passes through a PCM buffer and two audio graphs.
          const delay = pairs.has(source.pair) ? 0.10 : 0
          if (pub.track.getPlayoutDelay() !== delay) pub.track.setPlayoutDelay(delay)
        }
        live.add(key)
        this.receive({source, key, track, muted: pub.isMuted, video: pub.track as RemoteVideoTrack})
      }
    }
    for (const [key, incoming] of this.incoming) {
      if (live.has(key)) continue
      incoming.playback?.close()
      this.incoming.delete(key)
    }
    this.syncPlayback()
    if (this.playbackNotice && !this.participants.has(this.playbackNotice.peer)) this.playbackNotice = undefined
    this.changed()
  }

  private syncPlayback() {
    const share = [...this.outgoing.values()].find(entry => entry.source.kind === 'share')
    this.playback.sync(share?.source.id, this.participants.keys())
  }

  private receive(incoming: Incoming) {
    const existing = this.incoming.get(incoming.key)
    if (existing?.track === incoming.track) {
      existing.muted = incoming.muted
      existing.source = incoming.source
      return
    }
    existing?.playback?.close()
    if (incoming.track.kind === 'audio') {
      incoming.playback = new Playback(this.context, incoming.track, this.changed, error => this.fail(error), failed => {
        this.failedOutputs.add(failed)
        this.updateOutputs()
      })
      this.updatePlayback(incoming)
    }
    this.incoming.set(incoming.key, incoming)
    window.desktop.logEvent?.('source', 'received ' + incoming.source.kind)
  }

  setOutputs(devices: Device[]) {
    const ids = devices.map(device => device.id)
    if (this.devices.join('/') !== ids.join('/')) {
      window.desktop.logEvent?.('source', 'available audio outputs ' + devices.length)
    }
    this.devices = ids
    this.failedOutputs.clear()
    this.updateOutputs()
  }

  chooseOutput(id: string) {
    this.preferences.choose('output', id)
    this.failedOutputs.delete(id)
    this.updateOutputs()
  }

  private updateOutputs() {
    const available = this.devices.filter(id => !this.failedOutputs.has(id))
    const output = availableChoice(this.preferences.history.output, available, '')
    if (output !== this.output) window.desktop.logEvent?.('source', output ? 'selected audio output' : 'system default output')
    this.output = output
    for (const incoming of this.incoming.values()) this.updatePlayback(incoming)
    this.changed()
  }

  private updatePlayback(incoming: Incoming) {
    const mix = this.mixes.get(incoming.key) ?? defaultMix
    const outputs = this.devices.filter(id => !this.failedOutputs.has(id))
    const output = availableChoice(this.overrides.get(incoming.key) ?? [], [...outputs, 'default'], '')
    if (mix.output !== output) this.mixes.set(incoming.key, {...mix, output})
    incoming.playback?.update({...mix, output, muted: mix.muted || this.speakersMuted}, this.output, outputs)
  }

  toggleSpeakers() {
    this.speakersMuted = !this.speakersMuted
    this.preferences.speakersMuted = this.speakersMuted
    this.preferences.save()
    for (const incoming of this.incoming.values()) this.updatePlayback(incoming)
    this.changed()
  }

  mix(key: string, changes: Partial<Mix>) {
    if (changes.output !== undefined) {
      this.overrides.set(key, remember(this.overrides.get(key) ?? [], changes.output))
      this.failedOutputs.delete(changes.output)
    }
    const next = {...(this.mixes.get(key) ?? defaultMix), ...changes}
    this.mixes.set(key, next)
    const incoming = this.incoming.get(key)
    if (incoming) this.updatePlayback(incoming)
    this.changed()
  }

  async publish(source: Source, track: MediaStreamTrack, stop?: () => void, input?: string) {
    if (this.closed || this.outgoing.has(source.id) || track.readyState !== 'live') {
      if (stop) stop()
      else track.stop()
      throw Error('Source is no longer available.')
    }
    if (source.kind === 'share') source.playback = 'desktop'
    const audio = track.kind === 'audio' ? new AudioInput(this.context, track) : undefined
    if (input && audio && !source.pair) {
      audio.gain.gain.value = this.preferences.gain(source.kind === 'app' ? 'app:' + source.label : input)
    }
    const entry: Outgoing = {
      source, track: audio?.track ?? track, input, audio, muted: source.kind === 'system',
      stop: () => {
        track.onended = null
        if (audio) audio.close(entry.stopCapture ?? stop)
        else if (stop) stop()
        else track.stop()
      },
    }
    if (entry.muted || (source.kind === 'mic' && this.microphonesMuted)) entry.track.enabled = false
    this.outgoing.set(source.id, entry)
    window.desktop.logEvent?.('source', source.kind + ' published')
    track.onended = () => {
      window.desktop.logEvent?.('source', source.kind + ' track ended')
      if (source.kind === 'mic' && input) return void this.recoverMic(source.id, track)
      this.remove(source.id)
      if (source.kind === 'share') this.fail('Screen capture ended. Share again or choose Entire screen if the window closes.')
    }
    this.changed()
    try {
      if (this.mesh) {
        entry.publication = {
          mute: async () => { entry.track.enabled = false; await this.refreshPeers() },
          unmute: async () => { entry.track.enabled = true; await this.refreshPeers() },
        }
        await Promise.all([...this.mesh.peers.values()].map(peer => peer.publish(entry)))
        if (source.kind === 'share') this.syncPlayback()
        this.changed()
        return
      }
      const media = source.kind === 'app' || source.kind === 'system'
      const publication = await this.room.localParticipant.publishTrack(entry.track, {
        name: encodeSource(source), source: kinds[source.kind], stream: source.pair ?? source.id,
        ...(media ? {forceStereo: true, dtx: false, red: false} : {}),
      })
      if (this.outgoing.get(source.id) !== entry) {
        await this.room.localParticipant.unpublishTrack(entry.track)
        return
      }
      entry.publication = publication
      if (entry.muted || (source.kind === 'mic' && this.microphonesMuted)) await publication.mute()
      this.changed()
    } catch (error) {
      this.remove(source.id)
      throw error
    }
  }

  async add(kind: 'mic' | 'camera' | 'app' | 'share', device: Device, preview?: MediaStreamTrack, allowPlayback = true, shareSound = true) {
    if (this.closed) {
      preview?.stop()
      return
    }
    const generation = this.captureGeneration
    const input = kind + ':' + device.id
    const exclusive = kind === 'camera' || kind === 'share'
    const pending = exclusive ? kind : input
    if (this.starting.has(pending) || [...this.outgoing.values()].some(entry =>
      entry.input === input || (exclusive && entry.source.kind === kind))) {
      preview?.stop()
      throw Error('This source is already active.')
    }
    const id = crypto.randomUUID()
    this.starting.add(pending)
    try {
      if (kind === 'app') {
        await this.addApp(device, generation)
        return
      }
      const source: Source = {id, kind, label: kind === 'share' ? 'Screen share' : device.label}
      let track: MediaStreamTrack
      let stop: (() => void) | undefined
      if (kind === 'share') {
        await window.desktop.selectScreen(device.id)
        const endScreen = () => void window.desktop.endScreen().catch(error => this.fail(error))
        try {
          const stream = await navigator.mediaDevices.getDisplayMedia({video: screenConstraints(this.videoSettings), audio: false})
          track = stream.getVideoTracks()[0]
        } catch (error) {
          endScreen()
          throw error
        }
        stop = () => {
          track.stop()
          endScreen()
        }
        track.contentHint = 'motion'
        source.pair = id
        source.label = device.label
      } else {
        track = preview ?? await openDevice(kind, device.id, this.videoSettings)
        source.label = track.label || device.label
      }
      if (generation !== this.captureGeneration || this.closed) {
        if (stop) stop()
        else track.stop()
        return
      }
      const actualId = track.getSettings().deviceId
      if (kind === 'mic' && actualId && [...this.outgoing.values()].some(entry =>
        entry.audio?.capture.getSettings().deviceId === actualId && entry.source.kind === 'mic')) {
        track.stop()
        throw Error('This microphone is already active.')
      }
      await this.publish(source, track, stop, input)
      if (kind === 'share' && this.outgoing.has(id)) {
        // A slow player lookup must not keep the share picker open.
        if (allowPlayback) void this.enablePlayback(id)
        await this.addStreamSound(id, shareSound)
      }
    } finally {
      this.starting.delete(pending)
    }
  }

  private async addStreamSound(pair: string, enabled: boolean) {
    const id = crypto.randomUUID()
    // Keep the same publication and receiver mix through mute and unmute.
    const silent = this.context.createMediaStreamDestination().stream.getAudioTracks()[0]
    await this.publish({id, kind: 'system', label: 'Stream sound', pair}, silent, undefined, 'system')
    if (enabled && this.outgoing.has(id)) await this.mute(id)
  }

  async switchCamera(id: string, device: Device) {
    const entry = this.outgoing.get(id)
    if (!entry || entry.source.kind !== 'camera' || entry.input === 'camera:' + device.id) return
    const track = await openDevice('camera', device.id, this.videoSettings)
    if (this.outgoing.get(id) !== entry || this.closed) return track.stop()
    this.remove(id)
    await this.publish({...entry.source, label: track.label || device.label}, track, undefined, 'camera:' + device.id)
    if (this.outgoing.has(id)) this.preferences.choose('camera', device.id)
  }

  private async recoverMic(id: string, ended: MediaStreamTrack) {
    const entry = this.outgoing.get(id)
    if (!entry?.audio || entry.audio.capture !== ended || !entry.input) return
    const previous = entry.input.slice(4)
    try {
      const devices = await navigator.mediaDevices.enumerateDevices()
      if (this.outgoing.get(id) !== entry || entry.audio.capture !== ended) return
      // Only replace an active microphone whose device has actually disappeared.
      // Loss of permission or an intentional stop must not reopen a microphone.
      if (previous === 'default' || devices.some(item => item.deviceId === previous)) {
        window.desktop.logEvent?.('source', previous === 'default' ? 'default mic ended' : 'ended mic still listed')
        this.remove(id)
        return
      }
      const history = this.preferences.history.mic.filter(value => value !== previous)
      window.desktop.logEvent?.('source', 'mic disconnected, trying fallback')
      await this.switchMic(id, selectedInput(devices, 'mic', history), false)
    } catch (error) {
      if (this.outgoing.get(id) === entry && entry.audio.capture === ended) {
        this.remove(id)
        this.fail(error)
      }
    }
  }

  async switchMic(id: string, device: Device, rememberChoice = true) {
    const entry = this.outgoing.get(id)
    if (!entry?.audio || entry.source.kind !== 'mic') return
    const input = 'mic:' + device.id
    if (entry.input === input) return
    if ([...this.outgoing.values()].some(other => other.input === input)) throw Error('This microphone is already active.')
    const old = entry.audio.capture
    const track = await openDevice('mic', device.id)
    if (this.outgoing.get(id) !== entry || entry.audio.capture !== old) {
      track.stop()
      return
    }
    const actualId = track.getSettings().deviceId
    if (actualId && [...this.outgoing.values()].some(other => other !== entry && other.source.kind === 'mic' &&
      other.audio?.capture.getSettings().deviceId === actualId)) {
      track.stop()
      throw Error('This microphone is already active.')
    }
    entry.audio.replace(track)
    track.onended = () => void this.recoverMic(id, track)
    entry.input = input
    entry.source.label = track.label || device.label
    entry.audio.gain.gain.value = this.preferences.gain(input)
    if (rememberChoice) this.preferences.choose('mic', device.id)
    this.changed()
  }

  setGain(id: string, value: number) {
    const entry = this.outgoing.get(id)
    if (!entry?.audio || entry.source.pair) return
    entry.audio.gain.gain.value = value
    if (entry.input) this.preferences.setGain(entry.source.kind === 'app' ? 'app:' + entry.source.label : entry.input, value)
    this.changed()
  }

  private async addApp(device: Device, generation: number) {
    const id = crypto.randomUUID()
    const input = 'app:' + device.id
    if ([...this.outgoing.values()].some(entry => entry.input === input)) throw Error('Already sharing this app.')
    const capture = await captureAudio(this.context, id, device.id, message => {
      this.remove(id)
      this.fail(message)
    }, () => {
      if (this.outgoing.has(id)) this.fail(device.label + ' is sending silence. Check playback and audio capture permissions.')
    })
    if (generation !== this.captureGeneration || this.closed) {
      capture.stop()
      return
    }
    await this.publish({id, kind: 'app', label: device.label}, capture.track, capture.stop, input)
  }

  async mute(id: string) {
    const entry = this.outgoing.get(id)
    if (!entry?.publication) return
    if (entry.source.kind === 'system') {
      if (entry.muted) {
        if (this.starting.has(id)) return
        this.starting.add(id)
        try {
          const capture = await captureAudio(this.context, id, 'system', message => {
            if (this.outgoing.get(id) !== entry) return
            entry.muted = true
            entry.stopCapture = undefined
            void this.applyMute(entry).catch(error => this.fail(error))
            this.fail(message)
            this.changed()
          })
          if (this.outgoing.get(id) !== entry) return capture.stop()
          entry.audio!.replace(capture.track)
          entry.stopCapture = capture.stop
        } catch (error) {
          if (this.outgoing.get(id) === entry) this.fail(error)
          return
        } finally {
          this.starting.delete(id)
        }
      } else {
        entry.stopCapture?.()
        entry.stopCapture = undefined
      }
    }
    entry.muted = !entry.muted
    window.desktop.logEvent?.('source', entry.source.kind + (entry.muted ? ' muted' : ' unmuted'))
    await this.applyMute(entry)
    this.changed()
  }

  async muteMicrophones() {
    this.microphonesMuted = !this.microphonesMuted
    window.desktop.logEvent?.('source', this.microphonesMuted ? 'microphone muted' : 'microphone unmuted')
    await Promise.all([...this.outgoing.values()].filter(entry => entry.source.kind === 'mic')
      .map(entry => this.applyMute(entry)))
    this.changed()
  }

  private async applyMute(entry: Outgoing) {
    if (entry.muted || (entry.source.kind === 'mic' && this.microphonesMuted)) await entry.publication?.mute()
    else await entry.publication?.unmute()
  }

  stopAll() {
    this.captureGeneration++
    for (const id of this.outgoing.keys()) this.remove(id)
  }

  remove(id: string) {
    const entry = this.outgoing.get(id)
    if (!entry) return
    this.outgoing.delete(id)
    window.desktop.logEvent?.('source', entry.source.kind + ' removed')
    if (this.playbackNotice?.share === id) this.playbackNotice = undefined
    if (entry.source.kind === 'share') {
      this.pendingPlaybackRetry = undefined
      this.playbackShare = undefined
      this.playback.sync()
    }
    entry.track.onended = null
    if (this.mesh && !this.closed) {
      this.mesh.removePublication(entry, entry.stop)
    } else {
      entry.stop()
      if (entry.publication && !this.mesh) {
        this.room.localParticipant.unpublishTrack(entry.track).catch(error => this.fail(error))
      }
    }
    if (entry.source.kind === 'share') {
      for (const other of this.outgoing.values()) {
        if (other.source.pair === id) this.remove(other.source.id)
      }
    }
    this.changed()
  }

  close() {
    if (this.closed) return
    this.closed = true
    window.desktop.logEvent?.('connection', 'left')
    clearTimeout(this.noticeTimer)
    this.playbackNotice = undefined
    this.playback.sync()
    this.stopAll()
    for (const incoming of this.incoming.values()) incoming.playback?.close()
    this.incoming.clear()
    this.closing.forEach(fn => fn())
    this.closing.clear()
    if (this.mesh) this.mesh.close()
    else void this.room.disconnect()
    void this.context.close()
    this.changed()
  }
}
