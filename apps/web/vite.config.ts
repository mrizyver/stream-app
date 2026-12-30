import {defineConfig, type Connect, type Plugin} from 'vite'
import {Readable} from 'node:stream'
import {proxyRoom} from './functions/api/[route]'
import {versionHeader} from '../../packages/roomtone-call/versions'

const local = 'http://127.0.0.1:' + (process.env.ROOMTONE_WEB_ROOM_PORT || '10787')
const middleware: Connect.NextHandleFunction = async (req, res, next) => {
  if (!req.url?.startsWith('/api/')) return next()
  try {
    const url = new URL(req.url, 'http://' + req.headers.host)
    const headers = new Headers()
    for (const key of ['origin', 'content-type', 'content-length', versionHeader.toLowerCase()]) {
      const value = req.headers[key]
      if (typeof value === 'string') headers.set(key, value)
    }
    const input = new Request(url, {
      method: req.method, headers,
      ...(req.method === 'POST' ? {body: Readable.toWeb(req) as ReadableStream, duplex: 'half'} : {}),
    })
    const response = await proxyRoom(input, {
      fetch: request => fetch(local + new URL(request.url).pathname, {
        method: 'POST', headers: request.headers, body: request.body, duplex: 'half',
        redirect: 'error', signal: AbortSignal.timeout(12000),
      } as RequestInit),
    })
    res.writeHead(response.status, Object.fromEntries(response.headers))
    res.end(Buffer.from(await response.arrayBuffer()))
  } catch {
    res.writeHead(503, {'Content-Type': 'application/json', 'Cache-Control': 'no-store'})
    res.end(JSON.stringify({error: 'The local room service is unavailable.'}))
  }
}

const localRooms: Plugin = {
  name: 'local-room-service',
  configureServer(server) { server.middlewares.use(middleware) },
  configurePreviewServer(server) { server.middlewares.use(middleware) },
}

export default defineConfig(({command, mode}) => ({
  plugins: [localRooms],
  define: {
    'import.meta.env.VITE_ROOM_ORIGIN': JSON.stringify(command === 'serve' || mode === 'local-preview' ? local : 'https://roomtone-rooms.desktop-call.workers.dev'),
    'import.meta.env.VITE_ROOMTONE_TEST': JSON.stringify(command === 'serve' && process.env.ROOMTONE_WEB_TEST === '1' ? '1' : ''),
  },
  build: {target: ['chrome140', 'safari18.4'], outDir: mode === 'local-preview' ? 'out/preview' : 'dist'},
}))
