import {afterEach, expect, it, vi} from 'vitest'
import {RoomEvent, type LocalTrackPublication, type RemoteParticipant} from 'livekit-client'
import {Call} from './session'
import {Preferences} from './preferences'
import {openDevice} from './devices'
import {captureAudio} from './pcm'
import {encodeSource} from './contracts'

vi.mock('./devices', async importOriginal => ({
  ...await importOriginal<typeof import('./devices')>(),
  openDevice: vi.fn(),
}))
vi.mock('./pcm', () => ({captureAudio: vi.fn()}))

const device = (id: string) => ({id, label: id})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return {promise, resolve}
}

function track(kind: 'video' | 'audio', deviceId: string) {
  return {
    kind, label: deviceId, readyState: 'live', enabled: true, onended: null,
    stop: vi.fn(), getSettings: () => ({deviceId}),
  } as unknown as MediaStreamTrack
}

function setup() {
  const node = {connect: (target: unknown) => target, disconnect: vi.fn()}
  const context = {
    createMediaStreamSource: () => node,
    createAnalyser: () => node,
    createGain: () => ({...node, gain: {value: 1}}),
    createMediaStreamDestination: () => {
      const output = track('audio', 'mixed')
      return {...node, stream: {getAudioTracks: () => [output], getTracks: () => [output]}}
    },
    close: vi.fn(),
  }
  vi.stubGlobal('AudioContext', class { constructor() { return context } })
  vi.stubGlobal('MediaStream', class {})
  vi.stubGlobal('Audio', class {
    sinkId = ''
    play = vi.fn().mockResolvedValue(undefined)
    pause = vi.fn()
  })
  const enumerateDevices = vi.fn<() => Promise<MediaDeviceInfo[]>>()
  const getDisplayMedia = vi.fn<() => Promise<MediaStream>>()
  vi.stubGlobal('navigator', {mediaDevices: {enumerateDevices, getDisplayMedia}})
  const selectScreen = vi.fn().mockResolvedValue(undefined)
  const endScreen = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('window', {desktop: {selectScreen, endScreen}})
  const preferences = new Preferences({getItem: () => null, setItem: vi.fn()} as unknown as Storage)
  const report = vi.fn()
  const call = new Call(vi.fn(), report, preferences)
  const publication = {mute: vi.fn(), unmute: vi.fn()} as unknown as LocalTrackPublication
  const publish = vi.spyOn(call.room.localParticipant, 'publishTrack').mockResolvedValue(publication)
  const unpublish = vi.spyOn(call.room.localParticipant, 'unpublishTrack').mockResolvedValue(undefined)
  const disconnect = vi.spyOn(call.room, 'disconnect').mockResolvedValue(undefined)
  return {call, preferences, publication, publish, unpublish, disconnect, context, enumerateDevices, report,
    selectScreen, endScreen, getDisplayMedia}
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.resetAllMocks()
  vi.unstubAllGlobals()
})

it('allows just one camera while a different camera is still waiting for permission', async () => {
  const {call, publish} = setup()
  const waiting = deferred<MediaStreamTrack>()
  vi.mocked(openDevice).mockReturnValueOnce(waiting.promise).mockResolvedValueOnce(track('video', 'second'))
  const first = call.add('camera', device('first'))
  const second = call.add('camera', device('second'))
  waiting.resolve(track('video', 'first'))
  await expect(second).rejects.toThrow('already active')
  await first
  expect(openDevice).toHaveBeenCalledTimes(1)
  expect(publish).toHaveBeenCalledTimes(1)
  call.close()
})

it('does not request new media after the call closes', async () => {
  const {call, publish} = setup()
  call.close()
  vi.mocked(openDevice).mockResolvedValue(track('video', 'camera'))
  await call.add('camera', device('camera'))
  expect(openDevice).not.toHaveBeenCalled()
  expect(publish).not.toHaveBeenCalled()
})

