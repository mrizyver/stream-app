import {useEffect, useEffectEvent, useRef, useState} from 'react'
import {Mic, MicOff, Video, VideoOff, Volume2, VolumeX} from 'lucide-react'
import {IconButton} from '../../../packages/roomtone-call/controls'
import {level} from '../../../packages/roomtone-call/playback'
import {defaultDevice, deviceChoices, selectedInput} from '../../../packages/roomtone-call/devices'
import type {Device} from '../../../packages/roomtone-call/contracts'
import type {Preferences} from '../../../packages/roomtone-call/preferences'
import type {VideoSettings} from '../../../packages/roomtone-call/quality'
import {canRouteOutput, openInput} from './browser'

type Input = 'camera' | 'mic'
export type PreviewInputs = Map<Input, {
  device: Device
  ready: Promise<void>
  take: () => MediaStreamTrack | undefined
  stop: () => void
}>

type PreviewProps = {
  inputs: PreviewInputs
  busy: boolean
  onError: (error: unknown) => void
  refresh: () => void
}

function InputPreview({kind, displayName, device, choices, choose, settings, inputs, busy, onError, refresh}: PreviewProps & {
  kind: Input
  displayName?: string
  device: Device
  choices: Device[]
  choose: (id: string) => void
  settings: VideoSettings
}) {
  const [active, setActive] = useState(false)
  const video = useRef<HTMLVideoElement>(null)
  const meter = useRef<HTMLMeterElement>(null)
  const {id} = device
  const camera = kind === 'camera'
  const started = useEffectEvent(() => refresh())
  const failed = useEffectEvent((error: unknown) => onError(error))

  useEffect(() => {
    if (!active) return
    const preview = video.current
    const indicator = meter.current
    const context = indicator ? new AudioContext() : undefined
    let disposed = false
    let track: MediaStreamTrack | undefined
    let timer: ReturnType<typeof setInterval> | undefined

    // A canceled preview must not keep a pending join waiting on a browser prompt.
    let finish!: () => void
    const ready = new Promise<void>(resolve => { finish = resolve })
    void openInput(kind, id, settings).then(capture => {
      if (disposed) {
        capture.stop()
        return
      }
      track = capture
      track.onended = () => setActive(false)
      const stream = new MediaStream([track])
      if (preview) preview.srcObject = stream
      if (context && indicator) {
        const analyser = context.createAnalyser()
        context.createMediaStreamSource(stream).connect(analyser)
        timer = setInterval(() => { indicator.value = Math.min(1, level(analyser) * 4) }, 100)
      }
      started()
    }).catch(error => {
      if (disposed) return
      inputs.delete(kind)
      failed(error)
      setActive(false)
    }).finally(finish)

    const stop = () => {
      // Both the join action and the lobby effect cleanup can stop a preview.
      if (disposed) return
      disposed = true
      finish()
      inputs.delete(kind)
      clearInterval(timer)
      if (preview) preview.srcObject = null
      if (track) {
        track.onended = null
        track.stop()
        track = undefined
      }
      void context?.close()
    }
    inputs.set(kind, {device, ready, stop: () => {
      stop()
      setActive(false)
    }, take: () => {
      // The call owns a transferred track. Unmounting the lobby only releases the preview.
      if (track?.readyState !== 'live') return
      const live = track
      live.onended = null
      track = undefined
      return live
    }})
    return stop
  }, [active, id, inputs, kind, settings])

  const name = camera ? 'camera' : 'microphone'
  const label = (active ? 'Stop ' : 'Preview ') + name
  const icon = camera ? (active ? Video : VideoOff) : (active ? Mic : MicOff)
  return <div className={'preview-control ' + name}>
    {camera && <div className="preview-frame">
      {active ? <video className="preview-video" ref={video} muted autoPlay playsInline/> :
        displayName && <b className="initial" aria-hidden="true">{Array.from(displayName)[0]?.toUpperCase()}</b>}
    </div>}
    <div className="preview-row">
      <select aria-label={'Preview ' + name + ' device'} value={id} disabled={busy}
        onChange={event => choose(event.target.value)}>
        {choices.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
      </select>
      <IconButton icon={icon} label={label} tip={camera ? label : (active ? 'Stop mic' : 'Preview mic')}
        disabled={busy && !active} aria-pressed={active} onClick={() => setActive(!active)}/>
    </div>
    {!camera && active && <meter ref={meter} aria-label="Microphone level" min="0" max="1"/>}
  </div>
}

function SpeakerTest({device, busy, onError}: {device: Device; busy: boolean; onError: PreviewProps['onError']}) {
  const [active, setActive] = useState(false)
  const stop = useRef<() => void>(undefined)
  useEffect(() => {
    const cancel = () => stop.current?.()
    window.addEventListener('pagehide', cancel)
    return () => {
      window.removeEventListener('pagehide', cancel)
      cancel()
    }
  }, [device.id, busy])

  async function test() {
    if (stop.current) return stop.current()
    const context = new AudioContext()
    const tone = context.createOscillator()
    const gain = context.createGain()
    const destination = context.createMediaStreamDestination()
    const speaker = new Audio()
    speaker.srcObject = destination.stream
    speaker.muted = import.meta.env.VITE_ROOMTONE_TEST === '1'
    gain.gain.value = 0.06
    tone.frequency.value = 440
    tone.connect(gain).connect(destination)
    const close = () => {
      stop.current = undefined
      tone.onended = null
      speaker.pause()
      speaker.srcObject = null
      destination.stream.getTracks().forEach(track => track.stop())
      void context.close()
      setActive(false)
    }
    stop.current = close
    setActive(true)
    try {
      if (device.id && device.id !== 'default') {
        if (!canRouteOutput()) throw Error('Output selection unavailable')
        await speaker.setSinkId(device.id)
      }
      if (stop.current !== close) return
      await Promise.all([context.resume(), speaker.play()])
      if (stop.current !== close) return
      tone.onended = close
      tone.start()
      tone.stop(context.currentTime + 0.6)
    } catch {
      if (stop.current !== close) return
      close()
      onError(Error('Could not test this speaker. Choose the system output and try again.'))
    }
  }

  return <div className="preview-control speaker">
    <div className="preview-row">
      <div><strong>Output</strong><small>{device.label}</small></div>
      <IconButton icon={active ? Volume2 : VolumeX} label={active ? 'Stop speaker' : 'Test speaker'}
        disabled={busy} aria-pressed={active} onClick={test}/>
    </div>
  </div>
}

export function DevicePreview({devices, output, preferences, choose, ...props}: PreviewProps & {
  devices: MediaDeviceInfo[]
  output: string
  preferences: Preferences
  choose: (kind: Input, id: string) => void
}) {
  const speaker = devices.find(item => item.kind === 'audiooutput' && item.deviceId === output)
  return <div className="preview">
    <InputPreview {...props} kind="camera" displayName={preferences.name.trim()} device={selectedInput(devices, 'camera', preferences.history.camera)}
      settings={preferences.videoSettings} choices={deviceChoices(devices, 'camera')} choose={id => choose('camera', id)}/>
    <InputPreview {...props} kind="mic" device={selectedInput(devices, 'mic', preferences.history.mic)}
      settings={preferences.videoSettings} choices={deviceChoices(devices, 'mic')} choose={id => choose('mic', id)}/>
    <SpeakerTest busy={props.busy} onError={props.onError}
      device={{id: output, label: speaker?.label || defaultDevice(devices, 'audiooutput').label}}/>
  </div>
}
