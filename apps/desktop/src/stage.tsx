import {useEffect, useRef, useState, type ReactNode} from 'react'
import type {RemoteVideoTrack} from 'livekit-client'
import {level} from './playback'
import {Maximize, Minimize, MicOff, MonitorUp} from 'lucide-react'
import {IconButton} from './controls'
import {TileAudio} from './audio-controls'
import type {Device} from './contracts'
import {SpeakerPip} from './speaker-pip'
import {initialSpeaker, selectSpeaker, speakerInterval} from './speaker'
import {PlaybackPulse, usePlaybackControl, type PlaybackShortcut} from './share-controls'
import type {Call} from './session'
import type {Layout} from './preferences'
import './stage.css'

type Video = {track: MediaStreamTrack; video?: RemoteVideoTrack}
type Person = {id: string; name: string; camera?: Video; muted: boolean; notice?: number}
type Share = Video & {id: string; sourceId: string; owner: string; name: string; label: string; muted: boolean}

function VideoFrame({track, video}: Video) {
  const ref = useRef<HTMLVideoElement>(null)
  useEffect(() => {
    const element = ref.current!
    if (video) {
      video.attach(element)
      return () => { video.detach(element) }
    }
    element.srcObject = new MediaStream([track])
    return () => { element.srcObject = null }
  }, [track, video])
  return <video ref={ref} autoPlay muted playsInline/>
}

function PersonTile({call, outputs, person, speaking, focused}: {
  call: Call; outputs: Device[]; person: Person; speaking: boolean; focused?: boolean
}) {
  return <figure data-kind="person" data-local={person.id === call.identity} data-focus={focused}
    data-speaking={speaking} aria-label={person.name}>
    {person.camera ? <VideoFrame {...person.camera}/> :
      <b className="initial" aria-hidden="true">{Array.from(person.name)[0]?.toUpperCase()}</b>}
    <figcaption>
      <span>{person.name}</span>
      {person.muted && <MicOff size={15} aria-label="Microphone off"/>}
    </figcaption>
    <TileAudio call={call} outputs={outputs} owner={person.id} name={person.name}/>
    {person.notice && <PlaybackPulse key={person.notice}/>}
  </figure>
}

function ShareTile({call, outputs, share, focused, fullscreen, speaker, speaking, toggleFullscreen, shortcut, select, deviceControls}: {
  call: Call; outputs: Device[]; share: Share; focused: boolean; fullscreen: boolean; speaker?: Person; speaking: boolean
  toggleFullscreen: (id: string, tile: HTMLElement) => Promise<void>
  shortcut: PlaybackShortcut; select: () => void; deviceControls: ReactNode
}) {
  const {allowed, overlay, button} = usePlaybackControl(call, share.owner, share.sourceId, shortcut)
  const [hideSpeaker, setHideSpeaker] = useState(false)
  const [controlsVisible, setControlsVisible] = useState(false)
  const idle = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  function showControls() {
    setControlsVisible(true)
    clearTimeout(idle.current)
    idle.current = setTimeout(() => setControlsVisible(false), 3000)
  }
  useEffect(() => {
    if (!fullscreen) {
      setHideSpeaker(false)
      setControlsVisible(false)
    }
    return () => clearTimeout(idle.current)
  }, [fullscreen])
  return <figure data-kind="share" data-focus={focused} aria-label={share.name + ' · ' + share.label}
    data-playback-target={shortcut === 'toggle' && allowed}
    tabIndex={0} aria-keyshortcuts={allowed ? 'Space' : undefined}
    aria-description={allowed ? 'Press Space to play or pause' : undefined}
    onPointerEnter={fullscreen ? showControls : undefined}
    onPointerMove={fullscreen ? showControls : undefined}
    onFocus={event => {
      if (event.target === event.currentTarget || event.target.matches('[data-playback-button]')) select()
    }}
    onPointerDown={event => {
      if (event.button === 0 && !(event.target as Element).closest('button, .speaker-pip, .fullscreen-devices')) {
        event.currentTarget.focus({preventScroll: true})
      }
    }}>
    {share.muted ? <span>Screen paused for a slow connection</span> : <VideoFrame {...share}/>}
    <figcaption><MonitorUp size={16} aria-hidden="true"/><span>{share.label}</span><small>· {share.name}</small></figcaption>
    {button}
    <TileAudio call={call} outputs={outputs} owner={share.owner} name={share.name} shareId={share.sourceId}/>
    <IconButton icon={fullscreen ? Minimize : Maximize} label={fullscreen ? 'Exit fullscreen' : 'Fullscreen'}
      onClick={event => toggleFullscreen(share.id, event.currentTarget.parentElement!)}/>
    {fullscreen && speaker && !hideSpeaker && <SpeakerPip name={speaker.name} preferences={call.preferences}
      close={() => setHideSpeaker(true)}>
      <PersonTile call={call} outputs={outputs} person={{...speaker, notice: call.playbackNotice?.id}} speaking={speaking}/>
    </SpeakerPip>}
    {fullscreen && <div className="controls fullscreen-devices" role="group" aria-label="Camera and microphone"
      data-active={controlsVisible}>{deviceControls}</div>}
    {overlay}
  </figure>
}

