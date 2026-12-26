import {afterEach, expect, it, vi} from 'vitest'
import {deviceChoices, openDevice, selectedInput} from './devices'
import {describeError} from './errors'

afterEach(() => vi.unstubAllGlobals())

function setup(platform = 'darwin') {
  const requestAccess = vi.fn().mockResolvedValue(undefined)
  const getUserMedia = vi.fn()
  vi.stubGlobal('window', {desktop: {platform, requestAccess}})
  vi.stubGlobal('navigator', {mediaDevices: {getUserMedia}})
  return {requestAccess, getUserMedia}
}

it('resolves default labels without mistaking hidden devices for selectable inputs', () => {
  const devices = [
    {kind: 'audioinput', deviceId: 'default', label: 'Default – USB'},
    {kind: 'audioinput', deviceId: '', label: ''},
    {kind: 'audioinput', deviceId: 'usb', label: 'USB'},
    {kind: 'videoinput', deviceId: 'camera', label: ''},
  ] as MediaDeviceInfo[]
  expect(deviceChoices(devices, 'mic')).toEqual([{id: 'default', label: 'USB'}, {id: 'usb', label: 'USB'}])
  expect(deviceChoices(devices, 'camera')).toEqual([
    {id: 'default', label: 'Default camera'}, {id: 'camera', label: 'Camera 1'},
  ])
  expect(selectedInput(devices, 'mic', ['gone', 'usb']).id).toBe('usb')
  expect(selectedInput(devices, 'mic', ['default', 'usb']).id).toBe('default')
})

it('does not request a stream after a system refusal and exposes the correct settings action', async () => {
  const {requestAccess, getUserMedia} = setup()
  requestAccess.mockRejectedValueOnce(Error("Error invoking remote method 'request-access': Error: Denied"))
  await expect(openDevice('mic').catch(error => describeError(error))).resolves.toEqual({
    message: 'Denied', permission: 'microphone',
  })
  expect(requestAccess).toHaveBeenCalledWith('microphone')
  expect(getUserMedia).not.toHaveBeenCalled()
})

it.each([
  ['darwin', 'NotAllowedError', 'Restart the app', undefined],
  ['win32', 'NotAllowedError', 'Windows privacy settings', 'camera'],
  ['linux', 'NotFoundError', 'Connect a camera', undefined],
  ['darwin', 'NotReadableError', 'camera is busy', undefined],
])('maps %s %s to actionable feedback', async (platform, name, hint, permission) => {
  const {getUserMedia} = setup(platform)
  getUserMedia.mockRejectedValueOnce(new DOMException('Failed', name))
  const problem = await openDevice('camera').catch(error => describeError(error))
  expect(problem).toEqual({message: expect.stringContaining(hint), permission})
})

it('requests only the intended medium and releases a substituted input', async () => {
  const {getUserMedia} = setup()
  const track = {stop: vi.fn(), getSettings: () => ({deviceId: 'other'})}
  getUserMedia.mockResolvedValue({getTracks: () => [track]})
  expect(await openDevice('camera')).toBe(track)
  expect(getUserMedia).toHaveBeenCalledWith({video: {
    width: {ideal: 1280}, height: {ideal: 720}, frameRate: {ideal: 30, max: 30},
  }})
  expect(track.stop).not.toHaveBeenCalled()
  await expect(openDevice('mic', 'usb')).rejects.toThrow('selected microphone is unavailable')
  expect(getUserMedia).toHaveBeenLastCalledWith({
    audio: {deviceId: {exact: 'usb'}, echoCancellation: true, noiseSuppression: true},
  })
  expect(track.stop).toHaveBeenCalledTimes(1)
})
