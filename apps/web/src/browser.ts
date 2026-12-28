import {cameraConstraints} from '../../../packages/roomtone-call/devices'
import {screenConstraints, type VideoSettings} from '../../../packages/roomtone-call/quality'

export function canPresent(): boolean {
  if (!navigator.mediaDevices?.getDisplayMedia) return false
  // Only desktop Google Chrome is a supported presenter. Other Chromium
  // browsers can expose the same capture APIs and Chrome user-agent token.
  const browser = navigator as Navigator & {
    userAgentData?: {mobile: boolean; brands: {brand: string}[]}
    brave?: unknown
  }
  const ua = browser.userAgent
  if (browser.brave || /Android|Mobile|iPhone|iPad|iPod/.test(ua)) return false
  if (browser.userAgentData) {
    return !browser.userAgentData.mobile && browser.userAgentData.brands.some(item => item.brand === 'Google Chrome')
  }
  return /\bChrome\/\d+/.test(ua) && !/\b(?:Edg|OPR|Vivaldi|Chromium|SamsungBrowser)\//.test(ua)
}

export function canRouteOutput(): boolean {
  return typeof HTMLMediaElement !== 'undefined' && typeof HTMLMediaElement.prototype.setSinkId === 'function'
}

export function canFloat(): boolean {
  const pip = (window as Window & {documentPictureInPicture?: {requestWindow?: unknown}}).documentPictureInPicture
  return typeof pip?.requestWindow === 'function'
}

function captureError(error: unknown, source: 'film tab' | 'microphone' | 'camera') {
  const name = error instanceof Error ? error.name : ''
  const film = source === 'film tab'
  switch (name) {
    case 'AbortError':
      return Error('Capture was canceled. Try again when ready.')
    case 'NotAllowedError':
      return Error(film
        ? 'Sharing was canceled or blocked. Allow screen sharing and choose the film tab again.'
        : 'Allow ' + source + ' access in your browser’s site settings, then try again.')
    case 'NotFoundError':
    case 'OverconstrainedError':
      return Error(film ? 'Open the film tab and try sharing again.' : 'The selected ' + source + ' is unavailable. Choose another device.')
    case 'NotReadableError':
      return Error(film ? 'The browser could not capture that tab. Check screen recording permissions and try again.'
        : 'The ' + source + ' is busy or unavailable. Close other apps using it and try again.')
    case 'InvalidStateError':
      return Error('Return to the Roomtone tab and try again.')
    default:
      return Error('Could not start the ' + source + '. Check browser permissions and try again.')
  }
}

export async function captureFilm(settings: VideoSettings): Promise<MediaStream> {
  if (!canPresent()) throw Error('Open this room in desktop Chrome to share a film with sound.')
  const options = {
    video: {...screenConstraints(settings), displaySurface: 'browser'},
    audio: true,
    selfBrowserSurface: 'exclude',
    systemAudio: 'exclude',
    surfaceSwitching: 'exclude',
    monitorTypeSurfaces: 'exclude',
  }
  let stream: MediaStream
  try {
    stream = await navigator.mediaDevices.getDisplayMedia(options)
  } catch (error) {
    throw captureError(error, 'film tab')
  }

  const [video] = stream.getVideoTracks()
  if (video?.readyState !== 'live' || video.getSettings().displaySurface !== 'browser') {
    stream.getTracks().forEach(track => track.stop())
    throw Error('Choose the Chrome tab playing the film and enable tab audio.')
  }
  // The caller offers a fresh selection or confirms video-only sharing.
  for (const track of stream.getAudioTracks()) {
    if (track.readyState !== 'live') stream.removeTrack(track)
  }
  video.contentHint = 'motion'
  return stream
}

export async function openInput(kind: 'camera' | 'mic', id: string, settings: VideoSettings): Promise<MediaStreamTrack> {
  const source = kind === 'mic' ? 'microphone' : 'camera'
  if (!navigator.mediaDevices?.getUserMedia) throw Error('This browser cannot access the ' + source + ' here. Use HTTPS and check site permissions.')
  const selection = id && id !== 'default' ? {deviceId: {exact: id}} : {}
  let stream: MediaStream
  try {
    stream = await navigator.mediaDevices.getUserMedia(kind === 'mic'
      ? {audio: {...selection, echoCancellation: true, noiseSuppression: true}}
      : {video: {...selection, ...cameraConstraints(settings)}})
  } catch (error) {
    throw captureError(error, source)
  }
  const [track] = kind === 'mic' ? stream.getAudioTracks() : stream.getVideoTracks()
  if (track?.readyState !== 'live' || (selection.deviceId && track.getSettings().deviceId !== id)) {
    stream.getTracks().forEach(item => item.stop())
    throw Error('The selected ' + source + ' is unavailable. Choose another device.')
  }
  return track
}