export function useSpeakers(call: Call) {
  const [active, setActive] = useState<string[]>([])
  const [last, setLast] = useState('')
  useEffect(() => {
    let speaker = initialSpeaker
    const timer = setInterval(() => {
      const levels = new Map<string, number>()
      for (const item of call.incoming.values()) {
        if (item.source.kind !== 'mic' || item.muted || !item.playback) continue
        const id = item.key.split('/')[0]
        const volume = level(item.playback.meter)
        if (volume > 0.02) levels.set(id, Math.max(levels.get(id) ?? 0, volume))
      }
      const ids = [...levels.keys()]
      setActive(previous => previous.join('/') === ids.join('/') ? previous : ids)
      speaker = selectSpeaker(speaker, levels, call.participants)
      setLast(speaker.current)
    }, speakerInterval)
    return () => clearInterval(timer)
  }, [call])
  return {active, last}
}

export function Stage({call, outputs, layout, speakers, fullId, setFullId, deviceControls}: {
  call: Call; outputs: Device[]; layout: Layout; speakers: ReturnType<typeof useSpeakers>
  fullId: string; setFullId: (id: string) => void; deviceControls: ReactNode
}) {
  const [selected, setSelected] = useState('')
  const {active, last} = speakers
  const local = call.identity
  const people: Person[] = []
  const shares: Share[] = []
  for (const participant of [...call.participants.values(), {identity: local, name: call.preferences.name.trim()}]) {
    const id = participant.identity
    const mine = id === local
    const name = participant.name || 'Guest'
    const sources = mine ? [...call.outgoing.values()] :
      [...call.incoming.values()].filter(item => item.key.startsWith(id + '/'))
    const camera = sources.find(item => item.source.kind === 'camera' && !item.muted)
    const muted = (mine && call.microphonesMuted) || !sources.some(item => item.source.kind === 'mic' && !item.muted)
    const notice = call.playbackNotice?.peer === id ? call.playbackNotice.id : undefined
    people.push({id, name, camera, muted, notice})
    for (const item of sources) {
      if (item.source.kind === 'share') {
        shares.push({...item, id: id + '/' + item.source.id, sourceId: item.source.id, owner: id, name: mine ? 'You' : name, label: item.source.label})
      }
    }
  }
  const full = shares.find(share => share.id === fullId)
  const remote = people.filter(person => person.id !== local)
  const speaker = remote.find(person => person.id === last) ??
    remote.find(person => person.id === full?.owner) ?? remote[0]
  const focus = shares[0]?.id ?? speaker?.id ?? local
  const mode = full ? 'fullscreen' : layout === 'Auto' ? (shares.length ? 'sidebar' : 'grid') : layout.toLowerCase()
  // Never guess between two visible presentations or redirect a denied share to another player.
  const incoming = shares.filter(share => share.owner !== local)
  const ownShare = shares.find(share => share.owner === local)
  const shortcut = full?.id ?? (mode === 'spotlight' ? focus :
    shares.find(share => share.id === selected)?.id ?? ownShare?.id ?? (incoming.length === 1 ? incoming[0].id : undefined))
  const count = people.length + shares.length
  const columns = Math.ceil(Math.sqrt(count))
  const rows = Math.ceil(count / columns)

  useEffect(() => {
    const changed = () => {
      if (!document.fullscreenElement) setFullId('')
    }
    document.addEventListener('fullscreenchange', changed)
    return () => document.removeEventListener('fullscreenchange', changed)
  }, [setFullId])
  async function toggleFullscreen(id: string, tile: HTMLElement) {
    try {
      if (document.fullscreenElement === tile) {
        await document.exitFullscreen()
      } else {
        setFullId(id)
        // Removing the shared tile also releases its fullscreen session.
        await tile.requestFullscreen()
        if (document.fullscreenElement === tile) tile.focus({preventScroll: true})
      }
    } catch (error) {
      setFullId('')
      call.fail(error)
    }
  }

  return <div className="stage" data-layout={mode}
    style={{'--columns': columns, '--rows': rows, '--tiles': count} as React.CSSProperties}>
    {shares.map(share => <ShareTile key={share.id} share={share} call={call} outputs={outputs} deviceControls={deviceControls}
      shortcut={share.id === shortcut ? 'toggle' :
        !shortcut && share === incoming[0] ? 'select' : undefined}
      select={() => setSelected(share.id)}
      focused={share.id === (full?.id ?? focus)} fullscreen={full?.id === share.id}
      speaker={speaker} speaking={!!speaker && active.includes(speaker.id)} toggleFullscreen={toggleFullscreen}/>)}
    {!full && people.map(person => <PersonTile key={person.id} person={person} call={call} outputs={outputs}
      focused={person.id === focus} speaking={active.includes(person.id)}/>)}
  </div>
}
