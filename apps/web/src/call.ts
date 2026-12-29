import {defaultMix, type Device, type JoinReply, type Mix, type PlaybackAction, type Source} from '../../../packages/roomtone-call/contracts'
import {Mesh} from '../../../packages/roomtone-call/mesh'
import {AudioInput} from '../../../packages/roomtone-call/input'
import {Playback} from '../../../packages/roomtone-call/playback'
import {PlaybackControl} from '../../../packages/roomtone-call/playback-control'
import {availableChoice, type Preferences} from '../../../packages/roomtone-call/preferences'
import {cameraConstraints} from '../../../packages/roomtone-call/devices'
import {screenConstraints, type VideoSettings} from '../../../packages/roomtone-call/quality'
import type {Participant, Peer, Publication, RemoteSource} from '../../../packages/roomtone-call/peer'
import {openInput, captureFilm, canRouteOutput} from './browser'
import {diagnostics} from './diagnostics'

type Input = 'mic' | 'camera'
type Outgoing = Publication & {audio?: AudioInput; device?: string}
type Incoming = RemoteSource & {key: string; playback?: Playback}

export class WebCall {
  readonly outgoing = new Map<string, Outgoing>()
  readonly incoming = new Map<string, Incoming>()
  readonly mixes = new Map<string, Mix>()
  readonly context = new AudioContext()
  readonly started = new Set<Input | 'share'>()
  mesh?: Mesh
  closed = false
  audioBlocked = false
  pendingFilm?: MediaStream
  output = ''
  private devices: string[] = []
  private failed = new Set<string>()
  private state = ''
  private quality = new Map<Peer, string>()
  private readonly stalled = new Set<MediaStreamTrack>()
  private readonly playback = new PlaybackControl(
    (peer, share, local) => {
      if (local || !this.connected(peer)) return false
      const source = this.incoming.get(peer + '/' + share)
      return source?.source.kind === 'share' && source.track.readyState === 'live' &&
        (!source.source.playback || source.source.playback === 'desktop')
    },
    (peer, message) => this.mesh?.sendPlayback(peer, message) ?? false,
    undefined,
    () => this.changed(),
    error => this.fail(error),
    peer => this.connected(peer),
  )

  constructor(readonly preferences: Preferences, readonly changed: () => void,
              readonly report: (error: unknown) => void, private disconnected: () => void) {
    this.context.onstatechange = () => {
      if (this.closed || this.context.state === 'running') return
      diagnostics.log('media stalled')
      this.blocked()
    }
    document.addEventListener('visibilitychange', this.onVisibility)
    // Unlock playback while the join button still has user activation.
    this.startAudio()
  }

  get participants() { return this.mesh?.participants ?? new Map<string, Participant>() }
  get identity() { return this.mesh?.reply.identity ?? '' }
  get speakersMuted() { return this.preferences.speakersMuted }
  get videoSettings() { return this.preferences.videoSettings }
  get supportsSeeking() { return true }

  private connected(peer: string) {
    return !this.closed && this.mesh?.state === 'connected' && this.mesh.peers.has(peer)
  }

  canControlPlayback(owner: string, share: string) { return this.playback.canControl(owner, share) }
  canSeek(owner: string, share: string) { return this.playback.canSeek(owner, share) }
  canTogglePlayback(owner: string, share: string) { return this.playback.canToggle(owner, share) }

  togglePlayback(owner: string, share: string, action: PlaybackAction) {
    return this.playback.toggle(owner, share, action)
  }

  private onVisibility = () => {
    if (this.closed || document.hidden) return
    const paused = [...this.incoming.values()].some(source => source.playback?.element.paused)
    if (this.audioBlocked || this.context.state !== 'running' || paused) {
      diagnostics.log('recovery')
      this.startAudio()
    }
  }

