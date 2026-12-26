import type {Device} from './contracts'
import {availableChoice} from './preferences'
import {defaultVideoSettings, type VideoSettings} from './quality'

export function deviceName(device: MediaDeviceInfo) {
  return device.label.replace(/^Default\s*[-–:]\s*/i, '')
}

export function defaultDevice(devices: MediaDeviceInfo[], kind: MediaDeviceKind): Device {
  const available = devices.filter(item => item.kind === kind)
  const device = available.find(item => item.deviceId === 'default') ?? (kind === 'videoinput' ? available[0] : undefined)
  const fallback = {audioinput: 'Default microphone', videoinput: 'Default camera', audiooutput: 'System default'}[kind]
  return {id: 'default', label: device && deviceName(device) || fallback}
}

export function deviceChoices(devices: MediaDeviceInfo[], kind: 'mic' | 'camera') {
  const mediaKind = kind === 'mic' ? 'audioinput' : 'videoinput'
  const options = devices.filter(item => item.kind === mediaKind && item.deviceId && item.deviceId !== 'default')
    .map((item, index) => ({id: item.deviceId, label: deviceName(item) || (kind === 'mic' ? 'Microphone ' : 'Camera ') + (index + 1)}))
  return [defaultDevice(devices, mediaKind), ...options]
}

export function selectedInput(devices: MediaDeviceInfo[], kind: 'mic' | 'camera', history: string[]) {
  const options = deviceChoices(devices, kind)
  const id = availableChoice(history, options.map(item => item.id), 'default')
  return options.find(item => item.id === id)!
}

export class DevicePermissionError extends Error {
  constructor(readonly permission: 'camera' | 'microphone', message: string) {
    super(message)
  }
}

export function cameraConstraints(settings: VideoSettings): MediaTrackConstraints {
  return {
    width: {ideal: settings.camera === 720 ? 1280 : 854},
    height: {ideal: settings.camera},
    frameRate: {ideal: settings.fps, max: settings.fps},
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
        throw Error('Roomtone could not access the ' + permission + '. Restart the app and try again.')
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
