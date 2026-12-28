import {afterEach, beforeEach, expect, it, vi} from 'vitest'

const electron = vi.hoisted(() => ({
  app: {name: 'Roomtone', isPackaged: false},
  desktopCapturer: {getSources: vi.fn()},
  shell: {openExternal: vi.fn()},
  systemPreferences: {getMediaAccessStatus: vi.fn(), askForMediaAccess: vi.fn()},
}))
vi.mock('electron', () => electron)
const {getMediaAccessStatus, askForMediaAccess} = electron.systemPreferences
const {getSources} = electron.desktopCapturer
const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!

// access.ts chooses the OS policy at module load.
function loadAccess(platform: NodeJS.Platform) {
  Object.defineProperty(process, 'platform', {value: platform})
  vi.resetModules()
  return import('./access')
}

beforeEach(() => {
  vi.resetAllMocks()
  electron.app.isPackaged = false
})
afterEach(() => {
  Object.defineProperty(process, 'platform', originalPlatform)
  vi.unstubAllEnvs()
})

it('keeps Windows 10 on tab audio and requires a recognized Windows 11 build for loopback', async () => {
  const {supportsWindowsLoopback} = await loadAccess('win32')
  for (const kernel of ['10.0.19045', '10.0.20348', '10.0.21999', '10.0', 'unknown', '10.0.22000x']) {
    expect(supportsWindowsLoopback(kernel)).toBe(false)
  }
  for (const kernel of ['10.0.22000', '10.0.22631', '10.0.26200']) {
    expect(supportsWindowsLoopback(kernel)).toBe(true)
  }
})

it('reads permission states without opening devices, requesting access or guessing audio consent', async () => {
  const {mediaPermissions} = await loadAccess('darwin')
  getMediaAccessStatus.mockReturnValueOnce('granted').mockReturnValueOnce('denied').mockReturnValueOnce('not-determined')
  expect(mediaPermissions(false)).toEqual({
    microphone: 'granted', camera: 'denied', screen: 'not-determined', audio: 'unknown', accessibility: 'unknown',
  })
  expect(getMediaAccessStatus.mock.calls).toEqual([['microphone'], ['camera'], ['screen']])
  expect(askForMediaAccess).not.toHaveBeenCalled()
  expect(getSources).not.toHaveBeenCalled()
  expect(electron.shell.openExternal).not.toHaveBeenCalled()
})

it('distinguishes Windows desktop access from a per-share sound choice', async () => {
  const {mediaPermissions} = await loadAccess('win32')
  getMediaAccessStatus.mockReturnValueOnce('restricted').mockReturnValueOnce('unknown')
  expect(mediaPermissions(false)).toEqual({
    microphone: 'restricted', camera: 'unknown', screen: 'not-required', audio: 'per-share', accessibility: 'not-required',
  })
  expect(getMediaAccessStatus.mock.calls).toEqual([['microphone'], ['camera']])
  expect(askForMediaAccess).not.toHaveBeenCalled()
})

it('requests only the selected macOS input and prompts only on first use', async () => {
  const {requestAccess} = await loadAccess('darwin')
  getMediaAccessStatus.mockReturnValueOnce('not-determined').mockReturnValue('granted')
  askForMediaAccess.mockResolvedValue(true)
  await requestAccess('camera', false)
  await requestAccess('camera', false)
  await requestAccess('microphone', false)
  expect(askForMediaAccess.mock.calls).toEqual([['camera']])
  expect(getMediaAccessStatus.mock.calls).toEqual([['camera'], ['camera'], ['microphone']])
})

it('distinguishes a declined first prompt, a previous denial and a system restriction', async () => {
  const {requestAccess} = await loadAccess('darwin')
  getMediaAccessStatus.mockReturnValueOnce('not-determined').mockReturnValueOnce('denied').mockReturnValue('restricted')
  askForMediaAccess.mockResolvedValue(false)
  await expect(requestAccess('microphone', false)).rejects.toThrow(/Electron\.app.*Microphone/)
  electron.app.isPackaged = true
  await expect(requestAccess('camera', false)).rejects.toThrow(/Roomtone.*Camera/)
  await expect(requestAccess('camera', false)).rejects.toThrow('restricts camera access')
  expect(askForMediaAccess).toHaveBeenCalledTimes(1)
  expect(electron.shell.openExternal).not.toHaveBeenCalled()
})

