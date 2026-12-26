import {afterEach, expect, it, vi} from 'vitest'
import {PlaybackControl, type PlaybackMessage} from './playback-control'
import type {PlaybackResult} from './contracts'

function setup() {
  const command = vi.fn<() => Promise<PlaybackResult>>().mockResolvedValue('toggle')
  const send = vi.fn<(person: string, message: PlaybackMessage) => boolean>().mockReturnValue(true)
  const active = vi.fn((peer: string, share: string) => ['alex', 'bea', 'chris'].includes(peer) && share === 'movie')
  const report = vi.fn()
  const connected = vi.fn(() => true)
  const control = new PlaybackControl(active, send, command, vi.fn(), report, connected)
  return {control, command, active, send, report, connected}
}

afterEach(() => vi.useRealTimers())

it('grants each viewer once per share and preserves explicit revocation across roster updates', () => {
  const {control, send, active} = setup()
  control.sync('movie', ['bea'])
  const first = send.mock.calls[0][1].grant
  expect(control.hasGrant('movie', 'bea')).toBe(true)
  control.setGrant('movie', 'bea', false)
  control.sync('movie', ['bea', 'chris'])
  control.sync('movie', ['bea', 'chris'])
  expect(send).toHaveBeenCalledTimes(3)
  expect(control.hasGrant('movie', 'bea')).toBe(false)
  expect(control.hasGrant('movie', 'chris')).toBe(true)
  active.mockReturnValue(false)
  control.sync()
  active.mockReturnValue(true)
  control.sync('movie', ['bea'])
  expect(control.hasGrant('movie', 'bea')).toBe(true)
  expect(send.mock.calls.at(-1)![1].grant).not.toBe(first)
})

it('allows exactly one native command for a granted peer and share, even with concurrent duplicates', async () => {
  const {control, send, command} = setup()
  expect(control.hasGrant('movie', 'bea')).toBe(false)
  control.setGrant('movie', 'bea', true)
  const {grant} = send.mock.calls[0][1]
  const request = {type: 'play-pause', share: 'movie', grant, sequence: 1}
  await control.receive('chris', {...request, from: 'bea'})
  await control.receive('bea', {...request, share: 'old'})
  await control.receive('bea', {...request, type: 'keypress', key: 'Space'})
  await control.receive('bea', {...request, sequence: -1})
  expect(command).not.toHaveBeenCalled()
  await Promise.all([control.receive('bea', request), control.receive('bea', request)])
  await control.receive('bea', request)
  expect(command).toHaveBeenCalledExactlyOnceWith()
  expect(send).toHaveBeenLastCalledWith('bea', {...request, type: 'result', result: 'toggle'})
  await control.receive('bea', {...request, sequence: 2})
  await control.receive('bea', request)
  expect(command).toHaveBeenCalledTimes(2)
})

it('serializes presenter and viewer commands without granting or revoking access', async () => {
  const {control, command, send, report} = setup()
  control.setGrant('movie', 'bea', true)
  const {grant} = send.mock.calls[0][1]
  const request = {type: 'play-pause', share: 'movie', grant, sequence: 1}
  const local = control.toggleLocal()
  await control.receive('bea', request)
  await expect(local).resolves.toBe('toggle')
  expect(send).toHaveBeenLastCalledWith('bea', {...request, type: 'result', result: 'failed'})
  expect(command).toHaveBeenCalledOnce()

  const remote = control.receive('bea', {...request, sequence: 2})
  await expect(control.toggleLocal()).rejects.toThrow('already running')
  await remote
  expect(command).toHaveBeenCalledTimes(2)
  expect(report).not.toHaveBeenCalled()
  expect(control.hasGrant('movie', 'bea')).toBe(true)
})

it('rejects stale requests after revocation, regranting, departure and share removal', async () => {
  const {control, send, command, active} = setup()
  control.setGrant('movie', 'bea', true)
  const request = {type: 'play-pause', share: 'movie', grant: send.mock.calls[0][1].grant, sequence: 1}
  control.setGrant('movie', 'bea', false)
  await control.receive('bea', request)
  control.setGrant('movie', 'bea', true)
  const current = {...request, grant: send.mock.calls.at(-1)![1].grant}
  await control.receive('bea', request)
  active.mockReturnValue(false)
  await control.receive('bea', current)
  control.sync()
  active.mockReturnValue(true)
  await control.receive('bea', current)
  expect(command).not.toHaveBeenCalled()
  expect(control.hasGrant('movie', 'bea')).toBe(false)
})

it('matches only the current owner, grant and sequence, and clears pending requests on revocation', async () => {
  const {control, send} = setup()
  const scope = {share: 'movie', grant: crypto.randomUUID()}
  await control.receive('alex', {type: 'grant', ...scope})
  const pending = control.toggle('alex', 'movie')
  const result = {...scope, type: 'result', sequence: 1, result: 'pause'}
  await control.receive('chris', result)
  await control.receive('alex', {...result, sequence: 2})
  await control.receive('alex', {...result, grant: crypto.randomUUID()})
  await expect(control.toggle('alex', 'movie')).rejects.toThrow('Waiting')
  await control.receive('alex', result)
  await expect(pending).resolves.toBe('pause')
  const next = expect(control.toggle('alex', 'movie')).rejects.toThrow('denied')
  await control.receive('alex', {...scope, type: 'revoke'})
  await next
  expect(control.canControl('alex', 'movie')).toBe(false)
  expect(send).toHaveBeenCalledTimes(2)
})

it('times out without retrying a toggle whose outcome is unknown', async () => {
  vi.useFakeTimers()
  const {control, send} = setup()
  await control.receive('alex', {type: 'grant', share: 'movie', grant: crypto.randomUUID()})
  const failed = expect(control.toggle('alex', 'movie')).rejects.toThrow('failed')
  await vi.advanceTimersByTimeAsync(5000)
  await failed
  expect(send).toHaveBeenCalledTimes(1)
})

it('waits for the exact share when a grant arrives before media and discards it on disconnect', async () => {
  const {control, active, connected, send} = setup()
  active.mockReturnValue(false)
  await control.receive('alex', {type: 'grant', share: 'movie', grant: crypto.randomUUID()})
  await expect(control.toggle('alex', 'movie')).rejects.toThrow('denied')
  expect(send).not.toHaveBeenCalled()
  active.mockReturnValue(true)
  control.sync()
  expect(control.canControl('alex', 'movie')).toBe(true)
  active.mockReturnValue(false)
  control.sync()
  await control.receive('alex', {type: 'grant', share: 'movie', grant: crypto.randomUUID()})
  connected.mockReturnValue(false)
  control.sync()
  active.mockReturnValue(true)
  expect(control.canControl('alex', 'movie')).toBe(false)
})
