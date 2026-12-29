import type {JoinReply} from './contracts'
import {Peer, type Participant, type Publication} from './peer'
import type {VideoSettings} from './quality'

type Control = 'resume' | 'resumed' | 'replace' | 'leaving'
type Message =
  | {type: 'ready'; peers: Participant[]}
  | {type: 'joined'; peer: Participant}
  | {type: 'left'; identity: string}
  | {type: 'signal'; from: string; data: Parameters<Peer['signal']>[0] & {playback?: unknown; control?: Control; resumable?: boolean}}
  | {type: 'pong' | 'ended'}

export class Mesh {
  readonly peers = new Map<string, Peer>()
  readonly participants = new Map<string, Participant>()
  state = 'connecting'
  private socket?: WebSocket
  private heartbeat?: ReturnType<typeof setInterval>
  private retry?: ReturnType<typeof setTimeout>
  private timeout?: ReturnType<typeof setTimeout>
  private deadline = 0
  private readonly stoppingCameras = new Set<() => void>()
  private readonly suspended = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly resumable = new Set<string>()
  private readonly dirty = new Set<string>()
  private readonly replacements = new Map<string, number>()
  private readonly rosterChecks = new Set<string>()
  private readonly responseTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private lastPong = 0
  private closed = false
  private ready?: {resolve: () => void; reject: (error: Error) => void}

  constructor(readonly reply: JoinReply, private publications: () => Iterable<Publication>,
              private settings: () => VideoSettings, private changed: () => void,
              private fail: (error: unknown) => void, private disconnect: () => void,
              private playback?: (peer: string, message: unknown) => void,
              private reportConnection?: (detail: string) => void) {}

  connect() {
    return new Promise<void>((resolve, reject) => {
      this.ready = {resolve, reject}
      this.open()
    })
  }

  private open() {
    const socket = new WebSocket(this.reply.url)
    this.socket = socket
    this.lastPong = Date.now()
    this.timeout = setTimeout(() => socket.close(), Math.min(12000, this.deadline
      ? Math.max(0, this.deadline - Date.now()) : 12000))
    socket.onopen = () => this.send({type: 'auth', token: this.reply.token})
    socket.onmessage = event => {
      if (this.closed || socket !== this.socket) return
      try {
        this.receive(JSON.parse(event.data))
      } catch {
        this.finish(Error('Invalid message from the room service.'))
      }
    }
    this.heartbeat = setInterval(() => {
      if (Date.now() - this.lastPong > 45000) socket.close()
      else this.send({type: 'ping'})
    }, 20000)
    socket.onclose = ({code}) => {
      if (this.closed || socket !== this.socket) return
      clearInterval(this.heartbeat)
      clearTimeout(this.timeout)
      if (code === 4001 || code === 4009) return this.finish()
      if (code === 4003 || this.state === 'connecting') {
        return this.finish(Error('Unable to connect to the room. Join again.'))
      }
      this.deadline ||= Date.now() + 50000
      if (Date.now() >= this.deadline) return this.finish(Error('The room connection was lost.'))
      if (this.state !== 'reconnecting') this.log('signaling interrupted code=' + code)
      this.state = 'reconnecting'
      this.changed()
      this.retry = setTimeout(() => this.open(), 1000)
    }
  }

