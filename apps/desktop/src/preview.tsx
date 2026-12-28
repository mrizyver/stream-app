import {useEffect, useRef, useState} from 'react'
import {Mic, MicOff, Video, VideoOff, Volume2, VolumeX} from 'lucide-react'
import {IconButton} from './controls'
import {usePermissions} from './permissions-context'
import {level} from './playback'
import {defaultDevice, deviceChoices, openDevice, selectedInput} from './devices'
import type {Device} from './contracts'
import type {Problem} from './errors'
import type {Preferences} from './preferences'
import type {VideoSettings} from './quality'

type Preview = 'camera' | 'microphone' | 'speaker'
type Input = 'mic' | 'camera'
export type PreviewInputs = Map<Input, {
  device: Device
  ready: Promise<void>
  take: () => MediaStreamTrack | undefined
}>
const icons = {
  camera: {off: VideoOff, on: Video},
  microphone: {off: MicOff, on: Mic},
  speaker: {off: VolumeX, on: Volume2},
}

function PreviewControl({kind, device, choices, choose, onError, inputs, busy, videoSettings, name}: {
  kind: Preview; device: Device; choices?: Device[]; choose?: (id: string) => void
  name?: string
  videoSettings?: VideoSettings
  inputs: PreviewInputs; busy: boolean
  onError: (message: unknown, permission?: Problem['permission']) => void
}) {
  const [active, setActive] = useState(false)
  const {ask} = usePermissions()
  const video = useRef<HTMLVideoElement>(null)
  const meter = useRef<HTMLMeterElement>(null)
  const id = device.id

  useEffect(() => {
    if (!active) return
    let disposed = false
    let track: MediaStreamTrack | undefined
    let timer: ReturnType<typeof setInterval> | undefined
    let context: AudioContext | undefined
    let speaker: HTMLAudioElement | undefined
    const preview = video.current
    const indicator = meter.current
    const start = async () => {
      if (kind === 'speaker') {
        context = new AudioContext()
        const tone = context.createOscillator()
        const gain = context.createGain()
        gain.gain.value = 0.06
        tone.frequency.value = 440
        const destination = context.createMediaStreamDestination()
        tone.connect(gain).connect(destination)
        track = destination.stream.getAudioTracks()[0]
        speaker = new Audio()
        speaker.srcObject = destination.stream
        speaker.muted = window.desktop.testMode
        if (id) await speaker.setSinkId(id)
        if (disposed) return
        await speaker.play()
        if (disposed) return
        tone.start()
        tone.stop(context.currentTime + 0.6)
        timer = setTimeout(() => setActive(false), 700)
        return
      }
      track = await openDevice(kind === 'camera' ? 'camera' : 'mic', id, videoSettings)
      if (disposed) {
        track.stop()
        return
      }
      track.onended = () => setActive(false)
      const stream = new MediaStream([track])
      if (preview) {
        preview.srcObject = stream
      } else if (indicator) {
        context = new AudioContext()
        const analyser = context.createAnalyser()
        context.createMediaStreamSource(stream).connect(analyser)
        timer = setInterval(() => {
          indicator.value = Math.min(1, level(analyser) * 4)
        }, 100)
      }
    }
    const input = kind === 'microphone' ? 'mic' : kind
    let finish!: () => void
    const ready = new Promise<void>(resolve => { finish = resolve })
    start().catch(error => {
      if (!disposed) {
        if (input !== 'speaker') inputs.delete(input)
        onError(error)
        setActive(false)
      }
    }).finally(finish)
    if (input !== 'speaker') {
      // Transfer ownership before unmount so preview cleanup only detaches its meter and video.
      inputs.set(input, {device, ready, take: () => {
        if (track?.readyState !== 'live') return
        const live = track
        track = undefined
        return live
      }})
    }
    return () => {
      disposed = true
      if (input !== 'speaker') inputs.delete(input)
      finish()
      clearInterval(timer)
      if (preview) preview.srcObject = null
      if (indicator) indicator.value = 0
      if (speaker) {
        speaker.pause()
        speaker.srcObject = null
      }
      if (track) {
        track.onended = null
        track.stop()
      }
      void context?.close()
    }
  }, [active, kind, id, onError, inputs, videoSettings])

  const label = active ? 'Stop ' + kind : (kind === 'speaker' ? 'Test ' : 'Preview ') + kind
  return <div className={'preview-control ' + kind}>
    {kind === 'camera' && <div className="preview-frame">
      {active ? <video className="preview-video" ref={video} muted autoPlay playsInline/> :
        name && <b className="initial" aria-hidden="true">{Array.from(name)[0]?.toUpperCase()}</b>}
    </div>}
    <div className="preview-row">
      {choices && choose ? <select aria-label={'Preview ' + kind + ' device'} value={id} disabled={busy}
        onChange={event => choose(event.target.value)}>
        {choices.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
      </select> : <div><strong>Output</strong><small>{device.label}</small></div>}
      <IconButton type="button" icon={active ? icons[kind].on : icons[kind].off}
        label={label} tip={kind === 'microphone' ? (active ? 'Stop mic' : 'Preview mic') : label}
        disabled={busy && !active} aria-pressed={active} onClick={async () => {
          if (active || kind === 'speaker' || await ask(kind)) setActive(!active)
        }}/>
    </div>
    {kind === 'microphone' && active && <meter ref={meter} aria-label="Microphone level" min="0" max="1"/>}
  </div>
}

export function DevicePreview({devices, output, preferences, choose, onError, inputs, busy}: {
  devices: MediaDeviceInfo[]; output: string; preferences: Preferences; choose: (kind: Input, id: string) => void
  inputs: PreviewInputs; busy: boolean
  onError: (message: unknown, permission?: Problem['permission']) => void
}) {
  const speaker = devices.find(item => item.kind === 'audiooutput' && item.deviceId === output)
  return <div className="preview">
    <PreviewControl kind="camera" inputs={inputs} busy={busy} device={selectedInput(devices, 'camera', preferences.history.camera)}
      videoSettings={preferences.videoSettings} name={preferences.name.trim()}
      choices={deviceChoices(devices, 'camera')} choose={id => choose('camera', id)} onError={onError}/>
    <PreviewControl kind="microphone" inputs={inputs} busy={busy} device={selectedInput(devices, 'mic', preferences.history.mic)}
      choices={deviceChoices(devices, 'mic')} choose={id => choose('mic', id)} onError={onError}/>
    <PreviewControl kind="speaker" inputs={inputs} busy={busy} device={{id: output, label: speaker?.label || defaultDevice(devices, 'audiooutput').label}}
      onError={onError}/>
  </div>
}