  startAudio() {
    // A suspended context can leave resume() pending until the next gesture.
    this.audioBlocked = this.context.state !== 'running'
    const resume = this.context.resume()
    const attempts: Promise<void>[] = [resume]
    for (const source of this.incoming.values()) {
      if (!source.playback) continue
      if (source.playback.error) {
        // Retry both receiver and output when the browser denied playback.
        source.playback.close()
        this.listen(source)
      } else if (source.playback.element.paused) {
        attempts.push(source.playback.element.play())
      }
    }
    void Promise.all(attempts).then(() => {
      if (this.closed) return
      this.audioBlocked = this.context.state !== 'running' ||
        [...this.incoming.values()].some(source => !!source.playback?.error)
      this.changed()
    }).catch(() => this.blocked())
  }

  private listen(source: Incoming) {
    source.playback = new Playback(this.context, source.track, this.changed,
      () => this.blocked(), device => this.fallback(device), () => diagnostics.log('output'))
    this.update(source)
  }

  private blocked() {
    if (this.closed) return
    this.audioBlocked = true
    this.changed()
  }

  async connect(reply: JoinReply) {
    if (this.closed) return
    // During the initial connection the lobby owns cleanup and error reporting.
    // Once connected, a terminal disconnect belongs to the active call.
    let connected = false
    this.mesh = new Mesh(reply, () => this.outgoing.values(), () => this.videoSettings,
      () => this.sync(), error => this.fail(error), () => {
        if (connected) this.close()
      }, (peer, message) => void this.playback.receive(peer, message), detail => {
        if (detail.includes('freeze')) diagnostics.log('video freeze')
        else if (detail.includes('stalled') || detail.includes('inbound RTP unchanged')) diagnostics.log('media stalled')
        else if (detail.includes('inbound RTP resumed')) diagnostics.log('media resumed')
        else if (detail.includes('rebuilding') || detail.includes('restart')) diagnostics.log('recovery')
      })
    await this.mesh.connect()
    connected = true
  }

  fail(error: unknown) {
    if (this.closed) return
    diagnostics.log('error')
    this.report(error)
  }

  private sync() {
    if (this.closed || !this.mesh) return
    const state = this.mesh.state
    if (state !== this.state) {
      diagnostics.log(state === 'connected' && this.state === 'reconnecting' ? 'reconnected' : state)
      this.state = state
    }
    const active = new Set<string>()
    const plans = new Map<Peer, string>()
    let adapted = false
    for (const [id, peer] of this.mesh.peers) {
      const current = JSON.stringify(peer.plan)
      const previous = this.quality.get(peer)
      if (previous && previous !== current) adapted = true
      plans.set(peer, current)
      for (const entry of peer.incoming.values()) {
        const key = id + '/' + entry.source.id
        active.add(key)
        const previous = this.incoming.get(key)
        if (previous?.track === entry.track) {
          // A desktop sender can pair existing app audio with a new presentation.
          previous.source = entry.source
          previous.muted = entry.muted
          continue
        }
        if (previous) this.release(previous)
        const source: Incoming = {...entry, key}
        if (entry.track.kind === 'audio') this.listen(source)
        entry.track.onmute = () => {
          if (!source.muted && !this.stalled.has(entry.track)) {
            this.stalled.add(entry.track)
            diagnostics.log('media stalled')
          }
        }
        entry.track.onunmute = () => {
          if (this.stalled.delete(entry.track)) diagnostics.log('media resumed')
        }
        this.incoming.set(key, source)
      }
    }
    if (adapted) diagnostics.log('adaptation')
    this.quality = plans
    for (const [key, source] of this.incoming) {
      if (!active.has(key)) {
        this.release(source)
        this.incoming.delete(key)
      }
    }
    this.playback.sync()
    this.changed()
  }

  private release(source: Incoming) {
    source.track.onmute = source.track.onunmute = null
    this.stalled.delete(source.track)
    source.playback?.close()
  }

  source(kind: Source['kind']) {
    return [...this.outgoing.values()].find(item => item.source.kind === kind)
  }

