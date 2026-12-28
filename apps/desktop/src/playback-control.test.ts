import {afterEach, expect, it, vi} from 'vitest'
import {PlaybackControl, playbackKey, playbackSpace, type PlaybackMessage} from './playback-control'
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

it('recognizes plain direction keys and preserves modified and composing input', () => {
  for (const [key, direction] of [['ArrowLeft', 'backward'], ['ArrowRight', 'forward']]) {
    const event = {key} as KeyboardEvent
    expect(playbackKey(event)).toBe(direction)
    for (const modifier of ['altKey', 'ctrlKey', 'metaKey', 'shiftKey', 'isComposing']) {
      expect(playbackKey({...event, [modifier]: true})).toBeUndefined()
    }
  }
})

it('limits seek delivery to the active grant, consumes duplicates and keeps access after a focus conflict', async () => {
  const {active, send, command, report, connected} = setup()
  const seek = vi.fn().mockResolvedValueOnce('unavailable').mockResolvedValue('sent')
  const notify = vi.fn()
  const control = new PlaybackControl(active, send, command, vi.fn(), report, connected, notify,
    {supported: share => share === 'movie', send: seek})
  control.setGrant('movie', 'bea', true)
  expect(send.mock.calls[0][1]).toMatchObject({type: 'grant', seek: true})
  const request = {type: 'forward', share: 'movie', grant: send.mock.calls[0][1].grant, sequence: 1}
  await control.receive('chris', request)
  await control.receive('bea', {...request, share: 'other'})
  await control.receive('bea', {...request, type: 'ArrowRight'})
  expect(seek).not.toHaveBeenCalled()
  await control.receive('bea', request)
  expect(send).toHaveBeenLastCalledWith('bea', {...request, type: 'result', result: 'unavailable'})
  expect(notify).not.toHaveBeenCalled()
  const back = {...request, type: 'backward', sequence: 2}
  await Promise.all([control.receive('bea', back), control.receive('bea', back)])
  await control.receive('bea', back)
  await control.receive('bea', {...back, type: 'forward'})
  expect(seek.mock.calls).toEqual([['forward'], ['backward']])
  expect(notify).toHaveBeenCalledExactlyOnceWith('bea', 'movie', 'backward')
  control.setGrant('movie', 'bea', false)
  await control.receive('bea', {...request, sequence: 3})
  expect(seek).toHaveBeenCalledTimes(2)
  expect(command).not.toHaveBeenCalled()
  await expect(control.toggleLocal('forward', 'movie')).resolves.toBe('forward')
})

it('allows a seek-only grant without authorizing the global Play/Pause command', async () => {
  const {active, send, command, report, connected} = setup()
  const seek = vi.fn().mockResolvedValue('sent')
  const host = new PlaybackControl(active, send, command, vi.fn(), report, connected, undefined,
    {supported: () => true, send: seek})
  const viewer = setup()
  host.setSeekOnly('movie')
  host.setGrant('movie', 'bea', true)
  const permission = send.mock.calls[0][1]
  expect(permission).toMatchObject({seek: true, seekOnly: true})
  await viewer.control.receive('alex', permission)
  expect(viewer.control.canSeek('alex', 'movie')).toBe(true)
  expect(viewer.control.canToggle('alex', 'movie')).toBe(false)
  await expect(viewer.control.toggle('alex', 'movie')).rejects.toThrow('unavailable')
  expect(viewer.send).not.toHaveBeenCalled()
  const request = {share: 'movie', grant: permission.grant, sequence: 1}
  await host.receive('bea', {...request, type: 'play-pause'})
  expect(command).not.toHaveBeenCalled()
  await host.receive('bea', {...request, type: 'forward', sequence: 2})
  expect(seek).toHaveBeenCalledExactlyOnceWith('forward')
})