  private send(message: object) {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message))
  }

  protected log(detail: string) {
    this.reportConnection?.(detail)
  }

  private control(to: string, control: Control) {
    this.send({type: 'signal', to, data: {control}})
  }

  private clearSuspension(id: string) {
    clearTimeout(this.suspended.get(id))
    this.suspended.delete(id)
  }

  private canResume(id: string) {
    return this.resumable.has(id) && !this.dirty.has(id) && !!this.peers.get(id)?.healthy
  }

  // The coordinator reports a departure on every socket drop. Only retain
  // healthy media for peers that explicitly support this handshake.
  private suspend(id: string) {
    if (!this.canResume(id)) return this.remove(id)
    this.clearSuspension(id)
    this.suspended.set(id, setTimeout(() => this.remove(id), 10000))
    this.changed()
  }

  private replace(id: string, notify: boolean) {
    const person = this.participants.get(id)
    if (!person || this.closed) return
    if (this.state !== 'connected') {
      this.dirty.add(id)
      return
    }
    const attempts = (this.replacements.get(id) ?? 0) + 1
    if (attempts > 2) {
      this.remove(id)
      this.fail(Error('Direct connection failed. Try another network.'))
      return
    }
    if (notify && !this.resumable.has(id)) return this.refreshRoster(id)
    if (notify) this.control(id, 'replace')
    this.log('rebuilding direct connection attempt=' + attempts)
    this.add(person, this.peers.get(id)?.recoveryStart ?? performance.now())
    this.replacements.set(id, attempts)
  }

  private refreshRoster(id: string) {
    if (this.closed || this.state !== 'connected') return
    if (this.rosterChecks.has(id)) {
      this.remove(id)
      this.fail(Error('Direct connection failed. Try another network.'))
      return
    }
    this.rosterChecks.add(id)
    this.log('peer did not respond, refreshing room membership')
    this.socket?.close()
  }

  private resume(id: string, control: Control) {
    if (control === 'leaving') return this.remove(id)
    if (control === 'replace') return this.replace(id, false)
    if (control !== 'resume' && control !== 'resumed') return
    if (!this.canResume(id)) return this.replace(id, true)
    this.clearSuspension(id)
    if (control === 'resume') this.control(id, 'resumed')
    this.log('signaling resumed with existing media')
    this.changed()
  }

  sendPlayback(to: string, playback: import('./playback-control').PlaybackMessage) {
    return this.sendControl(to, {playback})
  }

  private sendControl(to: string, data: object) {
    if (this.closed || !this.peers.has(to) || this.suspended.has(to) || this.socket?.readyState !== WebSocket.OPEN) return false
    this.send({type: 'signal', to, data})
    return true
  }

  private receive(message: Message) {
    switch (message.type) {
      case 'ready':
        clearTimeout(this.timeout)
        if (this.deadline) this.log('signaling restored after ' + (Date.now() - this.deadline + 50000) + ' ms')
        this.deadline = 0
        this.state = 'connected'
        this.lastPong = Date.now()
        for (const id of this.peers.keys()) {
          if (!message.peers.some(person => person.identity === id)) this.remove(id)
        }
        for (const person of message.peers) {
          const id = person.identity
          if (!this.peers.has(id)) this.add(person)
          else if (this.canResume(id)) {
            this.clearSuspension(id)
            this.suspended.set(id, setTimeout(() => this.replace(id, true), 3000))
            this.control(id, 'resume')
          } else if (this.resumable.has(id)) this.replace(id, true)
          else this.add(person, this.peers.get(id)?.recoveryStart)
        }
        this.ready?.resolve()
        this.ready = undefined
        this.changed()
        break
      case 'joined':
        if (!this.suspended.has(message.peer.identity)) this.add(message.peer)
        break
      case 'left':
        this.suspend(message.identity)
        break
      case 'signal':
        if (!this.peers.has(message.from)) break
        this.clearResponseTimer(message.from)
        if (message.data.resumable === true) this.resumable.add(message.from)
        if (message.data.control) this.resume(message.from, message.data.control)
        else if ('playback' in message.data) this.playback?.(message.from, message.data.playback)
        else this.peers.get(message.from)?.signal(message.data)
        break
      case 'ended':
        this.finish()
        break
      case 'pong':
        this.lastPong = Date.now()
    }
  }

  private add(person: Participant, recoveryStart?: number) {
    const id = person.identity
    if (id === this.reply.identity) return
    this.remove(id)
    const local = new URL(this.reply.url).protocol === 'ws:'
    const peer = new Peer(person, this.reply.identity > id, local, this.settings, data => {
      if (this.peers.get(id) !== peer) return
      if (this.state !== 'connected' || this.socket?.readyState !== WebSocket.OPEN || this.suspended.has(id)) {
        this.dirty.add(id)
        return
      }
      this.send({type: 'signal', to: id, data: {...data, resumable: true}})
    }, () => {
      if (peer.healthy) {
        this.replacements.delete(id)
        this.rosterChecks.delete(id)
        this.clearResponseTimer(id)
      }
      this.changed()
    }, this.fail, () => {
      if (this.peers.get(id) === peer) this.replace(id, true)
    }, recoveryStart, detail => this.log(detail))
    this.peers.set(id, peer)
    this.participants.set(id, person)
    // A replacement may get no answer if only the other side saw a departure.
    // Refresh membership once to reconcile the room and announce us again.
    if (recoveryStart !== undefined) {
      this.responseTimers.set(id, setTimeout(() => {
        this.responseTimers.delete(id)
        if (!peer.healthy && this.peers.get(id) === peer) this.refreshRoster(id)
      }, 10000))
    }
    for (const entry of this.publications()) void peer.publish(entry).catch(() => this.replace(id, true))
    this.changed()
  }

  private clearResponseTimer(id: string) {
    clearTimeout(this.responseTimers.get(id))
    this.responseTimers.delete(id)
  }

  private remove(id: string) {
    this.clearResponseTimer(id)
    this.clearSuspension(id)
    this.resumable.delete(id)
    this.dirty.delete(id)
    this.replacements.delete(id)
    const peer = this.peers.get(id)
    if (!peer) return
    peer.close()
    this.peers.delete(id)
    this.participants.delete(id)
    this.changed()
  }

  private finish(error?: Error) {
    if (this.ready) this.ready.reject(error ?? Error('The room has ended.'))
    else if (error) this.fail(error)
    this.disconnect()
  }

  removePublication(entry: Publication, stop: () => void) {
    // When several encoders use the same camera, stopping the capture while
    // they are still attached can block the renderer. Disable output now and
    // allow the senders to detach before releasing the device.
    if (entry.source.kind !== 'camera' || this.peers.size < 2 || entry.track.readyState !== 'live') {
      stop()
      for (const peer of this.peers.values()) void peer.remove(entry)
      return
    }
    entry.track.enabled = false
    const release = () => {
      if (!this.stoppingCameras.delete(release)) return
      clearTimeout(deadline)
      stop()
    }
    this.stoppingCameras.add(release)
    // A stalled negotiation must never keep the device open.
    const deadline = setTimeout(release, 250)
    void Promise.all([...this.peers.values()].map(peer => peer.remove(entry))).then(release, release)
  }

  reconnect() {
    const ready = new Promise<void>((resolve, reject) => { this.ready = {resolve, reject} })
    this.socket?.close()
    return ready
  }

  close() {
    this.closed = true
    for (const release of this.stoppingCameras) release()
    clearInterval(this.heartbeat)
    clearTimeout(this.timeout)
    clearTimeout(this.retry)
    for (const id of this.resumable) this.control(id, 'leaving')
    this.send({type: 'leave'})
    this.socket?.close()
    for (const timer of this.suspended.values()) clearTimeout(timer)
    this.suspended.clear()
    for (const timer of this.responseTimers.values()) clearTimeout(timer)
    this.responseTimers.clear()
    this.rosterChecks.clear()
    for (const peer of this.peers.values()) peer.close()
    this.peers.clear()
    this.participants.clear()
    this.ready?.reject(Error('Room closed.'))
    this.ready = undefined
  }
}
