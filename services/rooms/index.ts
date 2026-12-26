import { createServer, type IncomingMessage, type Server } from 'node:http'
import { isIP } from 'node:net'
import { DatabaseSync } from 'node:sqlite'
import { createRooms, inviteLifetime, type Credentials } from './service.js'

interface RoomServiceOptions extends Credentials {
  dbPath: string
  trustLoopbackProxy?: boolean
}

function clientAddress(request: IncomingMessage, trustLoopbackProxy: boolean) {
  const peer = request.socket.remoteAddress ?? 'unknown'
  if (!trustLoopbackProxy || peer !== '127.0.0.1') return peer
  // Caddy replaces this header with the immediate client address.
  const forwarded = request.headers['x-real-ip']
  return typeof forwarded === 'string' && isIP(forwarded) ? forwarded : peer
}

export function createRoomService(options: RoomServiceOptions): Server {
  const db = new DatabaseSync(options.dbPath)
  function transaction<T>(callback: () => T): T {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = callback()
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  let rooms
  try {
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;')
    // Existing databases predate invitation expiry. Their first invite began at room creation.
    transaction(() => {
      const columns = db.prepare('PRAGMA table_info(rooms)').all()
      if (columns.length && !columns.some(column => column.name === 'invite_expires_at')) {
        db.exec('ALTER TABLE rooms ADD COLUMN invite_expires_at INTEGER')
        db.prepare('UPDATE rooms SET invite_expires_at = created_at + ?').run(inviteLifetime)
      }
    })
    rooms = createRooms(options, {
      exec: sql => db.exec(sql),
      prepare: sql => db.prepare(sql),
      transaction,
    })
  } catch (error) {
    db.close()
    throw error
  }

  const server = createServer(async (request, response) => {
    const reply = await rooms.handle({
      method: request.method ?? '',
      url: request.url ?? '',
      peer: clientAddress(request, options.trustLoopbackProxy === true),
      contentType: request.headers['content-type'],
      body: request.iterator({ destroyOnReturn: false }),
      discard: () => request.resume(),
    })
    response.writeHead(reply.status, Object.fromEntries(reply.headers))
    response.end(await reply.text())
  })
  const timer = setInterval(rooms.cleanup, 60_000)
  timer.unref()
  server.once('close', () => {
    rooms.close()
    clearInterval(timer)
    db.close()
  })
  return server
}
