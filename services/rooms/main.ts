import { mkdirSync, chmodSync } from 'node:fs'
import { dirname } from 'node:path'
import { createRoomService } from './index.js'

const {
  LIVEKIT_URL: url,
  LIVEKIT_API_KEY: apiKey,
  LIVEKIT_API_SECRET: apiSecret,
  ROOM_DB_PATH: dbPath = '.local/rooms.sqlite',
  HOST: host = '127.0.0.1',
  PORT = '8787',
  ROOM_TRUST_LOOPBACK_PROXY = '0',
} = process.env

if ((url || apiKey || apiSecret) && (!url || !apiKey || !apiSecret)) {
  throw new Error('Set LIVEKIT_URL, LIVEKIT_API_KEY and LIVEKIT_API_SECRET')
}
const port = Number(PORT)
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid PORT')
if (!['0', '1'].includes(ROOM_TRUST_LOOPBACK_PROXY)) throw new Error('Invalid ROOM_TRUST_LOOPBACK_PROXY')
const trustLoopbackProxy = ROOM_TRUST_LOOPBACK_PROXY === '1'
if (trustLoopbackProxy && host !== '127.0.0.1') throw new Error('The trusted proxy requires a loopback listener')

process.umask(0o077)
if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true })
const server = createRoomService({ url, apiKey, apiSecret, dbPath, trustLoopbackProxy,
  minimumVersion: process.env.ROOMTONE_MINIMUM_VERSION, latestVersion: process.env.ROOMTONE_LATEST_VERSION })
if (dbPath !== ':memory:') chmodSync(dbPath, 0o600)

server.listen(port, host, () => console.log(`Room service listening on ${host}:${port}`))
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => server.close())
}
