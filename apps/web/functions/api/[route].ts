import {versionHeader} from '../../../../packages/roomtone-call/versions'

type Rooms = {fetch(request: Request): Promise<Response>}
const paths = new Set(['/api/rooms', '/api/join', '/api/rotate', '/api/end', '/api/version'])
const maxBytes = 4096
const headers = {'Cache-Control': 'no-store', 'Content-Type': 'application/json', 'X-Content-Type-Options': 'nosniff'}

function error(status: number, message: string) {
  return Response.json({error: message}, {status, headers})
}

async function readBody(request: Request) {
  const reader = request.body?.getReader()
  if (!reader) return new Uint8Array()
  const buffer = new Uint8Array(maxBytes)
  let size = 0
  while (true) {
    const {value, done} = await reader.read()
    if (done) return buffer.slice(0, size)
    if (size + value.byteLength > maxBytes) {
      await reader.cancel()
      return null
    }
    buffer.set(value, size)
    size += value.byteLength
  }
}

export async function proxyRoom(request: Request, rooms: Rooms): Promise<Response> {
  const url = new URL(request.url)
  if (!paths.has(url.pathname) || url.search) return error(404, 'Unknown endpoint')
  if (request.method !== 'POST') return error(405, 'Use POST')
  if (request.headers.get('Origin') !== url.origin) return error(403, 'Invalid origin')
  if (request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    return error(415, 'Expected application/json')
  }
  if (Number(request.headers.get('Content-Length')) > maxBytes) return error(413, 'Request too large')
  const body = await readBody(request).catch(() => undefined)
  if (body === null) return error(413, 'Request too large')
  if (!body) return error(400, 'Invalid request')

  const upstreamHeaders = new Headers({'Content-Type': 'application/json'})
  const version = request.headers.get(versionHeader)
  if (version && ['/api/rooms', '/api/join', '/api/version'].includes(url.pathname)) upstreamHeaders.set(versionHeader, version)
  // Preserve the address provided by Cloudflare for the coordinator's rate limiter.
  const peer = request.headers.get('CF-Connecting-IP')
  if (peer) upstreamHeaders.set('CF-Connecting-IP', peer)
  const upstream = new Request('https://rooms.internal' + url.pathname.slice(4), {
    method: 'POST', headers: upstreamHeaders, body, redirect: 'manual',
  })
  try {
    const reply = await rooms.fetch(upstream)
    if (reply.redirected || (reply.status >= 300 && reply.status < 400) ||
        reply.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return error(502, 'Invalid room service response')
    }
    const responseHeaders = new Headers(headers)
    const retryAfter = reply.headers.get('Retry-After')
    if (reply.status === 429 && retryAfter) responseHeaders.set('Retry-After', retryAfter)
    return new Response(reply.body, {status: reply.status, headers: responseHeaders})
  } catch {
    return error(503, 'Room service temporarily unavailable')
  }
}

export function onRequest({request, env}: {request: Request; env: {ROOMS: Rooms}}) {
  return proxyRoom(request, env.ROOMS)
}