it('keeps a second screen selection from replacing one that is still starting', async () => {
  const {call, selectScreen, endScreen, getDisplayMedia, publish, preferences} = setup()
  preferences.setGain('system', 0)
  const waiting = deferred<MediaStream>()
  getDisplayMedia.mockReturnValueOnce(waiting.promise).mockResolvedValueOnce({
    getVideoTracks: () => [track('video', 'second')],
  } as unknown as MediaStream)
  const first = call.add('share', device('first'), undefined, false, false)
  const second = call.add('share', device('second'))
  waiting.resolve({getVideoTracks: () => [track('video', 'first')]} as unknown as MediaStream)
  await expect(second).rejects.toThrow('already active')
  await first
  expect(selectScreen).toHaveBeenCalledExactlyOnceWith('first')
  expect(publish).toHaveBeenCalledTimes(2)
  const [share, sound] = [...call.outgoing.values()]
  expect(sound.source).toMatchObject({kind: 'system', pair: share.source.id})
  expect(sound.audio?.gain.gain.value).toBe(1)
  expect(sound.muted).toBe(true)
  expect(sound.track.enabled).toBe(false)
  expect(captureAudio).not.toHaveBeenCalled()
  expect(endScreen).not.toHaveBeenCalled()
  call.remove(share.source.id)
  expect(endScreen).toHaveBeenCalledOnce()
  expect(call.outgoing.size).toBe(0)
  call.close()
})

it('releases screen authorization if display capture fails after selection', async () => {
  const {call, getDisplayMedia, endScreen} = setup()
  getDisplayMedia.mockRejectedValueOnce(Error('Screen unavailable'))
  await expect(call.add('share', device('first'))).rejects.toThrow('Screen unavailable')
  expect(endScreen).toHaveBeenCalledOnce()
  call.close()
})

it('cleans up the paired sound when the browser ends a share and lets the user share again', async () => {
  const {call, getDisplayMedia, endScreen, report} = setup()
  const screen = track('video', 'screen')
  getDisplayMedia.mockResolvedValueOnce({getVideoTracks: () => [screen]} as unknown as MediaStream)
  await call.add('share', device('first'), undefined, false, false)
  screen.onended?.(new Event('ended'))
  expect(call.outgoing.size).toBe(0)
  expect(endScreen).toHaveBeenCalledOnce()
  expect(report).toHaveBeenCalledWith(expect.stringContaining('Screen capture ended'))
  getDisplayMedia.mockResolvedValueOnce({getVideoTracks: () => [track('video', 'next')]} as unknown as MediaStream)
  await call.add('share', device('next'), undefined, false, false)
  expect(call.outgoing.size).toBe(2)
  call.close()
})

it('discards a late system capture and keeps the next share muted', async () => {
  const {call, getDisplayMedia} = setup()
  getDisplayMedia.mockImplementation(async () => ({
    getVideoTracks: () => [track('video', 'screen')],
  } as unknown as MediaStream))
  const pending = deferred<Awaited<ReturnType<typeof captureAudio>>>()
  vi.mocked(captureAudio).mockReturnValueOnce(pending.promise)
  await call.add('share', device('first'), undefined, false, false)
  const [first, sound] = [...call.outgoing.values()]
  const enabling = call.mute(sound.source.id)
  call.remove(first.source.id)
  await call.add('share', device('next'), undefined, false, false)
  const stop = vi.fn()
  pending.resolve({track: track('audio', 'system'), stop})
  await enabling
  expect(stop).toHaveBeenCalledOnce()
  expect([...call.outgoing.values()][1].muted).toBe(true)
  call.close()
})

it('releases a camera acquired after Stop all and allows a later retry', async () => {
  const {call, publish} = setup()
  const waiting = deferred<MediaStreamTrack>()
  const camera = track('video', 'camera')
  vi.mocked(openDevice).mockReturnValueOnce(waiting.promise).mockResolvedValueOnce(track('video', 'camera'))
  const pending = call.add('camera', device('camera'))
  call.stopAll()
  waiting.resolve(camera)
  await pending
  expect(camera.stop).toHaveBeenCalledTimes(1)
  expect(publish).not.toHaveBeenCalled()
  await call.add('camera', device('camera'))
  expect(publish).toHaveBeenCalledTimes(1)
  call.close()
})

it('stops a late app capture exactly once when the call closes during helper startup', async () => {
  const {call, publish, disconnect, context} = setup()
  const waiting = deferred<Awaited<ReturnType<typeof captureAudio>>>()
  vi.mocked(captureAudio).mockReturnValueOnce(waiting.promise)
  const pending = call.add('app', device('42'))
  const closed = vi.fn()
  call.onClose(closed)
  call.close()
  call.close()
  const stop = vi.fn()
  waiting.resolve({track: track('audio', 'player'), stop})
  await pending
  expect(stop).toHaveBeenCalledTimes(1)
  expect(closed).toHaveBeenCalledTimes(1)
  expect(disconnect).toHaveBeenCalledTimes(1)
  expect(context.close).toHaveBeenCalledTimes(1)
  expect(publish).not.toHaveBeenCalled()
})