  private publish(source: Source, capture: MediaStreamTrack, device?: string) {
    try {
      const audio = capture.kind === 'audio' ? new AudioInput(this.context, capture) : undefined
      if (audio && device) audio.gain.gain.value = this.preferences.gain('mic:' + device)
      const entry: Outgoing = {source, audio, track: audio?.track ?? capture, muted: false, device,
        filmTab: source.kind === 'share'}
      this.outgoing.set(source.id, entry)
      for (const peer of this.mesh!.peers.values()) {
        void peer.publish(entry).catch(error => {
          if (this.outgoing.get(source.id) !== entry) return
          this.remove(source.pair ?? source.id)
          this.fail(error)
        })
      }
      this.watch(entry, capture)
      this.changed()
    } catch (error) {
      // A peer may reject addTrack after another peer has accepted it.
      if (this.outgoing.has(source.id)) this.remove(source.id)
      else capture.stop()
      throw error
    }
  }

  private watch(entry: Outgoing, capture: MediaStreamTrack) {
    capture.onended = () => {
      if (this.closed || !this.outgoing.has(entry.source.id)) return
      const {kind, id} = entry.source
      if (kind === 'mic' || kind === 'camera') {
        diagnostics.log('device lost')
        this.report('The ' + entry.source.label.toLowerCase() + ' disconnected. Choose another device and try again.')
      } else if (kind === 'system') {
        this.report('The film’s sound stopped. Share the tab again to restore audio.')
      }
      this.remove(id)
    }
  }

  async input(kind: Input, device: Device, preview?: MediaStreamTrack) {
    if (this.closed || this.started.has(kind)) {
      preview?.stop()
      return
    }
    this.started.add(kind)
    this.changed()
    const current = this.source(kind)
    let capture = preview
    try {
      capture ??= await openInput(kind, device.id, this.videoSettings)
      // A disconnected or stopped input must not restart unmuted when a
      // pending switch completes. Only replace the original publication.
      if (this.closed || capture.readyState !== 'live' || this.source(kind) !== current) {
        capture.stop()
        return
      }
      if (current?.audio) {
        current.audio.replace(capture)
        current.audio.gain.gain.value = this.preferences.gain('mic:' + device.id)
        current.device = device.id
        this.watch(current, capture)
      } else {
        if (current) this.remove(current.source.id)
        this.publish({id: current?.source.id ?? crypto.randomUUID(), kind,
          label: kind === 'mic' ? 'Microphone' : 'Camera'}, capture, device.id)
      }
      this.preferences.choose(kind, device.id)
      diagnostics.log('device changed')
    } catch (error) {
      if (capture?.readyState === 'live' && this.source(kind)?.audio?.capture !== capture) capture.stop()
      this.fail(error)
    } finally {
      this.started.delete(kind)
      this.changed()
    }
  }

  async share() {
    if (this.closed || this.started.has('share') || this.source('share') || this.pendingFilm) return
    this.started.add('share')
    this.changed()
    try {
      const stream = await captureFilm(this.videoSettings)
      if (this.closed) {
        stream.getTracks().forEach(track => track.stop())
        return
      }
      this.pendingFilm = stream
      if (stream.getAudioTracks().length) this.confirmFilm()
      else stream.getVideoTracks()[0].onended = () => this.cancelFilm()
    } catch (error) {
      diagnostics.log('capture failed')
      this.fail(error)
    } finally {
      this.started.delete('share')
      this.changed()
    }
  }

  confirmFilm() {
    const stream = this.pendingFilm
    if (!stream || this.closed) return
    const [video] = stream.getVideoTracks()
    const [sound] = stream.getAudioTracks()
    if (video.readyState !== 'live') return this.cancelFilm()
    const id = crypto.randomUUID()
    try {
      this.publish({id, kind: 'share', label: 'Film', pair: id, playback: 'web'}, video)
      if (sound) {
        this.publish({id: crypto.randomUUID(), kind: 'system', label: 'Stream sound', pair: id}, sound)
      }
      this.pendingFilm = undefined
      diagnostics.log('capture started')
    } catch (error) {
      // Keep ownership of any tracks that never made it into the outgoing map.
      this.remove(id)
      this.cancelFilm()
      diagnostics.log('capture failed')
      this.fail(error)
    }
  }

  cancelFilm() {
    this.pendingFilm?.getTracks().forEach(track => {
      track.onended = null
      track.stop()
    })
    this.pendingFilm = undefined
    this.changed()
  }