it('checks Windows privacy settings without running a macOS prompt', async () => {
  const {requestAccess, openSettings} = await loadAccess('win32')
  getMediaAccessStatus.mockReturnValueOnce('unknown').mockReturnValue('denied')
  await requestAccess('microphone', false)
  await expect(requestAccess('camera', false)).rejects.toThrow(/Windows privacy settings/)
  expect(askForMediaAccess).not.toHaveBeenCalled()
  await openSettings('camera', false)
  await openSettings('microphone', false)
  await openSettings('screen', false)
  await openSettings('audio', false)
  await expect(openSettings('accessibility', false)).rejects.toThrow(/system privacy settings/)
  expect(electron.shell.openExternal.mock.calls).toEqual([
    ['ms-settings:privacy-webcam'], ['ms-settings:privacy-microphone'],
    ['ms-settings:display'], ['ms-settings:sound'],
  ])
})

it('checks screen recording without collecting thumbnails or prompting again after a denial', async () => {
  const {requestScreenAccess} = await loadAccess('darwin')
  getMediaAccessStatus.mockReturnValueOnce('not-determined').mockReturnValueOnce('granted').mockReturnValue('denied')
  await requestScreenAccess(true)
  await requestScreenAccess(false)
  await expect(requestScreenAccess(false)).rejects.toThrow(/Screen & System Audio Recording/)
  expect(getSources).toHaveBeenCalledExactlyOnceWith({types: ['screen'], thumbnailSize: {width: 0, height: 0}})
})

it('keeps test mode inert and rejects invalid settings targets even in test mode', async () => {
  const {requestAccess, openSettings, getScreens} = await loadAccess('darwin')
  await requestAccess('camera', true)
  await openSettings('microphone', true)
  expect(await getScreens(true)).toEqual([])
  await expect(requestAccess('screen' as 'camera', true)).rejects.toThrow('Invalid device permission')
  await expect(openSettings('https://example.test' as 'screen', false)).rejects.toThrow('Invalid permission settings')
  expect(getMediaAccessStatus).not.toHaveBeenCalled()
  expect(askForMediaAccess).not.toHaveBeenCalled()
  expect(getSources).not.toHaveBeenCalled()
  expect(electron.shell.openExternal).not.toHaveBeenCalled()
})

it('requests screen discovery before reading macOS consent and discards results on denial', async () => {
  const {getScreens, openSettings} = await loadAccess('darwin')
  const sources = [{id: 'screen:0:0'}]
  getSources.mockResolvedValue(sources)
  getMediaAccessStatus.mockReturnValueOnce('denied').mockReturnValue('granted')
  await expect(getScreens(false)).rejects.toThrow(/Screen & System Audio Recording/)
  expect(getSources).toHaveBeenCalledBefore(getMediaAccessStatus)
  expect(await getScreens(false)).toBe(sources)
  await openSettings('audio', false)
  expect(electron.shell.openExternal).toHaveBeenCalledWith(
    'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture')
  await openSettings('accessibility', false)
  expect(electron.shell.openExternal).toHaveBeenCalledWith(
    'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility')
})

it('treats a canceled Linux picker as empty and distinguishes Wayland and X11 failures', async () => {
  const {requestAccess, getScreens} = await loadAccess('linux')
  await requestAccess('microphone', false)
  vi.stubEnv('XDG_SESSION_TYPE', 'wayland')
  getSources.mockRejectedValueOnce(Error('User canceled')).mockRejectedValue(Error('Failed to get sources'))
  expect(await getScreens(false)).toEqual([])
  await expect(getScreens(false)).rejects.toThrow(/desktop picker/)
  vi.stubEnv('XDG_SESSION_TYPE', 'x11')
  await expect(getScreens(false)).rejects.toThrow(/Unable to list screens/)
  expect(getMediaAccessStatus).not.toHaveBeenCalled()
  expect(askForMediaAccess).not.toHaveBeenCalled()
})
