import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { AccessToken, RoomServiceClient } from 'livekit-server-sdk'
import { signalHub } from './signal.js'
import {isVersion, meetsMinimum} from '../../packages/roomtone-call/versions.js'
import {invitationMarkup, invitationScript, invitationStyles} from '../../packages/roomtone-call/invitation-page.js'

export interface Credentials {
  minimumVersion?: string
  latestVersion?: string
  url?: string
  apiKey?: string
  apiSecret?: string
}

type Value = string | number | null
type Row = Record<string, unknown>
export interface RoomDatabase {
  exec(sql: string): void
  transaction<T>(callback: () => T): T
  prepare(sql: string): {
    get(...values: Value[]): Row | undefined
    all(...values: Value[]): Row[]
    run(...values: Value[]): unknown
  }
}

export interface RoomRequest {
  clientVersion?: string
  method: string
  url: string
  peer: string
  contentType?: string
  body: AsyncIterable<Uint8Array> | Iterable<Uint8Array>
  discard?: () => void
}

const capacity = 5
const tokenSeconds = 60
const idleSeconds = 15 * 60
export const inviteLifetime = 24 * 60 * 60 * 1000
const rateWindow = 60_000
const requestsPerMinute = 60
const maxBodyBytes = 4096

class RequestError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

function code() {
  return randomBytes(24).toString('base64url')
}

function digest(value: unknown) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{32}$/.test(value)) {
    throw new RequestError(400, 'Invalid room code')
  }
  return createHash('sha256').update(value).digest('hex')
}

function retryDigest(key: unknown, invite: string) {
  if (key === undefined) return null
  if (typeof key !== 'string' || !/^[a-zA-Z0-9_-]{16,128}$/.test(key)) {
    throw new RequestError(400, 'Invalid retry key')
  }
  return createHash('sha256').update(invite).update(key).digest('hex')
}

async function readBody(request: RoomRequest): Promise<Record<string, unknown>> {
  if (request.contentType?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new RequestError(415, 'Expected application/json')
  }
  const chunks: Uint8Array[] = []
  let bytes = 0
  for await (const chunk of request.body) {
    bytes += chunk.length
    if (bytes > maxBodyBytes) {
      request.discard?.()
      throw new RequestError(413, 'Request too large')
    }
    chunks.push(chunk)
  }
  let body: unknown
  try {
    body = JSON.parse(new TextDecoder().decode(Buffer.concat(chunks)))
  } catch {
    throw new RequestError(400, 'Invalid JSON')
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new RequestError(400, 'Expected a JSON object')
  }
  return body as Record<string, unknown>
}

function respond(status: number, body: object) {
  return Response.json(body, { status, headers: {
    'Cache-Control': 'no-store',
    ...(status === 429 ? { 'Retry-After': String(rateWindow / 1000) } : {}),
  } })
}

function roomMissing(error: unknown) {
  return error instanceof Error && 'code' in error && error.code === 'not_found'
}

