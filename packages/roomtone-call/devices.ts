import type {Device} from './contracts'
import {availableChoice} from './preferences'
import {type VideoSettings} from './quality'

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

export function cameraConstraints(settings: VideoSettings): MediaTrackConstraints {
  return {
    width: {ideal: settings.camera === 720 ? 1280 : 854},
    height: {ideal: settings.camera},
    frameRate: {ideal: settings.fps, max: settings.fps},
  }
}
