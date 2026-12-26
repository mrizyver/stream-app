import {afterEach, expect, it, vi} from 'vitest'
import {Playback} from './playback'

afterEach(() => vi.unstubAllGlobals())

function deferred() {
  let resolve!: () => void
  let reject!: (error: Error) => void
  const promise = new Promise<void>((success, failure) => {
    resolve = success
    reject = failure
  })
  return {promise, resolve, reject}
}

function setup() {
  const sink = vi.fn<(device: string) => Promise<void>>().mockResolvedValue(undefined)
  const play = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
  vi.stubGlobal('Audio', class {
    sinkId = ''
    muted = false
    async setSinkId(device: string) {
      await sink(device)
      this.sinkId = device
    }
    play = play
    pause = vi.fn()
  })
  vi.stubGlobal('MediaStream', class {})
  const node = {connect: (target: unknown) => target, disconnect: vi.fn()}
  const gain = {value: 1}
  const context = {
    createMediaStreamSource: () => node,
    createGain: () => ({...node, gain}),
    createAnalyser: () => node,
    createMediaStreamDestination: () => ({...node, stream: {getTracks: () => []}}),
  } as unknown as AudioContext
  const report = vi.fn()
  const changed = vi.fn()
  const fallback = vi.fn((_device: string) => playback.update(undefined, 'default', []))
  const playback = new Playback(context, {} as MediaStreamTrack, changed, report, fallback)
  return {playback, sink, play, report, changed, fallback, gain}
}

it('recovers a failed device switch while keeping the output muted until the fallback plays', async () => {
  const {playback, sink, play, fallback, report} = setup()
  const output = deferred()
  sink.mockRejectedValueOnce(new DOMException('Missing device', 'NotFoundError'))
  play.mockReturnValueOnce(output.promise)
  playback.update(undefined, 'headphones', ['headphones'])
  await vi.waitFor(() => expect(fallback).toHaveBeenCalledWith('headphones'))
  expect(playback.element.muted).toBe(true)
  output.resolve()
  await vi.waitFor(() => expect(playback.element.muted).toBe(false))
  expect(playback.error).toBe('')
  expect(report).not.toHaveBeenCalled()
})

it('ignores a stale rejection after a newer device was selected', async () => {
  const {playback, sink, fallback, report} = setup()
  const first = deferred()
  sink.mockReturnValueOnce(first.promise)
  playback.update(undefined, 'headphones', ['headphones'])
  await vi.waitFor(() => expect(sink).toHaveBeenCalledWith('headphones'))
  playback.update(undefined, 'speakers', ['speakers'])
  first.reject(Error('Removed'))
  await vi.waitFor(() => expect(playback.element.muted).toBe(false))
  expect(playback.element.sinkId).toBe('speakers')
  expect(fallback).not.toHaveBeenCalled()
  expect(report).not.toHaveBeenCalled()
})

it('falls back once if a selected output disappears during a switch', async () => {
  const {playback, sink, fallback} = setup()
  const first = deferred()
  sink.mockReturnValueOnce(first.promise)
  playback.update(undefined, 'headphones', ['headphones'])
  await vi.waitFor(() => expect(sink).toHaveBeenCalledWith('headphones'))
  playback.update(undefined, 'headphones', [])
  first.reject(Error('Removed'))
  await vi.waitFor(() => expect(playback.element.muted).toBe(false))
  expect(fallback).toHaveBeenCalledTimes(1)
  expect(fallback).toHaveBeenCalledWith('headphones')
})

it('reports a failed default without recursively triggering fallback or repeating the switch', async () => {
  const {playback, sink, fallback, report} = setup()
  playback.update(undefined, 'headphones', ['headphones'])
  await vi.waitFor(() => expect(playback.element.muted).toBe(false))
  sink.mockRejectedValueOnce(Error('No output'))
  playback.update(undefined, 'headphones', [])
  await vi.waitFor(() => expect(report).toHaveBeenCalledWith('Error: No output'))
  playback.update(undefined, 'default', [])
  expect(playback.element.muted).toBe(true)
  expect(fallback).toHaveBeenCalledTimes(1)
  expect(sink).toHaveBeenCalledTimes(2)
})

it('reports a playback failure without attributing it to the output device', async () => {
  const {playback, play, fallback, report} = setup()
  play.mockRejectedValueOnce(Error('Playback blocked'))
  playback.update(undefined, 'headphones', ['headphones'])
  await vi.waitFor(() => expect(report).toHaveBeenCalledWith('Error: Playback blocked'))
  expect(playback.element.muted).toBe(true)
  expect(fallback).not.toHaveBeenCalled()
})

it('ignores callbacks after closing and keeps the element muted', async () => {
  const {playback, sink, fallback, report, changed} = setup()
  const first = deferred()
  sink.mockReturnValueOnce(first.promise)
  playback.update(undefined, 'headphones', ['headphones'])
  await vi.waitFor(() => expect(sink).toHaveBeenCalledWith('headphones'))
  playback.close()
  first.reject(Error('Removed'))
  await new Promise(resolve => setImmediate(resolve))
  expect(playback.element.muted).toBe(true)
  expect(fallback).not.toHaveBeenCalled()
  expect(report).not.toHaveBeenCalled()
  expect(changed).not.toHaveBeenCalled()
})

it('keeps the first output silent when playback resolves after a newer routing choice', async () => {
  const {playback, play, sink, changed} = setup()
  const first = deferred()
  const second = deferred()
  play.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
  playback.update(undefined, 'headphones', ['headphones', 'speakers'])
  await vi.waitFor(() => expect(play).toHaveBeenCalledTimes(2))
  playback.update(undefined, 'speakers', ['headphones', 'speakers'])
  first.resolve()
  await vi.waitFor(() => expect(play).toHaveBeenCalledTimes(3))
  expect(playback.element.muted).toBe(true)
  expect(changed).not.toHaveBeenCalled()
  expect(sink.mock.calls).toEqual([['headphones'], ['speakers']])
  second.resolve()
  await vi.waitFor(() => expect(playback.element.muted).toBe(false))
  expect(changed).toHaveBeenCalledTimes(1)
  playback.close()
})

it('applies gain and mute changes during an output switch without restarting playback', async () => {
  const {playback, sink, play, gain} = setup()
  const pending = deferred()
  sink.mockReturnValueOnce(pending.promise)
  const mix = {volume: 0.3, muted: false, output: 'headphones'}
  playback.update(mix, 'speakers', ['headphones', 'speakers'])
  await vi.waitFor(() => expect(sink).toHaveBeenCalledTimes(1))
  playback.update({...mix, muted: true}, 'speakers', ['headphones', 'speakers'])
  expect(gain.value).toBe(0)
  pending.resolve()
  await vi.waitFor(() => expect(playback.element.muted).toBe(false))
  expect(gain.value).toBe(0)
  playback.update(mix, 'speakers', ['headphones', 'speakers'])
  expect(gain.value).toBe(0.3)
  expect(sink).toHaveBeenCalledTimes(1)
  expect(play).toHaveBeenCalledTimes(2)
  playback.close()
})
