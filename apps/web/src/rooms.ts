import type {JoinReply, RoomReply} from '../../../packages/roomtone-call/contracts'
import {version} from '../package.json'
import {isVersion, updateOffer, versionHeader, type UpdateOffer} from '../../../packages/roomtone-call/versions'
import {isInvitationCode as isCode, parseInvite, roomServiceOrigin} from '../../../packages/roomtone-call/invitations'

export const roomOrigin = import.meta.env.VITE_ROOM_ORIGIN || roomServiceOrigin

export function signalURL(origin: string): string {
  const url = new URL(origin)
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash ||
      (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:'))) {
    throw Error('Invalid room service origin.')
  }
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  url.pathname = '/signal'
  return url.href
}

export function inviteCode(value: string): string {
  return parseInvite(value, location.origin, new URL(roomOrigin).origin)
}

export function invitation(code: string): string {
  return location.origin + '/join#' + inviteCode(code)
}

type Route = 'rooms' | 'join' | 'rotate' | 'end' | 'version'
const unavailable = 'Room service unavailable. Try again.'

export class UpdateRequired extends Error {
  constructor(readonly offer: UpdateOffer) {
    super(`Roomtone v${offer.version} or later is required. Reload this page and try again.`)
  }
}

function roomError(route: Route, status: number, message: unknown): Error {
  if (status === 404 || status === 410) {
    return Error(route === 'join' ? 'This invitation has expired or been replaced, or the room has ended.' :
      'This room has ended or host access has expired.')
  }
  if (status === 409 && message === 'This room already has five participants') return Error('This room is full.')
  if (status === 409 && message === 'This invitation requires a different version of Roomtone.') return Error(message)
  if (status === 409) return Error('Join attempt expired. Try again.')
  if (status === 429) return Error('Too many requests. Wait a minute and try again.')
  if (status === 400 && route === 'join') return Error('Check your display name and invitation.')
  return Error(unavailable)
}

async function request(route: Route, data: Record<string, string>) {
  const headers: Record<string, string> = {'Content-Type': 'application/json'}
  if (route === 'rooms' || route === 'join' || route === 'version') headers[versionHeader] = version
  const send = () => fetch('/api/' + route, {
    method: 'POST',
    headers,
    body: JSON.stringify(data),
    cache: 'no-store',
    credentials: 'omit',
    // Keep the POST origin verifiable even under the page's no-referrer policy.
    referrerPolicy: 'same-origin',
    redirect: 'error',
    signal: AbortSignal.timeout(12_000),
  }).catch(() => { throw Error('Room service network error. Check your connection and try again.') })

  // Only a join has a retry key. Reuse its original body so a lost reply cannot reserve another seat.
  const response = route === 'join' ? await send().catch(send) : await send()
  const body = await response.json().catch(() => { throw Error(unavailable) })
  if (response.status === 409 && isVersion(body?.minimumVersion)) {
    const offer = updateOffer(version, body)
    if (offer?.required) throw new UpdateRequired(offer)
  }
  if (!response.ok) throw roomError(route, response.status, body?.error)
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw Error(unavailable)
  return body
}

export async function checkVersion() {
  return updateOffer(version, await request('version', {}))
}

export async function createRoom(): Promise<RoomReply> {
  const {invite, hostKey} = await request('rooms', {transport: 'p2p'})
  if (!isCode(invite) || !isCode(hostKey)) throw Error(unavailable)
  return {invite, hostKey}
}

export async function joinRoom(name: string, invite: string): Promise<JoinReply> {
  const url = signalURL(roomOrigin)
  const {identity, token, transport} = await request('join', {
    transport: 'p2p', name: name.trim(), invite: inviteCode(invite), retryKey: crypto.randomUUID(),
  })
  if (transport !== 'p2p') throw Error('This invitation requires a different version of Roomtone.')
  if (!isCode(token) || typeof identity !== 'string' || !identity) throw Error(unavailable)
  return {identity, token, transport, url}
}

export async function rotateRoom(hostKey: string): Promise<{invite: string}> {
  const {invite} = await request('rotate', {hostKey})
  if (!isCode(invite)) throw Error(unavailable)
  return {invite}
}

export async function endRoom(hostKey: string): Promise<void> {
  await request('end', {hostKey})
}
