import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {checkVersion, createRoom, endRoom, invitation, inviteCode, joinRoom, roomOrigin, rotateRoom, signalURL} from '../src/rooms'
import {onRequest, proxyRoom} from '../functions/api/[route]'
import {version} from '../package.json'

const origin = 'https://web.example'
const invite = 'a'.repeat(32)
const hostKey = 'b'.repeat(32)
const token = 'c'.repeat(32)
const identity = 'participant'

beforeEach(() => {
  vi.stubGlobal('location', {origin})
  vi.stubGlobal('fetch', vi.fn())
})
afterEach(() => vi.unstubAllGlobals())

describe('room adapter', () => {
  it('accepts only trusted invitations and generates a web link', () => {
    const link = invitation(invite)
    expect(link).toBe(origin + '/join#' + invite)
    for (const value of [invite, link, roomOrigin + '/join#' + invite, 'roomtone://join/' + invite,
      'https://roomtone-web-9eu.pages.dev/join#' + invite,
      'https://roomtone-rooms.desktop-call.workers.dev/join#' + invite]) {
      expect(inviteCode(' ' + value + ' ')).toBe(invite)
    }
    for (const value of [invite.slice(1), hostKey + 'x', link + '?extra', 'https://other.example/join#' + invite,
      origin + '/join?code=' + invite, 'roomtone://open/' + invite]) {
      expect(() => inviteCode(value)).toThrow('invitation')
    }
  })

  it('restricts signaling to a trusted HTTPS origin or loopback', () => {
    expect(signalURL(origin)).toBe('wss://web.example/signal')
    expect(signalURL('http://127.0.0.1:10787')).toBe('ws://127.0.0.1:10787/signal')
    expect(signalURL('http://[::1]:10787')).toBe('ws://[::1]:10787/signal')
    for (const url of ['http://web.example', 'https://web.example/path', origin + '?token=' + token,
      'https://user@web.example', 'wss://web.example', origin + '#secret']) {
      expect(() => signalURL(url)).toThrow()
    }
  })

  it('keeps host keys separate from links and uses a fresh retry key per join', async () => {
    const fetch = vi.mocked(globalThis.fetch)
    const result = () => Response.json({transport: 'p2p', identity, token, url: 'wss://other.example'})
    fetch.mockResolvedValueOnce(Response.json({invite, hostKey}))
      .mockRejectedValueOnce(Error('lost reply')).mockResolvedValueOnce(result()).mockResolvedValueOnce(result())
      .mockResolvedValueOnce(Response.json({invite: token})).mockResolvedValueOnce(Response.json({}))
    expect(await createRoom()).toEqual({invite, hostKey})
    expect(await joinRoom(' Friend ', invitation(invite))).toEqual({identity, token, transport: 'p2p', url: signalURL(roomOrigin)})
    await joinRoom('Friend', invite)
    expect(await rotateRoom(hostKey)).toEqual({invite: token})
    expect(await endRoom(hostKey)).toBeUndefined()
    const requests = fetch.mock.calls.map(([url, options]) => ({url, data: JSON.parse(String(options?.body))}))
    expect(requests.map(item => item.url)).toEqual(['/api/rooms', '/api/join', '/api/join', '/api/join', '/api/rotate', '/api/end'])
    expect(requests[0].data).toEqual({transport: 'p2p'})
    expect(requests[1].data).toEqual({name: 'Friend', invite, transport: 'p2p', retryKey: expect.any(String)})
    expect(requests[2]).toEqual(requests[1])
    expect(requests[3].data.retryKey).not.toBe(requests[1].data.retryKey)
    expect(requests[4].data).toEqual({hostKey})
    expect(requests[5].data).toEqual({hostKey})
    expect(fetch.mock.calls.map(([, options]) => new Headers(options?.headers).get('X-Roomtone-Version')))
      .toEqual([version, version, version, version, null, null])
  })

  it('offers the latest build and requires it only below the minimum', async () => {
    const fetch = vi.mocked(globalThis.fetch)
    fetch.mockResolvedValueOnce(Response.json({minimumVersion: version, latestVersion: '99.0.0'}))
    await expect(checkVersion()).resolves.toEqual({version: '99.0.0', required: false})
    expect(fetch.mock.calls[0][0]).toBe('/api/version')
    fetch.mockResolvedValueOnce(Response.json({minimumVersion: '98.0.0', latestVersion: '99.0.0'}))
    await expect(checkVersion()).resolves.toEqual({version: '99.0.0', required: true})
    fetch.mockResolvedValueOnce(Response.json({latestVersion: version}))
    await expect(checkVersion()).resolves.toBeUndefined()
  })

  it('explains a required update without displaying arbitrary server text', async () => {
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(Response.json({minimumVersion: '2.0.0'}, {status: 409}))
    await expect(createRoom()).rejects.toThrow('Roomtone v2.0.0 or later is required. Reload this page')
  })

  it.each([
    [404, 'Invalid or expired invite', 'expired'],
    [409, 'This room already has five participants', 'full'],
    [409, 'This invitation requires a different version of Roomtone.', 'different version'],
    [429, 'Too many requests', 'Wait a minute'],
    [503, token, 'unavailable'],
  ] as const)('handles HTTP %i with a safe message', async (status, error, expected) => {
    const fetch = vi.mocked(globalThis.fetch)
    fetch.mockResolvedValueOnce(Response.json({error}, {status}))
    await expect(joinRoom('Friend', invite)).rejects.toThrow(expected)
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('rejects legacy responses, malformed replies and network errors without exposing credentials', async () => {
    const fetch = vi.mocked(globalThis.fetch)
    fetch.mockResolvedValueOnce(Response.json({token, identity})).mockResolvedValueOnce(new Response(hostKey))
      .mockRejectedValueOnce(Error(token))
    await expect(joinRoom('Friend', invite)).rejects.toThrow('different version')
    await expect(createRoom()).rejects.toThrow('unavailable')
    await expect(endRoom(hostKey)).rejects.toThrow('network error')
    expect(fetch).toHaveBeenCalledTimes(3)
  })
})

function request(path: string, init: RequestInit = {}) {
  return new Request(origin + path, {
    method: 'POST', headers: {Origin: origin, 'Content-Type': 'application/json'}, body: '{}', ...init,
  })
}

describe('room proxy', () => {
  it.each(['rooms', 'join', 'rotate', 'end', 'version'])('forwards only fixed %s paths and useful response headers', async route => {
    const fetch = vi.fn(async (_: Request) => Response.json({error: 'Room full'}, {
      status: 409, headers: {'Cache-Control': 'public', 'Set-Cookie': 'untrusted=value'},
    }))
    const client = request('/api/' + route)
    client.headers.set('Cookie', 'private')
    client.headers.set('CF-Connecting-IP', '192.0.2.1')
    client.headers.set('X-Roomtone-Version', version)
    const reply = await onRequest({request: client, env: {ROOMS: {fetch}}})
    const upstream = fetch.mock.calls[0][0]
    expect(upstream.url).toBe('https://rooms.internal/' + route)
    expect(upstream.method).toBe('POST')
    expect(upstream.redirect).toBe('manual')
    expect(upstream.headers.get('Cookie')).toBeNull()
    expect(upstream.headers.get('CF-Connecting-IP')).toBe('192.0.2.1')
    expect(upstream.headers.get('X-Roomtone-Version')).toBe(['rooms', 'join', 'version'].includes(route) ? version : null)
    expect(await upstream.text()).toBe('{}')
    expect(reply.status).toBe(409)
    expect(reply.headers.get('Cache-Control')).toBe('no-store')
    expect(reply.headers.get('Set-Cookie')).toBeNull()
    expect(await reply.json()).toEqual({error: 'Room full'})
  })

  it('rejects unknown routes, queries, wrong methods, origins, media types and oversized bodies', async () => {
    const fetch = vi.fn()
    const path = '/api/join'
    const cases = [
      [request('/api/signal'), 404],
      [request(path + '?extra'), 404],
      [request(path, {method: 'GET', body: undefined}), 405],
      [request(path, {headers: {'Content-Type': 'application/json'}}), 403],
      [request(path, {headers: {Origin: 'https://other.example'}}), 403],
      [request(path, {headers: {Origin: origin, 'Content-Type': 'text/plain'}}), 415],
      [request(path, {body: 'é'.repeat(2049)}), 413],
    ] as const
    for (const [client, status] of cases) {
      const response = await proxyRoom(client, {fetch})
      expect(response.status).toBe(status)
      expect(response.headers.get('Cache-Control')).toBe('no-store')
    }
    expect(fetch).not.toHaveBeenCalled()
  })

  it('preserves the coordinator rate limit and retry interval', async () => {
    const fetch = vi.fn(async () => Response.json({error: 'Too many requests'}, {
      status: 429, headers: {'Retry-After': '60'},
    }))
    const response = await proxyRoom(request('/api/join'), {fetch})
    expect(response.status).toBe(429)
    expect(response.headers.get('Retry-After')).toBe('60')
  })

  it('blocks redirects and hides binding failures', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.redirect('https://other.example')).mockRejectedValueOnce(Error(token))
    const path = '/api/join'
    expect((await proxyRoom(request(path), {fetch})).status).toBe(502)
    const response = await proxyRoom(request(path), {fetch})
    expect(response.status).toBe(503)
    expect(await response.text()).not.toContain(token)
  })
})
