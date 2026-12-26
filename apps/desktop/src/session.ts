import {Room, RoomEvent, Track, type LocalTrackPublication, type RemoteVideoTrack} from 'livekit-client'
import {decodeSource, defaultMix, encodeSource, type Device, type JoinReply, type Mix, type Source} from './contracts'
import {captureAudio} from './pcm'
import {Playback} from './playback'
import {AudioInput} from './input'
import {openDevice, selectedInput} from './devices'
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
  publication?: LocalTrackPublication
  stop: () => void
  input?: string
  audio?: AudioInput
  muted: boolean
}

const kinds = {
  mic: Track.Source.Microphone, app: Track.Source.Unknown, system: Track.Source.Unknown,
  share: Track.Source.ScreenShare, camera: Track.Source.Camera,
}

export class Call {
  readonly room = new Room({adaptiveStream: true, dynacast: true})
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
    const local = ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(reply.url).hostname)
    // The local SFU advertises loopback candidates. Public STUN is only needed for remote deployments.
    await this.room.connect(reply.url, reply.token, local ? {rtcConfig: {iceServers: []}} : {})
    this.sync()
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
        const existing = this.incoming.get(key)
        if (existing?.track === track) {
          existing.muted = pub.isMuted
          continue
        }
        existing?.playback?.close()
        const incoming: Incoming = {source, key, track, muted: pub.isMuted}
        if (track.kind === 'audio') {
          incoming.playback = new Playback(this.context, track, this.changed, error => this.fail(error), failed => {
            this.failedOutputs.add(failed)
            this.updateOutputs()
          })
          this.updatePlayback(incoming)
        } else {
          incoming.video = pub.track as RemoteVideoTrack
        }
        this.incoming.set(key, incoming)
      }
    }
    for (const [key, incoming] of this.incoming) {
      if (live.has(key)) continue
      incoming.playback?.close()
      this.incoming.delete(key)
    }
    this.changed()
  }

  setOutputs(devices: Device[]) {
    this.devices = devices.map(device => device.id)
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
    this.output = availableChoice(this.preferences.history.output, available, '')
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
    const audio = track.kind === 'audio' ? new AudioInput(this.context, track) : undefined
    if (input && audio) audio.gain.gain.value = this.preferences.gain(source.kind === 'app' ? 'app:' + source.label : input)
    const entry: Outgoing = {
      source, track: audio?.track ?? track, input, audio, muted: false,
      stop: () => {
        track.onended = null
        if (audio) audio.close(stop)
        else if (stop) stop()
        else track.stop()
      },
    }
    if (source.kind === 'mic' && this.microphonesMuted) entry.track.enabled = false
    this.outgoing.set(source.id, entry)
    track.onended = () => {
      if (source.kind === 'mic' && input) void this.recoverMic(source.id, track)
      else this.remove(source.id)
    }
    this.changed()
    try {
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
      if (source.kind === 'mic' && this.microphonesMuted) await publication.mute()
      this.changed()
    } catch (error) {
      this.remove(source.id)
      throw error
    }
  }

  async add(kind: 'mic' | 'camera' | 'app' | 'share', device: Device) {
    if (this.closed) return
    const generation = this.captureGeneration
    const input = kind + ':' + device.id
    const exclusive = kind === 'camera' || kind === 'share'
    const pending = exclusive ? kind : input
    if (this.starting.has(pending) || [...this.outgoing.values()].some(entry =>
      entry.input === input || (exclusive && entry.source.kind === kind))) {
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
      if (kind === 'share') {
        await window.desktop.selectScreen(device.id)
        const stream = await navigator.mediaDevices.getDisplayMedia({video: {frameRate: 30}, audio: false})
        track = stream.getVideoTracks()[0]
        source.pair = id
      } else {
        track = await openDevice(kind, device.id)
        source.label = track.label || device.label
      }
      if (generation !== this.captureGeneration || this.closed) {
        track.stop()
        return
      }
      const actualId = track.getSettings().deviceId
      if (kind === 'mic' && actualId && [...this.outgoing.values()].some(entry =>
        entry.audio?.capture.getSettings().deviceId === actualId && entry.source.kind === 'mic')) {
        track.stop()
        throw Error('This microphone is already active.')
      }
      await this.publish(source, track, undefined, input)
      if (kind === 'share' && this.outgoing.has(id)) {
        this.outgoing.get(id)!.source.label = device.label
        this.changed()
      }
    } finally {
      this.starting.delete(pending)
    }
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
        this.remove(id)
        return
      }
      const history = this.preferences.history.mic.filter(value => value !== previous)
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
    if (!entry?.audio) return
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
    entry.muted = !entry.muted
    await this.applyMute(entry)
    this.changed()
  }

  async muteMicrophones() {
    this.microphonesMuted = !this.microphonesMuted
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
    entry.track.onended = null
    entry.stop()
    if (entry.publication) this.room.localParticipant.unpublishTrack(entry.track).catch(error => this.fail(error))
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
    this.stopAll()
    for (const incoming of this.incoming.values()) incoming.playback?.close()
    this.incoming.clear()
    this.closing.forEach(fn => fn())
    this.closing.clear()
    void this.room.disconnect()
    void this.context.close()
    this.changed()
  }
}
