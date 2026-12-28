import {cameraConstraints} from '../../../packages/roomtone-call/devices'
import {defaultVideoSettings} from './quality'
export * from '../../../packages/roomtone-call/devices'

export class DevicePermissionError extends Error {
  constructor(readonly permission: 'camera' | 'microphone', message: string) {
    super(message)
  }
}

export async function openDevice(kind: 'mic' | 'camera', id = 'default', settings = defaultVideoSettings) {
  const permission = kind === 'mic' ? 'microphone' : 'camera'
  try {
    await window.desktop.requestAccess(permission)
  } catch (error) {
    if (error instanceof Error) throw new DevicePermissionError(permission, error.message)
    throw error
  }
  const selection = id === 'default' ? {} : {deviceId: {exact: id}}
  let stream: MediaStream
  try {
    stream = await navigator.mediaDevices.getUserMedia(kind === 'mic'
      ? {audio: {...selection, echoCancellation: true, noiseSuppression: true}}
      : {video: {...selection, ...cameraConstraints(settings)}})
  } catch (error) {
    if (error instanceof DOMException) {
      if (error.name === 'NotAllowedError') {
        if (window.desktop.platform === 'win32') {
          throw new DevicePermissionError(permission, 'Allow desktop apps to use your ' + permission + ' in Windows privacy settings.')
        }
        const message = 'Roomtone could not access the ' + permission + '. Restart the app and try again.'
        if (window.desktop.platform === 'darwin') throw new DevicePermissionError(permission, message)
        throw Error(message)
      }
      if (error.name === 'NotFoundError') throw Error('Connect a ' + permission + ' and try again.')
      if (error.name === 'NotReadableError') throw Error('The ' + permission + ' is busy. Close other apps using it and try again.')
    }
    throw error
  }
  const track = stream.getTracks()[0]
  if (!track || (id !== 'default' && track.getSettings().deviceId !== id)) {
    stream.getTracks().forEach(item => item.stop())
    throw Error('The selected ' + permission + ' is unavailable.')
  }
  return track
}