it('keeps older grants on play/pause and retries only the identical advertised seek', async () => {
  vi.useFakeTimers()
  const {control, send} = setup()
  const old = {type: 'grant', share: 'movie', grant: crypto.randomUUID()}
  await control.receive('alex', old)
  await expect(control.toggle('alex', 'movie', 'forward')).resolves.toBe('unavailable')
  expect(send).not.toHaveBeenCalled()
  const play = control.toggle('alex', 'movie')
  expect(send.mock.calls[0][1].type).toBe('play-pause')
  await control.receive('alex', {...old, type: 'result', sequence: 1, result: 'toggle'})
  await expect(play).resolves.toBe('toggle')
  const grant = {...old, grant: crypto.randomUUID(), replay: true, seek: true}
  await control.receive('alex', grant)
  const pending = control.toggle('alex', 'movie', 'backward')
  await control.receive('alex', {...grant, type: 'result', sequence: 1, result: 'forward'})
  await vi.advanceTimersByTimeAsync(1000)
  expect(send.mock.calls[1]).toEqual(send.mock.calls[2])
  await control.receive('alex', {...grant, type: 'result', sequence: 1, result: 'backward'})
  await expect(pending).resolves.toBe('backward')
})

it('recognizes the physical Space key when the keyboard layout omits its character', () => {
  const space = {key: 'Unidentified', code: 'Space'} as KeyboardEvent
  expect(playbackSpace(space)).toBe(true)
  expect(playbackSpace({...space, key: ' ', code: ''})).toBe(true)
  expect(playbackSpace({...space, isComposing: true})).toBe(false)
  expect(playbackSpace({...space, ctrlKey: true})).toBe(false)
  expect(playbackSpace({...space, code: 'Enter'})).toBe(false)
})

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

it.each(['request', 'result'])('recovers a lost %s with one native command and one notification', async lost => {
  vi.useFakeTimers()
  const host = setup()
  const viewer = setup()
  const notify = vi.fn()
  const presenter = new PlaybackControl(host.active, host.send, host.command, vi.fn(), host.report, host.connected, notify)
  let dropped = false
  host.send.mockImplementation((_peer, message) => {
    if (lost === 'result' && message.type === 'result' && !dropped) dropped = true
    else void viewer.control.receive('alex', message)
    return true
  })
  viewer.send.mockImplementation((_peer, message) => {
    if (lost === 'request' && !dropped) dropped = true
    else void presenter.receive('bea', message)
    return true
  })
  presenter.setGrant('movie', 'bea', true)
  const pending = viewer.control.toggle('alex', 'movie')
  await vi.advanceTimersByTimeAsync(1000)
  expect(viewer.send).toHaveBeenCalledTimes(2)
  expect(viewer.send.mock.calls[0]).toEqual(viewer.send.mock.calls[1])
  await expect(pending).resolves.toBe('toggle')
  expect(host.command).toHaveBeenCalledTimes(1)
  expect(notify).toHaveBeenCalledTimes(1)
})

it('cancels the acknowledgement retry if the presenter revokes access', async () => {
  vi.useFakeTimers()
  const {control, send} = setup()
  const scope = {share: 'movie', grant: crypto.randomUUID()}
  await control.receive('alex', {type: 'grant', ...scope, replay: true})
  const pending = expect(control.toggle('alex', 'movie')).rejects.toThrow('denied')
  await control.receive('alex', {type: 'revoke', ...scope})
  await vi.advanceTimersByTimeAsync(1000)
  await pending
  expect(send).toHaveBeenCalledOnce()
})

it('does not execute or acknowledge an in-flight duplicate before the helper responds', async () => {
  const {control, command, send} = setup()
  let finish!: (result: PlaybackResult) => void
  command.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  control.setGrant('movie', 'bea', true)
  const request = {type: 'play-pause', share: 'movie', grant: send.mock.calls[0][1].grant, sequence: 1}
  const pending = control.receive('bea', request)
  await control.receive('bea', request)
  expect(command).toHaveBeenCalledOnce()
  expect(send).toHaveBeenCalledOnce()
  finish('pause')
  await pending
  await control.receive('bea', request)
  expect(command).toHaveBeenCalledOnce()
  expect(send).toHaveBeenLastCalledWith('bea', {...request, type: 'result', result: 'pause'})
  control.setGrant('movie', 'bea', false)
  await control.receive('bea', request)
  expect(send).toHaveBeenLastCalledWith('bea', {...request, type: 'result', result: 'denied'})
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
