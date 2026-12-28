import {useEffect, useRef, type ButtonHTMLAttributes} from 'react'
import {Mic, MicOff, Video, VideoOff, Volume, Volume1, Volume2, VolumeX, type LucideIcon} from 'lucide-react'
import {level} from './playback'

type IconProps = ButtonHTMLAttributes<HTMLButtonElement> & {icon: LucideIcon; label: string; tip?: string; meter?: AnalyserNode}

export function Meter({meter}: {meter: AnalyserNode}) {
  const ref = useRef<HTMLMeterElement>(null)
  useEffect(() => {
    const timer = setInterval(() => {
      if (ref.current) ref.current.value = Math.min(1, level(meter) * 4)
    }, 100)
    return () => clearInterval(timer)
  }, [meter])
  return <meter ref={ref} min="0" max="1" aria-label="Audio level"/>
}

function Activity({meter}: {meter: AnalyserNode}) {
  const ring = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    const timer = setInterval(() => {
      const volume = Math.min(1, Math.max(0, (level(meter) - 0.002) * 12))
      ring.current?.style.setProperty('--level', volume.toFixed(2))
    }, 80)
    return () => clearInterval(timer)
  }, [meter])
  return <span ref={ring} className="audio-activity" aria-hidden="true"/>
}

export function IconButton({icon: Icon, label, tip = label, type = 'button', meter, ...props}: IconProps) {
  return <button type={type} {...props} aria-label={label} data-tip={tip}>
    {meter && <Activity meter={meter}/>}
    <Icon aria-hidden="true" size={20} strokeWidth={1.8}/>
  </button>
}

export function soundIcon(value: number) {
  if (value === 0) return VolumeX
  if (value <= 0.25) return Volume
  return value <= 0.6 ? Volume1 : Volume2
}

export function DeviceButton({kind, active, available = true, disabled, meter, setMedia}: {
  kind: 'camera' | 'mic'; active: boolean; available?: boolean; disabled: boolean; meter?: AnalyserNode
  setMedia: (kind: 'camera' | 'mic', enabled: boolean) => void
}) {
  const camera = kind === 'camera'
  const icon = camera ? (active ? Video : VideoOff) : (active ? Mic : MicOff)
  const label = camera ? (active ? 'Turn camera off' : 'Turn camera on') :
    active ? 'Mute microphones' : available ? 'Unmute microphones' : 'Turn microphone on'
  const tip = camera ? (active ? 'Camera off' : 'Camera on') : active ? 'Mute' : available ? 'Unmute' : 'Mic on'
  return <IconButton icon={icon} label={label} tip={tip} aria-pressed={active} disabled={disabled}
    meter={active ? meter : undefined} onClick={() => setMedia(kind, !active)}/>
}
