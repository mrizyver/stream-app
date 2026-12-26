import { once } from 'node:events'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import WebSocket from 'ws'
import { createRoomService } from './index.js'

let server: Server
let url: string
const sockets = new Set<WebSocket>()
const p2p = {transport: 'p2p'}

beforeEach(async () => {
  server = createRoomService({dbPath: ':memory:'})
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
})

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all([...sockets].map(socket => {
    const closed = once(socket, 'close')
    socket.terminate()
    return closed
  }))
  server.close()
  await once(server, 'close')
})

async function post(route: string, data: object) {
  const response = await fetch(url + '/' + route, {
    method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(data),
  })
  return {status: response.status, body: await response.json()}
}

async function connect(token?: string) {
  const socket = new WebSocket(url.replace('http:', 'ws:') + '/signal')
  sockets.add(socket)
  socket.once('close', () => sockets.delete(socket))
  const messages: object[] = []
  socket.on('message', data => messages.push(JSON.parse(data.toString())))
  await once(socket, 'open')
  const send = (message: object) => socket.send(JSON.stringify(message))
  if (token) send({type: 'auth', token})
  return {
    socket, send,
    async next() {
      if (!messages.length) await once(socket, 'message')
      return messages.shift()
    },
  }
}

it('keeps transport selection explicit and reserves exactly five seats on concurrent joins', async () => {
  expect((await post('rooms', {})).status).toBe(503)
  expect((await post('rooms', {transport: 'other'})).status).toBe(400)
  const {body: {invite}} = await post('rooms', p2p)
  expect((await post('join', {invite, name: 'Old client'})).status).toBe(409)
  const guests = Array.from({length: 6}, (_, i) => ({...p2p, invite, name: 'Guest ' + i, retryKey: randomUUID()}))
  const replies = await Promise.all(guests.map(guest => post('join', guest)))
  expect(replies.filter(result => result.status === 200)).toHaveLength(5)
  expect(replies.filter(result => result.status === 409)).toHaveLength(1)
  const index = replies.findIndex(result => result.status === 200)
  expect(await post('join', guests[index])).toEqual(replies[index])
})

it('authenticates sockets, relays only to the same room and removes ended sessions', async () => {
  const {body: {invite, hostKey}} = await post('rooms', p2p)
  const {body: other} = await post('rooms', p2p)
  const join = async (invite: string, name: string) => (await post('join', {...p2p, invite, name})).body
  const alex = await join(invite, 'Alex')
  const bea = await join(invite, 'Bea')
  const chris = await join(other.invite, 'Chris')
  const a = await connect(alex.token)
  expect(await a.next()).toEqual({type: 'ready', peers: []})
  const b = await connect(bea.token)
  expect(await b.next()).toEqual({type: 'ready', peers: [{identity: alex.identity, name: 'Alex'}]})
  expect(await a.next()).toEqual({type: 'joined', peer: {identity: bea.identity, name: 'Bea'}})
  const c = await connect(chris.token)
  expect(await c.next()).toEqual({type: 'ready', peers: []})
  const data = {description: {type: 'offer', sdp: 'v=0'}, sources: [{name: 'Mic A'}]}
  a.send({type: 'signal', to: chris.identity, data})
  a.send({type: 'signal', to: bea.identity, data, from: chris.identity})
  expect(await b.next()).toEqual({type: 'signal', from: alex.identity, data})
  c.send({type: 'ping'})
  expect(await c.next()).toEqual({type: 'pong'})
  const closed = once(a.socket, 'close')
  expect((await post('end', {hostKey})).status).toBe(200)
  expect(await a.next()).toEqual({type: 'ended'})
  expect(await b.next()).toEqual({type: 'ended'})
  expect((await closed)[0]).toBe(4001)
  expect((await post('join', {...p2p, invite, name: 'Guest'})).status).toBe(404)
  const replay = await connect(alex.token)
  expect((await once(replay.socket, 'close'))[0]).toBe(4003)
})

it('retains the participant on reconnect and releases the seat immediately on leave', async () => {
  const {body: {invite}} = await post('rooms', p2p)
  const {body: member} = await post('join', {...p2p, invite, name: 'Alex'})
  const first = await connect(member.token)
  await first.next()
  const replaced = once(first.socket, 'close')
  const second = await connect(member.token)
  expect(await second.next()).toEqual({type: 'ready', peers: []})
  expect((await replaced)[0]).toBe(4009)
  const disconnected = once(second.socket, 'close')
  second.socket.terminate()
  await disconnected
  const third = await connect(member.token)
  expect(await third.next()).toEqual({type: 'ready', peers: []})
  third.send({type: 'leave'})
  expect((await once(third.socket, 'close'))[0]).toBe(1000)
  const replay = await connect(member.token)
  expect((await once(replay.socket, 'close'))[0]).toBe(4003)
  const results = await Promise.all(Array.from({length: 5}, () => post('join', {...p2p, invite, name: 'Guest'})))
  expect(results.every(result => result.status === 200)).toBe(true)
})

it('rejects expired reservations and signaling before authentication', async () => {
  const {body: {invite}} = await post('rooms', p2p)
  const {body: member} = await post('join', {...p2p, invite, name: 'Alex'})
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000)
  const expired = await connect(member.token)
  expect((await once(expired.socket, 'close'))[0]).toBe(4003)
  const unauthenticated = await connect()
  unauthenticated.send({type: 'signal', to: member.identity, data: {}})
  expect((await once(unauthenticated.socket, 'close'))[0]).toBe(4003)
})

it('keeps seats alive only with heartbeats and prevents an expired socket reviving a token', async () => {
  const {body: {invite}} = await post('rooms', p2p)
  const {body: member} = await post('join', {...p2p, invite, name: 'Alex'})
  const socket = await connect(member.token)
  await socket.next()
  const now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 40_000)
  socket.send({type: 'ping'})
  expect(await socket.next()).toEqual({type: 'pong'})
  clock.mockReturnValue(now + 80_000)
  socket.send({type: 'ping'})
  expect(await socket.next()).toEqual({type: 'pong'})
  clock.mockReturnValue(now + 141_000)
  socket.send({type: 'ping'})
  expect((await once(socket.socket, 'close'))[0]).toBe(4003)
  const replay = await connect(member.token)
  expect((await once(replay.socket, 'close'))[0]).toBe(4003)
})