it('unpublishes a late publication without restarting a stopped track', async () => {
  const {call, publish, publication, unpublish} = setup()
  const waiting = deferred<LocalTrackPublication>()
  publish.mockReturnValueOnce(waiting.promise)
  const camera = track('video', 'camera')
  const pending = call.publish({kind: 'camera', id: 'camera', label: 'Camera'}, camera)
  call.stopAll()
  waiting.resolve(publication)
  await pending
  expect(camera.stop).toHaveBeenCalledTimes(1)
  expect(camera.onended).toBeNull()
  expect(unpublish).toHaveBeenCalledExactlyOnceWith(camera)
  expect(call.outgoing.size).toBe(0)
  call.close()
})

it('releases the app helper and processed audio exactly once on removal', async () => {
  const {call, publish, unpublish} = setup()
  const capture = track('audio', 'player')
  const stop = vi.fn(() => capture.stop())
  vi.mocked(captureAudio).mockResolvedValueOnce({track: capture, stop})
  await call.add('app', device('42'))
  const entry = [...call.outgoing.values()][0]
  expect(entry.track).not.toBe(capture)
  expect(publish.mock.calls[0][0]).toBe(entry.track)
  call.remove(entry.source.id)
  call.close()
  expect(stop).toHaveBeenCalledTimes(1)
  expect(capture.stop).toHaveBeenCalledTimes(1)
  expect(entry.track.stop).toHaveBeenCalledTimes(1)
  expect(unpublish).toHaveBeenCalledExactlyOnceWith(entry.track)
})

it('releases a failed publication and lets the same device retry', async () => {
  const {call, publish, unpublish} = setup()
  const camera = track('video', 'camera')
  vi.mocked(openDevice).mockResolvedValueOnce(camera).mockResolvedValueOnce(track('video', 'camera'))
  publish.mockRejectedValueOnce(Error('Connection lost'))
  await expect(call.add('camera', device('camera'))).rejects.toThrow('Connection lost')
  expect(camera.stop).toHaveBeenCalledTimes(1)
  expect(call.outgoing.size).toBe(0)
  expect(unpublish).not.toHaveBeenCalled()
  await call.add('camera', device('camera'))
  expect(call.outgoing.size).toBe(1)
  call.close()
})

it('rejects a second microphone when the default resolves to the same physical device', async () => {
  const {call, publish} = setup()
  const usb = track('audio', 'usb')
  const duplicate = track('audio', 'usb')
  vi.mocked(openDevice).mockResolvedValueOnce(usb).mockResolvedValueOnce(duplicate)
  await call.add('mic', device('usb'))
  await expect(call.add('mic', device('default'))).rejects.toThrow('already active')
  expect(duplicate.stop).toHaveBeenCalledTimes(1)
  expect(usb.stop).not.toHaveBeenCalled()
  expect(publish).toHaveBeenCalledTimes(1)
  call.close()
})

it('stops only the affected microphone when fallback capture fails', async () => {
  const {call, enumerateDevices, report, unpublish} = setup()
  const first = track('audio', 'usb')
  const second = track('audio', 'other')
  const error = Error('Microphone unavailable')
  vi.mocked(openDevice).mockResolvedValueOnce(first).mockResolvedValueOnce(second).mockRejectedValueOnce(error)
  enumerateDevices.mockResolvedValue([])
  await call.add('mic', device('usb'))
  await call.add('mic', device('other'))
  first.onended!(new Event('ended'))
  await vi.waitFor(() => expect(report).toHaveBeenCalledExactlyOnceWith(error))
  expect(unpublish).toHaveBeenCalledTimes(1)
  expect(first.stop).toHaveBeenCalledTimes(1)
  expect(second.stop).not.toHaveBeenCalled()
  expect(call.outgoing.size).toBe(1)
  call.close()
})

