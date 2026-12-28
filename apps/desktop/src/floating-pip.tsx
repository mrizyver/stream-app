import {useEffect, useRef, useState} from 'react'
import {PictureInPicture2} from 'lucide-react'
import {PipButtons, usePipDrag} from './pip-controls'
import {floatingPanelHeight, resizePip} from './pip-position'
import {PlaybackPulse} from './share-controls'
import {DeviceButton, IconButton} from './controls'
import type {PipMedia, PipSnapshot} from './contracts'
import type {Call} from './session'
import './floating-pip.css'

// Only the selected remote camera crosses the window boundary. Keep audio
// and the shared screen in the call window and stop sampling on hide.
function sendFrames(track: MediaStreamTrack, send: (frame: string) => Promise<void>, report: (error: unknown) => void) {
  const video = document.createElement('video')
  video.muted = true
  video.srcObject = new MediaStream([track])
  const canvas = document.createElement('canvas')
  canvas.width = 320
  canvas.height = 180
  const context = canvas.getContext('2d')!
  let closed = false
  let sending = false
  void video.play().catch(error => { if (!closed) report(error) })
  const timer = setInterval(() => {
    if (sending || !video.videoWidth || !video.videoHeight || track.readyState !== 'live') return
    const scale = Math.max(canvas.width / video.videoWidth, canvas.height / video.videoHeight)
    const width = video.videoWidth * scale
    const height = video.videoHeight * scale
    context.drawImage(video, (canvas.width - width) / 2, (canvas.height - height) / 2, width, height)
    sending = true
    void send(canvas.toDataURL('image/jpeg', 0.75))
      .catch(error => { if (!closed) report(error) })
      .finally(() => { sending = false })
  }, 100)
  return () => {
    closed = true
    clearInterval(timer)
    video.pause()
    video.srcObject = null
  }
}

type PipControls = {media: PipMedia; setMedia: (kind: 'camera' | 'mic', enabled: boolean) => void}

function PipDevices({media, setMedia}: PipControls) {
  return <>
    <DeviceButton kind="camera" active={media.camera} disabled={media.busy} setMedia={setMedia}/>
    <DeviceButton kind="mic" active={media.mic} disabled={media.busy} setMedia={setMedia}/>
  </>
}

export function PipControl({call, lastSpeaker, media, setMedia}: PipControls & {call: Call; lastSpeaker: string}) {
  const [enabled, setEnabled] = useState(true)
  const [visible, setVisible] = useState(false)
  const notice = call.playbackNotice?.id
  const direction = call.playbackNotice?.direction
  const speaker = call.participants.get(lastSpeaker) ?? call.participants.values().next().value
  const camera = speaker && [...call.incoming.values()].find(item =>
    item.key.startsWith(speaker.identity + '/') && item.source.kind === 'camera' && !item.muted)?.track
  const name = speaker?.name || (speaker ? 'Guest' : 'Waiting for others')
  const latest = useRef<PipSnapshot>({name})
  const {camera: cameraOn, mic, busy} = media

  useEffect(() => window.desktop.onPipMedia(setMedia), [setMedia])

  useEffect(() => window.desktop.onPipEvent(event => {
    if (event === 'closed') setEnabled(false)
    setVisible(event === 'shown')
  }), [call])

  useEffect(() => {
    void window.desktop.setFloatingPip(enabled).catch(error => call.fail(error))
    return () => { void window.desktop.setFloatingPip(false).catch(() => {}) }
  }, [call, enabled])

  useEffect(() => {
    if (!enabled || !visible) return
    latest.current = {name, notice: latest.current.notice, direction: latest.current.direction, media: latest.current.media}
    const report = (error: unknown) => { setEnabled(false); call.fail(error) }
    void window.desktop.updatePip(latest.current).catch(report)
    if (camera) return sendFrames(camera, frame => {
      latest.current = {...latest.current, frame}
      return window.desktop.updatePip(latest.current)
    }, report)
  }, [call, enabled, visible, name, speaker?.identity, camera])

  // Keep the camera running and the last frame visible as the pulse starts and ends.
  useEffect(() => {
    if (!enabled || !visible) return
    latest.current = {...latest.current, notice, direction, media: {camera: cameraOn, mic, busy}}
    void window.desktop.updatePip(latest.current).catch(error => { setEnabled(false); call.fail(error) })
  }, [call, enabled, visible, notice, direction, cameraOn, mic, busy])

  return <IconButton icon={PictureInPicture2} aria-pressed={enabled}
    label={enabled ? 'Disable picture-in-picture' : 'Enable picture-in-picture'}
    tip={enabled ? 'PiP off' : 'PiP on'} onClick={() => setEnabled(!enabled)}/>
}

export function FloatingPip() {
  const [snapshot, setSnapshot] = useState<PipSnapshot>()
  useEffect(() => window.pip.onSnapshot(setSnapshot), [])
  const position = () => ({left: window.screenX, top: window.screenY, width: window.innerWidth})
  const drag = usePipDrag(position, window.pip.arrange)
  return <div className="floating-pip" style={{gridTemplateRows: 'minmax(0, 1fr) ' + floatingPanelHeight + 'px'}} {...drag}>
    <div className="pip-video">
      {snapshot?.frame ? <img src={snapshot.frame} alt=""/> :
        <b aria-hidden="true">{Array.from(snapshot?.name || '')[0]?.toUpperCase()}</b>}
      <span data-pip-speaker>{snapshot?.name}</span>
      {snapshot?.notice && <PlaybackPulse key={snapshot.notice} direction={snapshot.direction}/>}
    </div>
    {snapshot?.media && <div className="pip-actions">
      <PipDevices media={snapshot.media} setMedia={window.pip.setMedia}/>
    </div>}
    <PipButtons resize={() => window.pip.arrange(resizePip(position()))} close={() => void window.pip.close()}/>
  </div>
}
