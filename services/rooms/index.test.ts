import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import { RoomServiceClient, TokenVerifier } from 'livekit-server-sdk'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRoomService } from './index.js'

const credentials = {
  url: 'ws://127.0.0.1:7880',
  apiKey: 'test-key',
  apiSecret: 'test-secret-for-local-room-service-tests',
}
let directory: string
let server: Server
let roomName: string
let participants: string[]

async function start(trustLoopbackProxy = false, minimumVersion?: string, latestVersion?: string) {
  server = createRoomService({ ...credentials, dbPath: join(directory, 'rooms.sqlite'), trustLoopbackProxy, minimumVersion, latestVersion })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
}

async function stop() {
  server.close()
  await once(server, 'close')
}

function localUrl(path: string) {
  const { port } = server.address() as AddressInfo
  return `http://127.0.0.1:${port}/${path}`
}

async function post(path: string, body: object, realIp?: string, version?: string) {
  const response = await fetch(localUrl(path), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(realIp ? {'X-Real-IP': realIp} : {}),
      ...(version ? {'X-Roomtone-Version': version} : {}) },
    body: JSON.stringify(body),
  })
  return { status: response.status, body: await response.json(), headers: response.headers }
}

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'call-rooms-'))
  participants = []
  vi.spyOn(RoomServiceClient.prototype, 'createRoom').mockImplementation(async options => {
    roomName = options.name
    return {} as Awaited<ReturnType<RoomServiceClient['createRoom']>>
  })
  vi.spyOn(RoomServiceClient.prototype, 'listParticipants').mockImplementation(async () =>
    participants.map(identity => ({ identity })) as Awaited<ReturnType<RoomServiceClient['listParticipants']>>,
  )
  vi.spyOn(RoomServiceClient.prototype, 'deleteRoom').mockResolvedValue(undefined)
  await start()
})

afterEach(async () => {
  await stop()
  vi.useRealTimers()
  vi.restoreAllMocks()
  rmSync(directory, { recursive: true, force: true })
})