export function createRooms({ url, apiKey, apiSecret, minimumVersion, latestVersion }: Credentials, db: RoomDatabase) {
  if (minimumVersion !== undefined && !isVersion(minimumVersion)) throw Error('Invalid minimum Roomtone version')
  if (latestVersion !== undefined && (!isVersion(latestVersion) ||
      (minimumVersion && !meetsMinimum(latestVersion, minimumVersion)))) {
    throw Error('Invalid latest Roomtone version')
  }
  let livekit: RoomServiceClient | undefined
  if (url || apiKey || apiSecret) {
    const endpoint = new URL(url ?? '')
    if (!['ws:', 'wss:'].includes(endpoint.protocol) || !apiKey || !apiSecret) {
      throw new Error('Expected a LiveKit WebSocket URL and server credentials')
    }
    endpoint.protocol = endpoint.protocol === 'wss:' ? 'https:' : 'http:'
    livekit = new RoomServiceClient(endpoint.href.replace(/\/$/, ''), apiKey, apiSecret)
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS rooms (
      id TEXT PRIMARY KEY,
      invite_hash TEXT UNIQUE,
      host_hash TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL,
      invite_expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS reservations (
      room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
      identity TEXT PRIMARY KEY,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS reservations_by_room ON reservations(room_id, expires_at);
    CREATE TABLE IF NOT EXISTS join_retries (
      retry_hash TEXT PRIMARY KEY,
      identity TEXT NOT NULL REFERENCES reservations(identity) ON DELETE CASCADE,
      name_hash TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS p2p_rooms (
      room_id TEXT PRIMARY KEY REFERENCES rooms(id) ON DELETE CASCADE,
      activity INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS p2p_sessions (
      identity TEXT PRIMARY KEY REFERENCES reservations(identity) ON DELETE CASCADE,
      token_hash TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL
    );
  `)
  const signals = signalHub(db)
  const isP2p = db.prepare('SELECT 1 FROM p2p_rooms WHERE room_id = ?')
  const addP2p = db.prepare('INSERT INTO p2p_rooms VALUES (?, ?)')
  const addSession = db.prepare('INSERT INTO p2p_sessions VALUES (?, ?, ?)')
  const byInvite = db.prepare('SELECT id FROM rooms WHERE invite_hash = ? AND invite_expires_at > ?')
  const byHost = db.prepare('SELECT id, invite_hash FROM rooms WHERE host_hash = ?')
  const removeRoom = db.prepare('DELETE FROM rooms WHERE id = ?')
  const expire = db.prepare('DELETE FROM reservations WHERE expires_at <= ?')
  const active = db.prepare('SELECT identity FROM reservations WHERE room_id = ? AND expires_at > ?')
  const reserve = db.prepare('INSERT INTO reservations VALUES (?, ?, ?)')
  const retry = db.prepare(`
    SELECT identity, expires_at, name_hash FROM join_retries
    JOIN reservations USING (identity) WHERE retry_hash = ?
  `)
  const remember = db.prepare('INSERT INTO join_retries VALUES (?, ?, ?)')
  const windows = new Map<string, { until: number; count: number }>()

  function limit(address: string) {
    const now = Date.now()
    const bucket = windows.get(address)
    if (!bucket || bucket.until <= now) {
      windows.set(address, { until: now + rateWindow, count: 1 })
      return
    }
    if (++bucket.count > requestsPerMinute) throw new RequestError(429, 'Too many requests. Try again in a minute.')
  }

  function requireLiveKit() {
    if (!livekit) throw new RequestError(503, 'This server requires a client with peer-to-peer support.')
    return livekit
  }

  async function createRoom(p2p: boolean) {
    const id = randomUUID()
    const invite = code()
    const hostKey = code()
    if (!p2p) await requireLiveKit().createRoom({
      name: id,
      maxParticipants: capacity,
      emptyTimeout: idleSeconds,
      departureTimeout: idleSeconds,
    })
    try {
      const now = Date.now()
      db.transaction(() => {
        db.prepare('INSERT INTO rooms (id, invite_hash, host_hash, created_at, invite_expires_at) VALUES (?, ?, ?, ?, ?)')
          .run(id, digest(invite), digest(hostKey), now, now + inviteLifetime)
        if (p2p) addP2p.run(id, now)
      })
    } catch (error) {
      if (!p2p) await requireLiveKit().deleteRoom(id)
      throw error
    }
    return { invite, hostKey }
  }

  async function join(body: Record<string, unknown>) {
    const invite = digest(body.invite)
    const name = typeof body.name === 'string' ? body.name.trim() : ''
    if (!name || name.length > 64 || /[\x00-\x1f\x7f]/.test(name)) {
      throw new RequestError(400, 'Enter a display name of 1–64 characters')
    }
    const key = retryDigest(body.retryKey, invite)
    const nameHash = createHash('sha256').update(name).digest('hex')
    const room = byInvite.get(invite, Date.now())
    if (!room) throw new RequestError(404, 'Invalid or expired invite')
    const id = room.id as string
    const p2p = !!isP2p.get(id)
    if (p2p !== (body.transport === 'p2p')) {
      throw new RequestError(409, 'This invitation requires a different version of Roomtone.')
    }

    // Include grants that could still have been valid when the participant snapshot began.
    const snapshotAt = Date.now()
    let connected: { identity: string }[] = []
    try {
      if (!p2p) connected = await requireLiveKit().listParticipants(id)
    } catch (error) {
      if (!roomMissing(error)) throw error
      removeRoom.run(id)
      throw new RequestError(410, 'This room has expired')
    }
    if (Date.now() - snapshotAt > tokenSeconds * 1000) {
      throw new RequestError(503, 'Room lookup timed out. Try again.')
    }
    // A retry can recover a session without persisting its bearer token.
    const tokenFor = (identity: string) => key
      ? createHash('sha256').update('roomtone-p2p:').update(key).update(identity).digest('base64url').slice(0, 32)
      : code()
    const {identity, expiresAt, token: sessionToken} = db.transaction(() => {
      // Recheck the invite after the network call so end/rotate can invalidate in-flight joins.
      if (byInvite.get(invite, Date.now())?.id !== id) throw new RequestError(404, 'Invalid or expired invite')
      const previous = key && retry.get(key)
      if (previous) {
        if (previous.name_hash !== nameHash) throw new RequestError(409, 'Retry key already used with a different name')
        const identity = previous.identity as string
        return { identity, expiresAt: previous.expires_at as number, token: p2p ? tokenFor(identity) : undefined }
      } else {
        const occupied = new Set(connected.map(participant => participant.identity))
        for (const row of active.all(id, snapshotAt)) occupied.add(row.identity as string)
        if (occupied.size >= capacity) throw new RequestError(409, 'This room already has five participants')
        const identity = randomUUID()
        const expiresAt = Date.now() + tokenSeconds * 1000
        reserve.run(id, identity, expiresAt)
        if (key) remember.run(key, identity, nameHash)
        const token = p2p ? tokenFor(identity) : undefined
        if (token) addSession.run(identity, digest(token), name)
        return { identity, expiresAt, token }
      }
    })
    // Retries reuse the seat and its original deadline. Never persist bearer tokens.
    const ttl = Math.floor((expiresAt - Date.now()) / 1000)
    if (ttl < 1) throw new RequestError(409, 'Join attempt expired. Start a new join.')
    if (p2p) return { transport: 'p2p', identity, token: sessionToken }
    const access = new AccessToken(apiKey, apiSecret, { identity, name, ttl })
    access.addGrant({ room: id, roomJoin: true, canPublish: true, canSubscribe: true, canPublishData: false })
    const token = await access.toJwt()
    if (byInvite.get(invite, Date.now())?.id !== id) throw new RequestError(404, 'Invalid or expired invite')
    return { url, token, identity }
  }

  async function manage(body: Record<string, unknown>, end: boolean) {
    const room = byHost.get(digest(body.hostKey))
    if (!room || (!end && room.invite_hash === null)) throw new RequestError(404, 'Invalid or expired host key')
    const id = room.id as string
    if (end) {
      if (isP2p.get(id)) {
        removeRoom.run(id)
        signals.end(id)
        return {}
      }
      const livekit = requireLiveKit()
      // A failed deletion leaves the invite disabled and the host key usable for a retry.
      db.prepare('UPDATE rooms SET invite_hash = NULL WHERE id = ?').run(id)
      try {
        await livekit.deleteRoom(id)
      } catch (error) {
        if (!roomMissing(error)) throw error
      }
      removeRoom.run(id)
      return {}
    }
    const invite = code()
    db.prepare('UPDATE rooms SET invite_hash = ?, invite_expires_at = ? WHERE id = ?')
      .run(digest(invite), Date.now() + inviteLifetime, id)
    return { invite }
  }

  async function handle(request: RoomRequest): Promise<Response> {
    try {
      if (request.method === 'GET' && request.url === '/join') {
        const headers = {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'Referrer-Policy': 'no-referrer',
          'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; base-uri 'none'; frame-ancestors 'none'",
        }
        return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8">
          <meta name="viewport" content="width=device-width, initial-scale=1">
          <title>Roomtone invitation</title><link rel="stylesheet" href="/join.css"></head>
          <body><main class="invitation">${invitationMarkup}</main>
          <script src="/join.js"></script></body></html>`, { headers })
      }
      if (request.method === 'GET' && request.url === '/join.css') {
        const headers = {'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': 'no-store'}
        return new Response('body { margin: 0; background: #101318 } ' + invitationStyles, { headers })
      }
      if (request.method === 'GET' && request.url === '/join.js') {
        const headers = {'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store'}
        return new Response(invitationScript, { headers })
      }
      if (request.method !== 'POST') throw new RequestError(405, 'Use POST')
      limit(request.peer)
      const body = await readBody(request)
      if (request.url === '/version') {
        if (Object.keys(body).length) throw new RequestError(400, 'Unexpected version field')
        return respond(200, {latestVersion, minimumVersion})
      }
      // Only new admissions need a compatible client. Hosts can still end
      // a room and connected peers can resume their existing sessions.
      if (minimumVersion && (request.url === '/rooms' || request.url === '/join') &&
          !meetsMinimum(request.clientVersion, minimumVersion)) {
        return respond(409, {
          error: `Update Roomtone to v${minimumVersion} or later to create or join a room.`,
          minimumVersion,
          latestVersion,
        })
      }
      if (body.transport !== undefined && body.transport !== 'p2p') {
        throw new RequestError(400, 'Unknown transport')
      }
      switch (request.url) {
        case '/rooms':
          if (Object.keys(body).some(key => key !== 'transport')) throw new RequestError(400, 'Unexpected room field')
          return respond(200, await createRoom(body.transport === 'p2p'))
        case '/join':
          return respond(200, await join(body))
        case '/rotate':
          return respond(200, await manage(body, false))
        case '/end':
          return respond(200, await manage(body, true))
        default:
          throw new RequestError(404, 'Unknown endpoint')
      }
    } catch (error) {
      if (error instanceof RequestError) {
        return respond(error.status, { error: error.message })
      }
      return respond(503, { error: 'Room service temporarily unavailable' })
    }
  }
  // Keep the reservation table bounded even if an invite is never used again.
  // Keep expired rows for one more TTL so a concurrent join can reconcile its snapshot.
  let closed = false
  let sweeping = false
  let cursor = ''
  const candidates = db.prepare(`
    SELECT id FROM rooms WHERE created_at <= ? AND id > ?
    AND id NOT IN (SELECT room_id FROM p2p_rooms) ORDER BY id LIMIT 100
  `)
  const staleP2p = db.prepare(`
    DELETE FROM rooms WHERE id IN (SELECT room_id FROM p2p_rooms WHERE activity <= ?)
    AND id NOT IN (SELECT room_id FROM reservations WHERE expires_at > ?)
  `)
  async function cleanup() {
    const now = Date.now()
    signals.cleanup()
    staleP2p.run(now - idleSeconds * 1000, now)
    expire.run(now - tokenSeconds * 1000)
    for (const [address, bucket] of windows) if (bucket.until <= now) windows.delete(address)
    if (sweeping) return
    const ids = candidates.all(now - idleSeconds * 1000, cursor).map(row => row.id as string)
    cursor = ids.length === 100 ? ids[ids.length - 1] : ''
    if (!ids.length || !livekit) return
    sweeping = true
    try {
      const live = new Set((await livekit.listRooms(ids)).map(room => room.name))
      if (!closed) for (const id of ids) if (!live.has(id)) removeRoom.run(id)
    } catch {
      // Keep local records on a failed lookup and retry at the next sweep.
    } finally {
      sweeping = false
    }
  }
  const hasRooms = () => !!db.prepare('SELECT 1 FROM rooms LIMIT 1').get()
  return { handle, cleanup, hasRooms, signals, limit, close: () => { closed = true; signals.close() } }
}
