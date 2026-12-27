import {useEffect, useId, useRef} from 'react'
import {Ellipsis, Headphones} from 'lucide-react'
import {IconButton, soundIcon} from './controls'
import {defaultMix, type Device} from './contracts'
import {level} from './playback'
import type {Call} from './session'

export function Outputs({devices, value, change, label, defaultLabel}: {
  devices: Device[]; value: string; change: (id: string) => void; label: string
  defaultLabel?: string
}) {
  return <select aria-label={label} value={value} onChange={event => change(event.target.value)}>
    <option value="">{defaultLabel ?? 'Call output'}</option>
    {value === 'default' && <option value="default">System default</option>}
    {value && value !== 'default' && !devices.some(d => d.id === value) && <option value={value}>Disconnected</option>}
    {devices.map(d => <option key={d.id} value={d.id}>{d.label}</option>)}
  </select>
}

function Meter({meter}: {meter: AnalyserNode}) {
  const ref = useRef<HTMLMeterElement>(null)
  useEffect(() => {
    const timer = setInterval(() => {
      if (ref.current) ref.current.value = Math.min(1, level(meter) * 4)
    }, 100)
    return () => clearInterval(timer)
  }, [meter])
  return <meter ref={ref} min="0" max="1" aria-label="Audio level"/>
}

export function MicrophoneGain({call, id}: {call: Call; id: string}) {
  const entry = call.outgoing.get(id)
  if (!entry?.audio) return null
  const value = Math.round(entry.audio.gain.gain.value * 100)
  const label = entry.input ? 'Microphone level' : entry.source.label + ' gain'
  return <div className="row mic-gain" data-sending={entry.source.label}>
    <input type="range" min="0" max="100" aria-label={label} value={value}
      onChange={event => call.setGain(id, Number(event.target.value) / 100)}/>
    <span>{value}%</span>
    {!entry.input && <IconButton icon={soundIcon(entry.muted ? 0 : value / 100)}
      label={entry.muted ? 'Unmute' : 'Mute'} aria-pressed={entry.muted} disabled={!entry.publication}
      onClick={() => void call.mute(id).catch(error => call.fail(error))}/>}
  </div>
}

export function TileAudio({call, outputs, owner, name, shareId}: {
  call: Call; outputs: Device[]; owner: string; name: string; shareId?: string
}) {
  const id = useId()
  const mine = owner === call.identity
  if (mine && shareId) return null
  const label = (shareId ? 'Stream audio for ' : 'Audio for ') + name
  const belongs = (source: {kind: string; pair?: string}) => shareId
    ? source.pair === shareId && (source.kind === 'app' || source.kind === 'system')
    : source.kind === 'mic' || (source.kind === 'app' && !source.pair)
  const incoming = mine ? [] : [...call.incoming.values()].filter(item =>
    item.key.startsWith(owner + '/') && item.playback && belongs(item.source))
  const outgoing = mine ? [...call.outgoing.values()].filter(item => item.audio && item.source.kind === 'app' && !item.source.pair) : []
  if (!incoming.length && !outgoing.length) return null
  return <>
    <IconButton className="tile-audio" icon={Ellipsis} label={label} tip="Audio" popoverTarget={id}/>
    <div id={id} popover="auto" className="audio-menu" role="group" aria-label={label}>
      <h3>{name}</h3>
      {incoming.map(({key, source, muted, playback}) => {
        const mix = call.mixes.get(key) ?? defaultMix
        return <div className="channel" key={key} data-source={source.label}>
          <div className="row"><strong>{source.label}</strong><Meter meter={playback!.meter}/></div>
          {muted && <small>Muted by sender</small>}
          <div className="row">
            <IconButton icon={soundIcon(mix.muted || call.speakersMuted ? 0 : mix.volume)}
              label={mix.muted ? 'Unmute' : 'Mute'} aria-pressed={mix.muted}
              onClick={() => call.mix(key, {muted: !mix.muted})}/>
            <input aria-label={source.label + ' volume'} type="range" min="0" max="100"
              value={Math.round(mix.volume * 100)} onChange={e => call.mix(key, {volume: Number(e.target.value) / 100})}/>
            <span>{Math.round(mix.volume * 100)}%</span>
          </div>
          <Outputs label={source.label + ' output'} devices={outputs} value={mix.output}
            change={output => call.mix(key, {output})}/>
          {playback!.error && <IconButton icon={Headphones} label="Use system default" tip="Default output"
            onClick={() => call.mix(key, {output: 'default'})}/>}
        </div>
      })}
      {outgoing.map(({source, audio}) => <div key={source.id} className="channel" data-sending={source.label}>
        <div className="row"><strong>{source.label}</strong><Meter meter={audio!.meter}/></div>
        <div className="row">
          <input aria-label={source.label + ' gain'} type="range" min="0" max="100"
            value={Math.round(audio!.gain.gain.value * 100)} onChange={event => call.setGain(source.id, Number(event.target.value) / 100)}/>
          <span>{Math.round(audio!.gain.gain.value * 100)}%</span>
        </div>
      </div>)}
    </div>
  </>
}
