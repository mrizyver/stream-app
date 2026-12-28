import {afterEach, expect, it, vi} from 'vitest'
import {defaultVideoSettings as settings} from '../../../packages/roomtone-call/quality'
import {canFloat, canPresent, canRouteOutput, captureFilm, openInput} from '../src/browser'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function browser(userAgent = 'Chrome/142.0.0.0 Safari/537.36') {
  const mediaDevices = {getDisplayMedia: vi.fn(), getUserMedia: vi.fn()}
  vi.stubGlobal('navigator', {userAgent, mediaDevices})
  return mediaDevices
}

function stream(surface = 'browser', sound = true) {
  const video = {readyState: 'live', stop: vi.fn(), getSettings: () => ({displaySurface: surface, deviceId: 'camera'})}
  const audio = {readyState: 'live', stop: vi.fn(), getSettings: () => ({deviceId: 'mic'})}
  const media = {
    getVideoTracks: () => [video],
    getAudioTracks: () => sound ? [audio] : [],
    getTracks: () => sound ? [video, audio] : [video],
    removeTrack: vi.fn(),
  }
  return {media, video, audio}
}

it.each(['Safari/605.1', 'Chrome/142.0 Edg/142.0', 'Chrome/142.0 OPR/120.0', 'Android Chrome/142.0 Mobile'])(
  'keeps %s in viewer mode even with display capture', async userAgent => {
    const devices = browser(userAgent)
    expect(canPresent()).toBe(false)
    await expect(captureFilm(settings)).rejects.toThrow('desktop Chrome')
    expect(devices.getDisplayMedia).not.toHaveBeenCalled()
  },
)

it('checks Chrome identity, the capture API and independent output and PiP capabilities', () => {
  const devices = browser()
  expect(canPresent()).toBe(true)
  vi.stubGlobal('navigator', {mediaDevices: devices, userAgent: 'Chrome/142', userAgentData: {
    mobile: false, brands: [{brand: 'Chromium'}],
  }})
  expect(canPresent()).toBe(false)
  vi.stubGlobal('navigator', {userAgent: 'Chrome/142'})
  expect(canPresent()).toBe(false)
  vi.stubGlobal('HTMLMediaElement', class {})
  vi.stubGlobal('window', {})
  expect(canRouteOutput()).toBe(false)
  expect(canFloat()).toBe(false)
  vi.stubGlobal('HTMLMediaElement', class {setSinkId() {}})
  vi.stubGlobal('window', {documentPictureInPicture: {requestWindow: vi.fn()}})
  expect(canRouteOutput()).toBe(true)
  expect(canFloat()).toBe(true)
})

it('requests picture and sound together and returns a live tab, including video-only results', async () => {
  const devices = browser()
  const withAudio = stream()
  const videoOnly = stream('browser', false)
  devices.getDisplayMedia.mockResolvedValueOnce(withAudio.media).mockResolvedValueOnce(videoOnly.media)
  expect(await captureFilm(settings)).toBe(withAudio.media)
  expect(devices.getDisplayMedia).toHaveBeenCalledWith({
    video: {width: {ideal: 1920, max: 1920}, height: {ideal: 1080, max: 1080},
      frameRate: {ideal: 30, max: 30}, displaySurface: 'browser'},
    audio: true, selfBrowserSurface: 'exclude', systemAudio: 'exclude',
    surfaceSwitching: 'exclude', monitorTypeSurfaces: 'exclude',
  })
  expect(await captureFilm(settings)).toBe(videoOnly.media)
  expect(videoOnly.video.stop).not.toHaveBeenCalled()
})

it.each(['window', 'monitor', ''])('releases all tracks for non-tab surface %s', async surface => {
  const devices = browser()
  const {media, video, audio} = stream(surface)
  devices.getDisplayMedia.mockResolvedValue(media)
  await expect(captureFilm(settings)).rejects.toThrow('Chrome tab')
  expect(video.stop).toHaveBeenCalledOnce()
  expect(audio.stop).toHaveBeenCalledOnce()
})

