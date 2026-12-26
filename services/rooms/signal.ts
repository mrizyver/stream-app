import { createHash } from 'node:crypto'
import type { RoomDatabase } from './service.js'

export type Participant = { identity: string; name: string; room: string }
export interface SignalSocket {
  send(data: string): void
  close(code: number, reason: string): void
  attach(participant: Participant): void
}

const sessionMs = 60_000
const maxMessage = 128 * 1024
const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex')

export function signalHub(db: RoomDatabase) {
  const sockets = new Map<SignalSocket, Participant>()
  const waiting = new Map<SignalSocket, number>()
  const lookup = db.prepare(`
    SELECT identity, room_id, name FROM p2p_sessions
    JOIN reservations USING (identity) WHERE token_hash = ? AND expires_at > ?
  `)
  const renew = db.prepare('UPDATE reservations SET expires_at = ? WHERE identity = ?')
  const release = db.prepare('DELETE FROM reservations WHERE identity = ?')
  const touch = db.prepare('UPDATE p2p_rooms SET activity = ? WHERE room_id = ?')
  const active = db.prepare('SELECT identity FROM reservations WHERE identity = ? AND expires_at > ?')

  function send(socket: SignalSocket, message: object) {
    try { socket.send(JSON.stringify(message)) } catch { close(socket, 1011, 'Send failed') }
  }

  function broadcast(room: string, message: object, except?: SignalSocket) {
    for (const [socket, peer] of sockets) {
      if (peer.room === room && socket !== except) send(socket, message)
    }
  }

  function disconnect(socket: SignalSocket, leave = false) {
    waiting.delete(socket)
    const peer = sockets.get(socket)
    if (!peer) return
    sockets.delete(socket)
    const now = Date.now()
    if (leave || !active.get(peer.identity, now)) release.run(peer.identity)
    else renew.run(now + sessionMs, peer.identity)
    touch.run(now, peer.room)
    broadcast(peer.room, {type: 'left', identity: peer.identity})
  }

  function close(socket: SignalSocket, code: number, reason: string, leave = false) {
    disconnect(socket, leave)
    try { socket.close(code, reason) } catch { /* Already closed. */ }
  }

  function authenticate(socket: SignalSocket, token: unknown) {
    const row = typeof token === 'string' && /^[a-zA-Z0-9_-]{32}$/.test(token)
      ? lookup.get(tokenHash(token), Date.now()) : undefined
    if (!row) return close(socket, 4003, 'Invalid or expired session')
    const participant = {identity: row.identity as string, name: row.name as string, room: row.room_id as string}
    for (const [other, peer] of sockets) {
      if (peer.identity === participant.identity) close(other, 4009, 'Session replaced')
    }
    waiting.delete(socket)
    sockets.set(socket, participant)
    socket.attach(participant)
    renew.run(Date.now() + sessionMs, participant.identity)
    touch.run(Date.now(), participant.room)
    const peers = [...sockets.values()].filter(peer => peer.room === participant.room && peer !== participant)
      .map(({identity, name}) => ({identity, name}))
    send(socket, {type: 'ready', peers})
    if (sockets.has(socket)) {
      const {identity, name} = participant
      broadcast(participant.room, {type: 'joined', peer: {identity, name}}, socket)
    }
  }

  function receive(socket: SignalSocket, raw: string | ArrayBuffer) {
    if (typeof raw !== 'string' || Buffer.byteLength(raw) > maxMessage) return close(socket, 1009, 'Invalid size')
    let message: Record<string, unknown>
    try {
      message = JSON.parse(raw)
      if (!message || typeof message !== 'object' || Array.isArray(message)) throw Error()
    } catch { return close(socket, 1007, 'Invalid message') }
    const peer = sockets.get(socket)
    if (!peer) {
      if (message.type !== 'auth' || (waiting.get(socket) ?? 0) <= Date.now()) {
        return close(socket, 4003, 'Authentication required')
      }
      return authenticate(socket, message.token)
    }
    if (!active.get(peer.identity, Date.now())) return close(socket, 4003, 'Expired session', true)
    if (message.type === 'ping') {
      renew.run(Date.now() + sessionMs, peer.identity)
      return send(socket, {type: 'pong'})
    }
    if (message.type === 'leave') return close(socket, 1000, 'Left room', true)
    if (message.type !== 'signal' || typeof message.to !== 'string' || !message.data ||
        typeof message.data !== 'object' || Array.isArray(message.data)) {
      return close(socket, 1008, 'Invalid signal')
    }
    for (const [target, member] of sockets) {
      if (member.room === peer.room && member.identity === message.to && target !== socket) {
        return send(target, {type: 'signal', from: peer.identity, data: message.data})
      }
    }
  }

  function end(room: string) {
    for (const [socket, peer] of sockets) {
      if (peer.room !== room) continue
      sockets.delete(socket)
      send(socket, {type: 'ended'})
      close(socket, 4001, 'Room ended')
    }
  }

  function cleanup() {
    const now = Date.now()
    for (const [socket, expires] of waiting) {
      if (expires <= now) close(socket, 4003, 'Authentication timeout')
    }
    for (const [socket, peer] of sockets) {
      if (!active.get(peer.identity, now)) close(socket, 4003, 'Expired session', true)
    }
  }

  return {
    connect(socket: SignalSocket, peer?: Participant) {
      if (peer) sockets.set(socket, peer)
      else waiting.set(socket, Date.now() + 10_000)
    },
    receive, disconnect, end, cleanup,
    close() {
      for (const socket of [...waiting.keys(), ...sockets.keys()]) close(socket, 1001, 'Server closing')
    },
  }
}
