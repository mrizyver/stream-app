import type {JoinReply} from './contracts'
import {Peer, type Participant, type Publication} from './peer'
import type {VideoSettings} from './quality'
import type {PlaybackMessage} from './playback-control'

type Message =
  | {type: 'ready'; peers: Participant[]}
  | {type: 'joined'; peer: Participant}
  | {type: 'left'; identity: string}
  | {type: 'signal'; from: string; data: Parameters<Peer['signal']>[0] & {playback?: unknown}}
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
  private lastPong = 0
  private closed = false
  private ready?: {resolve: () => void; reject: (error: Error) => void}

  constructor(readonly reply: JoinReply, private publications: () => Iterable<Publication>,
              private settings: () => VideoSettings, private changed: () => void,
              private fail: (error: unknown) => void, private disconnect: () => void,
              private playback: (peer: string, message: unknown) => void) {}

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
      this.state = 'reconnecting'
      this.changed()
      this.retry = setTimeout(() => this.open(), 1000)
    }
  }

  private send(message: object) {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message))
  }

  sendPlayback(to: string, playback: PlaybackMessage) {
    if (this.closed || !this.peers.has(to) || this.socket?.readyState !== WebSocket.OPEN) return false
    this.send({type: 'signal', to, data: {playback}})
    return true
  }

  private receive(message: Message) {
    switch (message.type) {
      case 'ready':
        clearTimeout(this.timeout)
        this.deadline = 0
        this.state = 'connected'
        this.lastPong = Date.now()
        for (const id of this.peers.keys()) this.remove(id)
        for (const person of message.peers) this.add(person)
        this.ready?.resolve()
        this.ready = undefined
        this.changed()
        break
      case 'joined':
        this.add(message.peer)
        break
      case 'left':
        this.remove(message.identity)
        break
      case 'signal':
        if (!this.peers.has(message.from)) break
        if ('playback' in message.data) this.playback(message.from, message.data.playback)
        else this.peers.get(message.from)?.signal(message.data)
        break
      case 'ended':
        this.finish()
        break
      case 'pong':
        this.lastPong = Date.now()
    }
  }

  private add(person: Participant) {
    const id = person.identity
    if (id === this.reply.identity) return
    this.remove(id)
    const local = new URL(this.reply.url).protocol === 'ws:'
    const peer = new Peer(person, this.reply.identity > id, local, this.settings,
      data => this.send({type: 'signal', to: id, data}), this.changed, this.fail)
    this.peers.set(id, peer)
    this.participants.set(id, person)
    for (const entry of this.publications()) void peer.publish(entry)
    this.changed()
  }

  private remove(id: string) {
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

  reconnect() {
    const ready = new Promise<void>((resolve, reject) => { this.ready = {resolve, reject} })
    this.socket?.close()
    return ready
  }

  close() {
    this.closed = true
    clearInterval(this.heartbeat)
    clearTimeout(this.timeout)
    clearTimeout(this.retry)
    this.send({type: 'leave'})
    this.socket?.close()
    for (const peer of this.peers.values()) peer.close()
    this.peers.clear()
    this.participants.clear()
    this.ready?.reject(Error('Room closed.'))
    this.ready = undefined
  }
}
