import {app, desktopCapturer, shell, systemPreferences} from 'electron'
import type {PermissionStates, PermissionStatus} from '../src/contracts'

type Input = 'camera' | 'microphone'
type Access = Input | 'audio' | 'screen'
const mac = process.platform === 'darwin'
const windows = process.platform === 'win32'

export function mediaPermissions(testMode: boolean): PermissionStates {
  function read(kind: Input | 'screen'): PermissionStatus {
    if (testMode) return 'not-determined'
    if (!mac && !windows) return 'unknown'
    try {
      return systemPreferences.getMediaAccessStatus(kind)
    } catch {
      return 'unknown'
    }
  }
  return {
    microphone: read('microphone'),
    camera: read('camera'),
    screen: windows ? 'not-required' : read('screen'),
    audio: windows ? 'per-share' : 'unknown',
    accessibility: windows ? 'not-required' : testMode ? 'not-determined' : 'unknown',
  }
}

export function supportsWindowsLoopback(kernel: string) {
  // Windows 10 and 11 both report 10.0. Keep the Windows 10 tab workflow.
  const build = /^10\.0\.(\d+)$/.exec(kernel)
  return !!build && Number(build[1]) >= 22000
}

function accessHint(kind: Access) {
  const name = app.isPackaged ? app.name : 'Electron.app'
  const pane = kind === 'screen' || kind === 'audio' ? 'Screen & System Audio Recording'
    : kind === 'camera' ? 'Camera' : 'Microphone'
  if (mac) return `Allow ${name} in System Settings → Privacy & Security → ${pane}, then quit and reopen the app.`
  return `Allow desktop apps to use your ${kind} in Windows privacy settings, then try again.`
}

export async function requestAccess(kind: Input, testMode: boolean) {
  if (kind !== 'camera' && kind !== 'microphone') throw Error('Invalid device permission.')
  // Windows and Linux request device access through getUserMedia in the renderer.
  if (testMode || (!mac && !windows)) return
  const status = systemPreferences.getMediaAccessStatus(kind)
  if (status === 'granted') return
  if (mac && status === 'not-determined' && await systemPreferences.askForMediaAccess(kind)) return
  if (status === 'restricted') throw Error('Your system restricts ' + kind + ' access.')
  if (mac || status === 'denied') throw Error(accessHint(kind))
}

export async function openSettings(kind: Access | 'accessibility', testMode: boolean) {
  if (!['screen', 'camera', 'microphone', 'audio', 'accessibility'].includes(kind)) throw Error('Invalid permission settings.')
  if (testMode) return
  const section = kind === 'accessibility' ? 'Accessibility' : kind === 'camera' ? 'Camera' :
    kind === 'microphone' ? 'Microphone' : 'ScreenCapture'
  if (mac) {
    await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_' + section)
  } else if (windows && kind !== 'accessibility') {
    const page = {camera: 'privacy-webcam', microphone: 'privacy-microphone', screen: 'display', audio: 'sound'}
    await shell.openExternal('ms-settings:' + page[kind])
  } else {
    throw Error('Open your system privacy settings to review capture permissions.')
  }
}

// Request recording permission without replacing the share picker’s pending selection.
export async function requestScreenAccess(testMode: boolean) {
  if (testMode || !mac) return
  const status = systemPreferences.getMediaAccessStatus('screen')
  if (status === 'granted') return
  if (status !== 'denied' && status !== 'restricted') {
    try {
      await desktopCapturer.getSources({types: ['screen'], thumbnailSize: {width: 0, height: 0}})
    } catch {
      throw Error(accessHint('screen'))
    }
    if (systemPreferences.getMediaAccessStatus('screen') === 'granted') return
  }
  throw Error(accessHint('screen'))
}

export async function getScreens(testMode: boolean) {
  // Listing sources may prompt for screen recording on the first attempt.
  if (testMode) return []
  let sources: Electron.DesktopCapturerSource[]
  try {
    sources = await desktopCapturer.getSources({types: ['window', 'screen'], thumbnailSize: {width: 240, height: 135}})
  } catch (error) {
    if (error instanceof Error && /cancel|abort/i.test(error.message)) return []
    if (process.platform === 'linux' && process.env.XDG_SESSION_TYPE === 'wayland') {
      throw Error('Screen sharing was canceled or unavailable. Choose a screen in the desktop picker and try again.')
    }
    if (mac) throw Error(accessHint('screen'))
    throw Error('Unable to list screens. Check your screen sharing permissions and try again.')
  }
  if (mac && systemPreferences.getMediaAccessStatus('screen') !== 'granted') {
    throw Error(accessHint('screen'))
  }
  return sources
}

export function captureError(message: string) {
  if (mac && /permission|denied|not authorized|no access|OSStatus/i.test(message)) {
    return 'Unable to start app audio. ' + accessHint('audio')
  }
  if (/ENOENT|EACCES/.test(message)) return 'The audio helper is missing or cannot run. Reinstall the app.'
  return message || 'Audio source stopped.'
}