it('drops an already-ended audio track and rejects an ended video track', async () => {
  const devices = browser()
  const {media, video, audio} = stream()
  audio.readyState = 'ended'
  devices.getDisplayMedia.mockResolvedValue(media)
  expect(await captureFilm(settings)).toBe(media)
  expect(media.removeTrack).toHaveBeenCalledWith(audio)
  video.readyState = 'ended'
  await expect(captureFilm(settings)).rejects.toThrow('Chrome tab')
  expect(video.stop).toHaveBeenCalledOnce()
})

it('requests just the selected input with microphone processing or camera constraints', async () => {
  const devices = browser()
  const {media, video, audio} = stream()
  devices.getUserMedia.mockResolvedValue(media)
  expect(await openInput('mic', 'mic', settings)).toBe(audio)
  expect(devices.getUserMedia).toHaveBeenCalledWith({audio: {
    deviceId: {exact: 'mic'}, echoCancellation: true, noiseSuppression: true,
  }})
  expect(await openInput('camera', 'default', settings)).toBe(video)
  expect(devices.getUserMedia).toHaveBeenLastCalledWith({video: {
    width: {ideal: 1280}, height: {ideal: 720}, frameRate: {ideal: 30, max: 30},
  }})
  await expect(openInput('mic', 'lost', settings)).rejects.toThrow('unavailable')
  expect(audio.stop).toHaveBeenCalledOnce()
})

it('distinguishes cancellation, permission denial, missing and busy devices without leaking raw errors', async () => {
  const devices = browser()
  devices.getDisplayMedia.mockRejectedValue(new DOMException('private', 'AbortError'))
  await expect(captureFilm(settings)).rejects.toThrow('canceled')
  for (const [name, expected] of [['NotAllowedError', 'site settings'], ['NotFoundError', 'unavailable'],
    ['NotReadableError', 'busy'], ['OverconstrainedError', 'unavailable']]) {
    devices.getUserMedia.mockRejectedValue(new DOMException('private', name))
    await expect(openInput('mic', 'mic', settings)).rejects.toThrow(expected)
  }
})

it('filters private details and expired or invalid entries from saved, copied and downloaded logs', async () => {
  vi.useFakeTimers()
  const writeText = vi.fn()
  const now = Date.now()
  vi.stubGlobal('navigator', {clipboard: {writeText}})
  let stored = JSON.stringify([
    {time: now - 7 * 86400000, event: 'connected'},
    {time: now, event: 'https://private.example'},
    {time: now, event: 'capture', detail: 'secret'},
  ])
  vi.stubGlobal('localStorage', {
    getItem: () => stored,
    setItem: (_key: string, value: string) => { stored = value },
  })
  const {diagnostics} = await import('../src/diagnostics')
  diagnostics.log('device lost', 'private microphone name')
  diagnostics.log('private invitation')
  const expected = new Date(now).toISOString() + ' capture\n' + new Date(now).toISOString() + ' device lost'
  expect(stored).toBe(JSON.stringify([{time: now, event: 'capture'}, {time: now, event: 'device lost'}]))
  await diagnostics.copy()
  expect(writeText).toHaveBeenCalledWith(expected)
  const link = {click: vi.fn()}
  vi.stubGlobal('document', {createElement: () => link})
  const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:log')
  const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  diagnostics.download()
  expect(link.click).toHaveBeenCalledOnce()
  expect(await (create.mock.calls[0][0] as Blob).text()).toBe(expected)
  await vi.runAllTimersAsync()
  expect(revoke).toHaveBeenCalledWith('blob:log')
})

it('keeps safe events in memory when storage is denied, and reports blocked clipboard access', async () => {
  vi.resetModules()
  vi.stubGlobal('localStorage', {getItem: () => { throw Error('denied') }})
  const writeText = vi.fn()
  vi.stubGlobal('navigator', {clipboard: {writeText}})
  const {diagnostics} = await import('../src/diagnostics')
  diagnostics.log('error', 'private details')
  await diagnostics.copy()
  expect(writeText).toHaveBeenCalledWith(expect.stringMatching(/Z error$/))
  writeText.mockRejectedValue(Error('denied'))
  await expect(diagnostics.copy()).rejects.toThrow('Download')
})