it('preserves the published microphone, its mute, gain and saved preference after unplugging', async () => {
  const {call, preferences, publish, enumerateDevices} = setup()
  preferences.choose('mic', 'backup')
  preferences.choose('mic', 'usb')
  preferences.setGain('mic:backup', 0.3)
  const usb = track('audio', 'usb')
  const backup = track('audio', 'backup')
  vi.mocked(openDevice).mockResolvedValueOnce(usb).mockResolvedValueOnce(backup)
  enumerateDevices.mockResolvedValue([{kind: 'audioinput', deviceId: 'backup', label: 'Backup'} as MediaDeviceInfo])
  await call.add('mic', device('usb'))
  const entry = [...call.outgoing.values()][0]
  await call.mute(entry.source.id)
  usb.onended!(new Event('ended'))
  await vi.waitFor(() => expect(entry.audio?.capture).toBe(backup))
  expect(openDevice).toHaveBeenLastCalledWith('mic', 'backup')
  expect(usb.stop).toHaveBeenCalledTimes(1)
  expect(entry.audio?.gain.gain.value).toBe(0.3)
  expect(entry.muted).toBe(true)
  expect(preferences.history.mic).toEqual(['usb', 'backup'])
  expect(publish).toHaveBeenCalledTimes(1)
  call.close()
  expect(usb.stop).toHaveBeenCalledTimes(1)
  expect(backup.stop).toHaveBeenCalledTimes(1)
})

it.each(['default', 'usb'])('does not reopen an ended %s microphone when the device is still present', async id => {
  const {call, enumerateDevices, unpublish} = setup()
  const input = track('audio', 'usb')
  vi.mocked(openDevice).mockResolvedValueOnce(input)
  enumerateDevices.mockResolvedValue([{kind: 'audioinput', deviceId: 'usb', label: 'USB'} as MediaDeviceInfo])
  await call.add('mic', device(id))
  input.onended!(new Event('ended'))
  await vi.waitFor(() => expect(call.outgoing.size).toBe(0))
  expect(openDevice).toHaveBeenCalledTimes(1)
  expect(input.stop).toHaveBeenCalledTimes(1)
  expect(unpublish).toHaveBeenCalledTimes(1)
  call.close()
})

it('discards a replacement microphone that arrives after its source was removed', async () => {
  const {call, preferences, unpublish} = setup()
  const original = track('audio', 'original')
  const next = track('audio', 'next')
  const waiting = deferred<MediaStreamTrack>()
  vi.mocked(openDevice).mockResolvedValueOnce(original).mockReturnValueOnce(waiting.promise)
  await call.add('mic', device('original'))
  const id = [...call.outgoing.keys()][0]
  const switching = call.switchMic(id, device('next'))
  call.remove(id)
  waiting.resolve(next)
  await switching
  expect(original.stop).toHaveBeenCalledTimes(1)
  expect(next.stop).toHaveBeenCalledTimes(1)
  expect(preferences.history.mic).toEqual([])
  expect(unpublish).toHaveBeenCalledTimes(1)
  call.close()
})

it('keeps listener mixes isolated by participant when a reconnect replaces a track', () => {
  const {call} = setup()
  const publication = () => ({
    trackName: encodeSource({kind: 'mic', id: 'a', label: 'Mic'}),
    track: {kind: 'audio', mediaStreamTrack: track('audio', 'usb')},
    isMuted: false,
  })
  const first = publication()
  const second = publication()
  for (const [identity, pub] of [['one', first], ['two', second]] as const) {
    call.room.remoteParticipants.set(identity, {
      identity, trackPublications: new Map([['track', pub]]),
    } as unknown as RemoteParticipant)
  }
  call.room.emit(RoomEvent.Reconnected)
  const original = call.incoming.get('one/a')!.playback!
  const unaffected = call.incoming.get('two/a')!.playback!
  call.mix('one/a', {volume: 0.25, muted: true})
  first.track = publication().track
  call.room.emit(RoomEvent.Reconnected)
  expect(original.element.pause).toHaveBeenCalledTimes(1)
  expect(call.incoming.get('one/a')!.playback).not.toBe(original)
  expect(call.incoming.get('two/a')!.playback).toBe(unaffected)
  expect(call.mixes.get('one/a')).toMatchObject({volume: 0.25, muted: true})
  expect(call.mixes.has('two/a')).toBe(false)
  call.room.remoteParticipants.delete('two')
  call.room.emit(RoomEvent.Reconnected)
  expect(unaffected.element.pause).toHaveBeenCalledTimes(1)
  expect(call.incoming.size).toBe(1)
  call.close()
})
