import { DurableObject } from 'cloudflare:workers'
import {versionHeader} from '../../packages/roomtone-call/versions.js'
import { createRooms, type RoomDatabase } from '../../services/rooms/service.js'
import type { Participant, SignalSocket } from '../../services/rooms/signal.js'

interface Env {
  ROOMTONE_MINIMUM_VERSION?: string
  ROOMTONE_LATEST_VERSION?: string
  ROOMS: DurableObjectNamespace<RoomStore>
  LIVEKIT_URL?: string
  LIVEKIT_API_KEY?: string
  LIVEKIT_API_SECRET?: string
}

export default {
  fetch(request: Request, env: Env) {
    // Keep invite lookup, host lookup, and seat reservations in one transactional database.
    return env.ROOMS.get(env.ROOMS.idFromName('roomtone')).fetch(request)
  },
}

export class RoomStore extends DurableObject<Env> {
  private readonly rooms: ReturnType<typeof createRooms>
  private readonly sockets = new Map<WebSocket, SignalSocket>()

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    if (env.LIVEKIT_URL && !env.LIVEKIT_URL.startsWith('wss://')) {
      throw Error('Expected secure LiveKit URL')
    }
    const storage = ctx.storage
    const db: RoomDatabase = {
      exec: sql => { storage.sql.exec(sql) },
      transaction: callback => storage.transactionSync(callback),
      prepare: sql => ({
        all: (...values) => storage.sql.exec(sql, ...values).toArray(),
        get: (...values) => storage.sql.exec(sql, ...values).toArray()[0],
        run: (...values) => storage.sql.exec(sql, ...values),
      }),
    }
    this.rooms = createRooms({
      minimumVersion: env.ROOMTONE_MINIMUM_VERSION,
      latestVersion: env.ROOMTONE_LATEST_VERSION,
      url: env.LIVEKIT_URL,
      apiKey: env.LIVEKIT_API_KEY,
      apiSecret: env.LIVEKIT_API_SECRET,
    }, db)
    for (const ws of ctx.getWebSockets()) this.register(ws, ws.deserializeAttachment() ?? undefined)
  }

  private register(ws: WebSocket, participant?: Participant) {
    const socket = {
      send: (data: string) => ws.send(data),
      close: (code: number, reason: string) => ws.close(code, reason),
      attach: (peer: Participant) => ws.serializeAttachment(peer),
    }
    this.sockets.set(ws, socket)
    this.rooms.signals.connect(socket, participant)
  }

  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    const socket = this.sockets.get(ws)
    if (socket) this.rooms.signals.receive(socket, message)
  }

  webSocketClose(ws: WebSocket) {
    const socket = this.sockets.get(ws)
    this.sockets.delete(ws)
    if (socket) this.rooms.signals.disconnect(socket)
    if (ws.readyState === WebSocket.CLOSING) ws.close(1000, 'Disconnected')
  }

  webSocketError(ws: WebSocket) {
    this.webSocketClose(ws)
  }

  async fetch(request: Request) {
    const url = new URL(request.url)
    const peer = request.headers.get('CF-Connecting-IP') ?? 'unknown'
    if (url.pathname === '/signal' && !url.search && request.headers.get('Upgrade')?.toLowerCase() === 'websocket') {
      try { this.rooms.limit(peer) } catch { return new Response(null, {status: 429}) }
      const [client, server] = Object.values(new WebSocketPair())
      this.ctx.acceptWebSocket(server)
      this.register(server)
      await this.scheduleCleanup()
      return new Response(null, {status: 101, webSocket: client})
    }
    const reply = await this.rooms.handle({
      url: url.pathname + url.search,
      method: request.method,
      peer,
      contentType: request.headers.get('content-type') ?? undefined,
      clientVersion: request.headers.get(versionHeader) ?? undefined,
      body: request.body ?? [],
    })
    if (request.method === 'POST' && url.pathname === '/rooms' && reply.ok) {
      await this.scheduleCleanup()
    }
    return reply
  }

  async alarm() {
    await this.rooms.cleanup()
    await this.scheduleCleanup()
  }

  private async scheduleCleanup() {
    if ((this.rooms.hasRooms() || this.sockets.size) && await this.ctx.storage.getAlarm() === null) {
      await this.ctx.storage.setAlarm(Date.now() + 60_000)
    }
  }
}