  remove(id: string) {
    const entry = this.outgoing.get(id)
    if (!entry) return
    this.outgoing.delete(id)
    entry.track.onended = null
    const stop = () => {
      if (entry.audio) entry.audio.close()
      else entry.track.stop()
    }
    if (this.mesh && !this.closed) this.mesh.removePublication(entry, stop)
    else stop()
    if (entry.source.kind === 'share') {
      for (const other of this.outgoing.values()) {
        if (other.source.pair === id) this.remove(other.source.id)
      }
      diagnostics.log('capture stopped')
    }
    this.changed()
  }

  mute(entry: Outgoing) {
    entry.muted = !entry.muted
    entry.track.enabled = !entry.muted
    for (const peer of this.mesh!.peers.values()) void peer.refresh()
    this.changed()
  }

  gain(value: number) {
    const mic = this.source('mic')
    if (!mic?.audio) return
    mic.audio.gain.gain.value = value
    this.preferences.setGain('mic:' + mic.device, value)
    this.changed()
  }

  setOutputs(devices: Device[]) {
    this.devices = canRouteOutput() ? devices.map(device => device.id) : []
    // A repeated enumeration does not mean a refused speaker is available again.
    for (const id of this.failed) {
      if (!this.devices.includes(id)) this.failed.delete(id)
    }
    for (const mix of this.mixes.values()) {
      if (mix.output !== 'default' && !this.devices.includes(mix.output)) mix.output = ''
    }
    this.updateOutputs()
  }

  chooseOutput(id: string) {
    this.preferences.choose('output', id)
    this.failed.delete(id)
    this.updateOutputs()
  }

  private fallback(device: string) {
    this.failed.add(device)
    for (const mix of this.mixes.values()) {
      if (mix.output === device) mix.output = ''
    }
    diagnostics.log('output failed')
    this.report('That output is unavailable. Roomtone will use another available output.')
    this.updateOutputs()
  }

  private updateOutputs() {
    this.output = availableChoice(this.preferences.history.output, this.devices.filter(id => !this.failed.has(id)), '')
    for (const source of this.incoming.values()) this.update(source)
    this.changed()
  }

  private update(source: Incoming) {
    const mix = this.mixes.get(source.key) ?? defaultMix
    const output = mix.output === 'default' || this.devices.includes(mix.output) && !this.failed.has(mix.output)
      ? mix.output : ''
    source.playback?.update({...mix, output, muted: mix.muted || this.speakersMuted}, this.output, this.devices)
  }

  mix(key: string, changes: Partial<Mix>) {
    if (changes.output) this.failed.delete(changes.output)
    this.mixes.set(key, {...defaultMix, ...this.mixes.get(key), ...changes})
    const source = this.incoming.get(key)
    if (source) this.update(source)
    this.changed()
  }

  toggleSpeakers() {
    this.preferences.speakersMuted = !this.speakersMuted
    this.preferences.save()
    this.updateOutputs()
  }

  async setVideoSettings(settings: VideoSettings) {
    this.preferences.videoSettings = settings
    this.preferences.save()
    try {
      for (const entry of this.outgoing.values()) {
        if (entry.source.kind === 'camera') await entry.track.applyConstraints(cameraConstraints(settings))
        if (entry.source.kind === 'share') await entry.track.applyConstraints(screenConstraints(settings))
      }
    } catch {
      this.report('The current device cannot apply these video settings. Try a lower resolution or frame rate.')
    }
    for (const peer of this.mesh?.peers.values() ?? []) void peer.refresh()
    this.changed()
  }

  close() {
    if (this.closed) return
    this.closed = true
    this.playback.sync()
    document.removeEventListener('visibilitychange', this.onVisibility)
    this.context.onstatechange = null
    this.cancelFilm()
    for (const id of this.outgoing.keys()) this.remove(id)
    for (const source of this.incoming.values()) this.release(source)
    this.incoming.clear()
    this.mesh?.close()
    void this.context.close()
    diagnostics.log('disconnected')
    this.disconnected()
  }
}