describe('room service', () => {
  it('reports the update policy without creating a room or requiring the current version', async () => {
    expect((await post('version', {})).body).toEqual({})
    await stop()
    await start(false, '1.10.0', '1.11.0')
    const policy = await post('version', {})
    expect(policy.status).toBe(200)
    expect(policy.headers.get('cache-control')).toBe('no-store')
    expect(policy.body).toEqual({minimumVersion: '1.10.0', latestVersion: '1.11.0'})
    expect((await post('version', {invite: 'unexpected'})).status).toBe(400)
    expect(RoomServiceClient.prototype.createRoom).not.toHaveBeenCalled()
  })

  it('requires a compatible version only for new admissions when a minimum is set', async () => {
    await stop()
    await start(false, '1.10.0')
    const create = {transport: 'p2p'}
    const admit = (path: string, body: object, version?: string) => post(path, body, undefined, version)
    for (const version of [undefined, '1.9.9', '1.10.0-beta', 'invalid']) {
      const response = await admit('rooms', create, version)
      expect(response.status).toBe(409)
      expect(response.body.minimumVersion).toBe('1.10.0')
      expect(response.headers.get('cache-control')).toBe('no-store')
    }
    const {body: room} = await admit('rooms', create, '1.10.0')
    const guest = {...create, name: 'Viewer', invite: room.invite}
    for (let i = 0; i < 5; i++) expect((await admit('join', guest, '1.9.9')).status).toBe(409)
    expect((await admit('join', guest, '2.0.0')).status).toBe(200)
    expect((await post('rotate', {hostKey: room.hostKey})).status).toBe(200)
    expect((await post('end', {hostKey: room.hostKey})).status).toBe(200)
  })

  it('serves the invitation landing page without sending the fragment to the server', async () => {
    const url = localUrl('join')
    const page = await fetch(url + '#' + 'a'.repeat(32))
    expect(page.status).toBe(200)
    expect(page.headers.get('referrer-policy')).toBe('no-referrer')
    const html = await page.text()
    expect(html).toContain('src="/join.js"')
    expect(html).toContain('href="/join.css"')
    expect(html).toContain('Open desktop app')
    expect(html).toContain('Open in browser')
    expect(html).toContain('href="https://roomtone-downloads.pages.dev/"')
    expect(html).not.toContain('a'.repeat(32))
    const script = await (await fetch(url + '.js')).text()
    expect(script).toContain('location.hash')
    expect(script).toContain('https://roomtone-web-9eu.pages.dev/join?client=web#')
    expect(script).toContain('roomtone://join/')
    expect((await fetch(url + '.css')).headers.get('content-type')).toContain('text/css')
    expect(RoomServiceClient.prototype.createRoom).not.toHaveBeenCalled()
  })
  it('creates a bounded room and signs only participant permissions', async () => {
    const { body: room, headers } = await post('rooms', {})
    expect(headers.get('cache-control')).toBe('no-store')
    expect(RoomServiceClient.prototype.createRoom).toHaveBeenCalledWith(
      expect.objectContaining({ name: roomName, maxParticipants: 5 }),
    )
    expect(room.invite).not.toBe(room.hostKey)
    expect((await post('join', {transport: 'p2p', invite: room.invite, name: 'Sam'})).status).toBe(409)
    const { status, body, headers: joinHeaders } = await post('join', { invite: room.invite, name: '  Sam  ' })
    expect(joinHeaders.get('cache-control')).toBe('no-store')
    expect(status).toBe(200)
    expect(body.url).toBe(credentials.url)
    const verifier = new TokenVerifier(credentials.apiKey, credentials.apiSecret)
    const claims = await verifier.verify(body.token)
    expect(claims.sub).toBe(body.identity)
    expect(claims.name).toBe('Sam')
    expect(claims.video).toEqual({
      room: roomName, roomJoin: true, canPublish: true, canSubscribe: true, canPublishData: false,
    })
    expect(claims.exp).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + 60)
  })

  it('rejects malformed or oversized bodies before provisioning a room', async () => {
    const url = localUrl('rooms')
    const send = (body: string, contentType = 'application/json') =>
      fetch(url, { method: 'POST', headers: { 'Content-Type': contentType }, body })
    expect((await fetch(url)).status).toBe(405)
    expect((await send('{}', 'text/plain')).status).toBe(415)
    for (const body of ['{', 'null', '[]', '"string"', '{"name":"Sam"}']) {
      expect((await send(body)).status).toBe(400)
    }
    // The limit counts UTF-8 bytes rather than JS string length.
    expect((await send(JSON.stringify({ value: 'é'.repeat(2048) }))).status).toBe(413)
    expect((await send('{}' + ' '.repeat(4095))).status).toBe(413)
    expect(RoomServiceClient.prototype.createRoom).not.toHaveBeenCalled()
    expect((await send('{}' + ' '.repeat(4094), 'Application/JSON; charset=utf-8')).status).toBe(200)
  })

  it('rolls back a newly provisioned LiveKit room if local persistence fails', async () => {
    const db = new DatabaseSync(join(directory, 'rooms.sqlite'))
    try {
      db.exec("CREATE TRIGGER reject_room BEFORE INSERT ON rooms BEGIN SELECT RAISE(ABORT, 'storage failure'); END")
      const result = await post('rooms', {})
      expect(result.status).toBe(503)
      expect(result.body).toEqual({ error: 'Room service temporarily unavailable' })
      expect(RoomServiceClient.prototype.deleteRoom).toHaveBeenCalledWith(roomName)
      expect(db.prepare('SELECT id FROM rooms').all()).toEqual([])
    } finally {
      db.close()
    }
  })

  it('reserves the five seats across concurrent joins and a service restart', async () => {
    const { body: { invite } } = await post('rooms', {})
    const attempts = await Promise.all(Array.from({ length: 10 }, (_, n) =>
      post('join', { invite, name: `Guest ${n}` }),
    ))
    expect(attempts.filter(result => result.status === 200)).toHaveLength(5)
    expect(attempts.filter(result => result.status === 409)).toHaveLength(5)
    const joined = attempts.find(result => result.status === 200)!
    participants = [joined.body.identity]
    await stop()
    await start()
    expect((await post('join', { invite, name: 'New guest' })).status).toBe(409)
    const now = Date.now()
    vi.spyOn(Date, 'now').mockReturnValue(now + 61_000)
    for (let i = 0; i < 4; i++) {
      expect((await post('join', { invite, name: 'New guest' })).status).toBe(200)
    }
    expect((await post('join', { invite, name: 'Overflow' })).status).toBe(409)
  })

  it('keeps the host key private and invalidates past invitations on rotation', async () => {
    const { body: { invite, hostKey } } = await post('rooms', {})
    expect((await post('join', { invite: hostKey, name: 'Sam' })).status).toBe(404)
    expect((await post('rotate', { hostKey: invite })).status).toBe(404)
    expect((await post('end', { hostKey: invite })).status).toBe(404)
    const rotated = await post('rotate', { hostKey })
    expect(rotated.status).toBe(200)
    expect((await post('join', { invite, name: 'A' })).status).toBe(404)
    expect((await post('join', { invite: rotated.body.invite, name: 'A' })).status).toBe(200)
    expect((await post('end', { hostKey })).status).toBe(200)
    expect(RoomServiceClient.prototype.deleteRoom).toHaveBeenCalledWith(roomName)
    expect((await post('join', { invite: rotated.body.invite, name: 'A' })).status).toBe(404)
  })

  it.each(['rotate', 'end'])('rejects an in-flight join after %s invalidates its invite', async action => {
    const { body: { invite, hostKey } } = await post('rooms', {})
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    let started!: () => void
    const lookup = new Promise<void>(resolve => { started = resolve })
    vi.mocked(RoomServiceClient.prototype.listParticipants).mockImplementationOnce(async () => {
      started()
      await pending
      return []
    })
    const joining = post('join', { invite, name: 'Sam', retryKey: randomUUID() })
    await lookup
    try {
      expect((await post(action, { hostKey })).status).toBe(200)
    } finally {
      release()
    }
    const result = await joining
    expect(result.status).toBe(404)
    expect(result.body).not.toHaveProperty('token')
  })

  it('rejects a stale participant snapshot without consuming the remaining seat', async () => {
    const { body: { invite } } = await post('rooms', {})
    participants = ['one', 'two', 'three', 'four']
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    vi.mocked(RoomServiceClient.prototype.listParticipants).mockImplementationOnce(async () => {
      clock.mockReturnValue(now + 60_001)
      return []
    })
    const request = { invite, name: 'Sam' }
    expect((await post('join', request)).status).toBe(503)
    expect((await post('join', request)).status).toBe(200)
    expect((await post('join', request)).status).toBe(409)
  })

  it('counts reservations that expire during a participant lookup against its original snapshot', async () => {
    const { body: { invite } } = await post('rooms', {})
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    const request = { invite, name: 'Sam' }
    expect((await post('join', request)).status).toBe(200)
    participants = ['one', 'two', 'three', 'four']
    clock.mockReturnValue(now + 59_999)
    vi.mocked(RoomServiceClient.prototype.listParticipants).mockImplementationOnce(async () => {
      clock.mockReturnValue(now + 60_000)
      return participants.map(identity => ({ identity })) as Awaited<ReturnType<RoomServiceClient['listParticipants']>>
    })
    expect((await post('join', request)).status).toBe(409)
    expect((await post('join', request)).status).toBe(200)
  })

  it('fails closed when LiveKit deletion fails and allows the host to retry', async () => {
    const { body: { invite, hostKey } } = await post('rooms', {})
    vi.mocked(RoomServiceClient.prototype.deleteRoom).mockRejectedValueOnce(new Error('offline'))
    expect((await post('end', { hostKey })).status).toBe(503)
    expect((await post('join', { invite, name: 'Sam' })).status).toBe(404)
    expect((await post('rotate', { hostKey })).status).toBe(404)
    // The first deletion may have succeeded remotely despite a lost response.
    vi.mocked(RoomServiceClient.prototype.deleteRoom).mockRejectedValueOnce(
      Object.assign(new Error('room not found'), { code: 'not_found' }),
    )
    expect((await post('end', { hostKey })).status).toBe(200)
    expect((await post('end', { hostKey })).status).toBe(404)
  })

  it('does not recreate a room that expired in LiveKit', async () => {
    const { body: { invite } } = await post('rooms', {})
    vi.mocked(RoomServiceClient.prototype.listParticipants).mockRejectedValueOnce(
      Object.assign(new Error('room not found'), { code: 'not_found' }),
    )
    expect((await post('join', { invite, name: 'Sam' })).status).toBe(410)
    expect((await post('join', { invite, name: 'Sam' })).status).toBe(404)
    expect(RoomServiceClient.prototype.createRoom).toHaveBeenCalledTimes(1)
  })

  it('rejects invalid names, credentials and oversized requests', async () => {
    const { body: { invite } } = await post('rooms', {})
    expect((await post('join', { invite, name: '  ' })).status).toBe(400)
    expect((await post('join', { invite: 'bad', name: 'Sam' })).status).toBe(400)
    expect((await post('join', { invite, name: 'x'.repeat(5000) })).status).toBe(413)
    expect((await post('join', { invite, name: 'Sam', retryKey: 'short' })).status).toBe(400)
    for (const name of ['x'.repeat(65), 'Sam\u0000Lee', 'Sam\u007fLee', ['Sam']]) {
      expect((await post('join', { invite, name })).status).toBe(400)
    }
    expect(RoomServiceClient.prototype.listParticipants).not.toHaveBeenCalled()
    expect((await post('join', { invite, name: 'x'.repeat(64) })).status).toBe(200)
  })

  it('uses a single seat for concurrent retries and retains its deadline after a restart', async () => {
    const { body: { invite, hostKey } } = await post('rooms', {})
    const request = { invite, name: 'Sam', retryKey: randomUUID() }
    const attempts = await Promise.all(Array.from({ length: 8 }, () => post('join', request)))
    expect(attempts.every(result => result.status === 200)).toBe(true)
    const identity = attempts[0].body.identity
    expect(attempts.every(result => result.body.identity === identity)).toBe(true)
    const verifier = new TokenVerifier(credentials.apiKey, credentials.apiSecret)
    expect((await verifier.verify(attempts[0].body.token)).sub).toBe(identity)
    expect((await post('join', { ...request, name: 'Other' })).status).toBe(409)
    await stop()
    await start()
    participants = [identity, 'one', 'two', 'three', 'four']
    expect((await post('join', request)).body.identity).toBe(identity)
    expect((await post('join', { ...request, retryKey: randomUUID() })).status).toBe(409)
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000)
    expect((await post('join', request)).status).toBe(409)
    expect((await post('end', { hostKey })).status).toBe(200)
    expect((await post('join', request)).status).toBe(404)
  })

  it('scopes retries to the invite and never extends a grant with less than a second left', async () => {
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    const { body: { invite, hostKey } } = await post('rooms', {})
    const request = { invite, name: 'Sam', retryKey: randomUUID() }
    const original = await post('join', request)
    expect(original.status).toBe(200)
    clock.mockReturnValue(now + 59_000)
    const retry = await post('join', { ...request, name: ' Sam ' })
    expect(retry.status).toBe(200)
    expect(retry.body.identity).toBe(original.body.identity)
    clock.mockReturnValue(now + 59_001)
    expect((await post('join', request)).status).toBe(409)
    const rotated = await post('rotate', { hostKey })
    expect((await post('join', request)).status).toBe(404)
    const fresh = await post('join', { ...request, invite: rotated.body.invite })
    expect(fresh.status).toBe(200)
    expect(fresh.body.identity).not.toBe(original.body.identity)
  })

  it('migrates existing rooms and expires invites exactly 24 hours after creation or rotation', async () => {
    await stop()
    const db = new DatabaseSync(join(directory, 'rooms.sqlite'))
    db.exec('DROP TABLE rooms; CREATE TABLE rooms (id TEXT PRIMARY KEY, invite_hash TEXT UNIQUE, host_hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL)')
    const invite = 'i'.repeat(32)
    const hostKey = 'h'.repeat(32)
    const hash = (value: string) => createHash('sha256').update(value).digest('hex')
    const now = Date.now()
    db.prepare('INSERT INTO rooms VALUES (?, ?, ?, ?)').run(randomUUID(), hash(invite), hash(hostKey), now)
    db.close()
    await start()
    const day = 24 * 60 * 60 * 1000
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + day - 1)
    expect((await post('join', { invite, name: 'Sam' })).status).toBe(200)
    clock.mockReturnValue(now + day)
    expect((await post('join', { invite, name: 'Sam' })).status).toBe(404)
    const rotated = await post('rotate', { hostKey })
    expect((await post('join', { invite: rotated.body.invite, name: 'Sam' })).status).toBe(200)
    clock.mockReturnValue(now + day * 2)
    expect((await post('join', { invite: rotated.body.invite, name: 'Sam' })).status).toBe(404)
  })

  it('limits requests per peer and resets the limit after a minute', async () => {
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    for (let i = 0; i < 60; i++) expect((await post('join', {})).status).toBe(400)
    const rateLimited = await post('rooms', {}, '203.0.113.1')
    expect(rateLimited.status).toBe(429)
    expect(rateLimited.headers.get('retry-after')).toBe('60')
    expect(RoomServiceClient.prototype.createRoom).not.toHaveBeenCalled()
    clock.mockReturnValue(now + 60_000)
    expect((await post('rooms', {})).status).toBe(200)
  })

  it('uses a single validated IP per client only behind the trusted loopback proxy', async () => {
    await stop()
    await start(true)
    vi.spyOn(Date, 'now').mockReturnValue(Date.now())
    for (let i = 0; i < 60; i++) expect((await post('join', {}, '203.0.113.1')).status).toBe(400)
    expect((await post('join', {}, '203.0.113.1')).status).toBe(429)
    expect((await post('join', {}, '2001:db8::1')).status).toBe(400)
    for (let i = 0; i < 60; i++) expect((await post('join', {}, 'invalid')).status).toBe(400)
    expect((await post('join', {}, '203.0.113.2, 203.0.113.3')).status).toBe(429)
    expect((await post('join', {})).status).toBe(429)
  })

  it('only removes stale rooms after a successful LiveKit lookup', async () => {
    await stop()
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    await start()
    const { body: { invite } } = await post('rooms', {})
    const list = vi.spyOn(RoomServiceClient.prototype, 'listRooms')
      .mockRejectedValueOnce(new Error('offline')).mockResolvedValue([])
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 16 * 60_000)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(list).toHaveBeenCalledWith([roomName])
    expect((await post('join', { invite, name: 'Sam' })).status).toBe(200)
    await vi.advanceTimersByTimeAsync(60_000)
    expect((await post('join', { invite, name: 'Sam' })).status).toBe(404)
  })
})
