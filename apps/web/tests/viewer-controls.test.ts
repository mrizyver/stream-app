import {afterEach, beforeEach, expect, it, vi} from 'vitest'
import type {Source} from '../../../packages/roomtone-call/contracts'
import type {Peer} from '../../../packages/roomtone-call/peer'
import type {PlaybackMessage} from '../../../packages/roomtone-call/playback-control'
import {Preferences} from '../../../packages/roomtone-call/preferences'
import {WebCall} from '../src/call'

const grant = {share: 'film', grant: 'a'.repeat(36)}
const sent: PlaybackMessage[] = []
let call: WebCall
let receive: (message: object) => void

beforeEach(async () => {
  vi.stubGlobal('localStorage', {getItem: () => null, setItem: vi.fn()})
  vi.stubGlobal('document', {addEventListener: vi.fn(), removeEventListener: vi.fn()})
  vi.stubGlobal('AudioContext', class {
    state = 'running'
    async resume() {}
    async close() {}
  })
  vi.stubGlobal('WebSocket', class {
    static OPEN = 1
    readyState = 1
    onmessage?: (event: {data: string}) => void
    constructor() {
      receive = message => this.onmessage?.({data: JSON.stringify(message)})
    }
    send(data: string) {
      const {playback} = JSON.parse(data).data ?? {}
      if (playback) sent.push(playback)
    }
    close() {}
  })
  call = new WebCall(new Preferences(), vi.fn(), vi.fn(), vi.fn())
  const connected = call.connect({url: 'ws://localhost', token: 'test', identity: 'viewer'})
  receive({type: 'ready', peers: []})
  await connected
  call.mesh!.peers.set('host', {close: vi.fn(), remove: vi.fn()} as unknown as Peer)
})

afterEach(() => {
  call.close()
  sent.length = 0
  vi.unstubAllGlobals()
})

function signal(playback: PlaybackMessage, from = 'host') {
  receive({type: 'signal', from, data: {playback}})
}

function share(playback: Source['playback']) {
  const source: Source = {id: 'film', label: 'Film', kind: 'share', playback}
  const track = {readyState: 'live', stop: vi.fn()} as unknown as MediaStreamTrack
  call.incoming.set('host/film', {source, track, key: 'host/film', muted: false, receiver: {} as RTCRtpReceiver})
}

it('accepts a grant only for its live desktop share and stops commands on revocation', async () => {
  signal({...grant, type: 'grant', seek: true})
  expect(call.canControlPlayback('host', 'film')).toBe(false)
  share('desktop')
  expect(call.canSeek('host', 'film')).toBe(true)
  expect(call.canControlPlayback('host', 'other')).toBe(false)
  const pending = call.togglePlayback('host', 'film', 'forward')
  expect(sent).toEqual([{...grant, type: 'forward', sequence: 1}])
  signal({...grant, type: 'result', sequence: 1, result: 'forward'}, 'stranger')
  signal({...grant, type: 'revoke'})
  await expect(pending).rejects.toThrow()
  await expect(call.togglePlayback('host', 'film', 'backward')).rejects.toThrow()
  expect(sent).toHaveLength(1)
})

it.each(['web', 'permission', 'unavailable'] as const)('rejects grants for a %s share', async playback => {
  share(playback)
  signal({...grant, type: 'grant', seek: true})
  expect(call.canTogglePlayback('host', 'film')).toBe(false)
  await expect(call.togglePlayback('host', 'film', 'play-pause')).rejects.toThrow()
  expect(sent).toHaveLength(0)
})

it('keeps older presenters’ play and pause without sending seek requests', async () => {
  share(undefined)
  signal({...grant, type: 'grant'})
  expect(call.canSeek('host', 'film')).toBe(false)
  await expect(call.togglePlayback('host', 'film', 'backward')).resolves.toBe('unavailable')
  const pending = call.togglePlayback('host', 'film', 'play-pause')
  expect(sent).toEqual([{...grant, type: 'play-pause', sequence: 1}])
  signal({...grant, type: 'result', sequence: 1, result: 'toggle'})
  await expect(pending).resolves.toBe('toggle')
})

it('never accepts a command for a locally shared tab', () => {
  const source: Source = {kind: 'share', id: 'film', label: 'Film', playback: 'web'}
  const track = {readyState: 'live', stop: vi.fn()} as unknown as MediaStreamTrack
  call.outgoing.set('film', {source, track, muted: false})
  signal({...grant, type: 'forward', sequence: 1})
  expect(sent).toEqual([{...grant, type: 'result', sequence: 1, result: 'denied'}])
})
