import {useEffect, useState, type ReactNode} from 'react'
import type {RemoteVideoTrack} from 'livekit-client'
import {VideoFrame} from '../../../packages/roomtone-call/video-frame'
import {useFullscreenControls} from '../../../packages/roomtone-call/fullscreen-controls'
import {ShareControls} from '../../../packages/roomtone-call/share-controls'
import {useSpeakers} from '../../../packages/roomtone-call/use-speakers'
export {useSpeakers}
import {Maximize, Minimize, MicOff, MonitorUp} from 'lucide-react'
import {IconButton} from './controls'
import {TileAudio} from './audio-controls'
import type {Device, SeekDirection, SharePlayback} from './contracts'
import {SpeakerPip} from './speaker-pip'
import {PlaybackAccess, PlaybackPulse, usePlaybackControl, type PlaybackShortcut} from './share-controls'
import type {Call} from './session'
import type {Layout} from './preferences'
import './stage.css'

type Video = {track: MediaStreamTrack; video?: RemoteVideoTrack}
type Person = {id: string; name: string; camera?: Video; muted: boolean; notice?: number; direction?: SeekDirection}
type Share = Video & {id: string; sourceId: string; owner: string; name: string; label: string; muted: boolean; playback?: SharePlayback}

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
    {person.notice && <PlaybackPulse key={person.notice} direction={person.direction}/>}
  </figure>
}

function ShareTile({call, outputs, share, focused, fullscreen, speaker, speaking, toggleFullscreen, shortcut, select, deviceControls}: {
  call: Call; outputs: Device[]; share: Share; focused: boolean; fullscreen: boolean; speaker?: Person; speaking: boolean
  toggleFullscreen: (id: string, tile: HTMLElement) => Promise<void>
  shortcut: PlaybackShortcut; select: () => void; deviceControls: ReactNode
}) {
  const {allowed, seek, play, overlay, button} = usePlaybackControl(call, share.owner, share.sourceId, shortcut,
    {name: share.name, playback: share.playback})
  const [hideSpeaker, setHideSpeaker] = useState(false)
  const {controlsVisible, showControls} = useFullscreenControls(fullscreen)
  useEffect(() => {
    if (!fullscreen) setHideSpeaker(false)
  }, [fullscreen])
  return <figure data-kind="share" data-share-id={share.id} data-focus={focused} aria-label={share.name + ' · ' + share.label}
    data-playback-target={shortcut === 'toggle' && allowed}
    tabIndex={0} aria-keyshortcuts={seek ? (play ? 'Space ArrowLeft ArrowRight' : 'ArrowLeft ArrowRight') : play ? 'Space' : undefined}
    aria-description={play ? 'Press Space to play or pause' + (seek ? ' or the arrow keys to seek' : '') :
      seek ? 'Press the arrow keys to seek' : undefined}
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
    <ShareControls fullscreen={fullscreen} visible={controlsVisible} playback={button} devices={deviceControls}>
      {share.owner === call.identity && <PlaybackAccess call={call} shareId={share.sourceId}/>}
      <TileAudio call={call} outputs={outputs} owner={share.owner} name={share.name} shareId={share.sourceId}/>
      <IconButton icon={fullscreen ? Minimize : Maximize} label={fullscreen ? 'Exit fullscreen' : 'Fullscreen'}
        onClick={event => toggleFullscreen(share.id, event.currentTarget.closest('figure')!)}/>
    </ShareControls>
    {fullscreen && speaker && !hideSpeaker && <SpeakerPip name={speaker.name} preferences={call.preferences}
      close={() => setHideSpeaker(true)}>
      <PersonTile call={call} outputs={outputs} person={{...speaker, notice: call.playbackNotice?.id,
        direction: call.playbackNotice?.direction}} speaking={speaking}/>
    </SpeakerPip>}
    {overlay}
  </figure>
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
    people.push({id, name, camera, muted, notice, direction: notice ? call.playbackNotice?.direction : undefined})
    for (const item of sources) {
      if (item.source.kind === 'share') {
        shares.push({...item, id: id + '/' + item.source.id, sourceId: item.source.id, owner: id, name: mine ? 'You' : name,
          label: item.source.label, playback: item.source.playback})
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
      // Only a confirmed HTML fullscreen element owns the speaker and controls.
      setFullId(document.fullscreenElement?.getAttribute('data-share-id') ?? '')
    }
    document.addEventListener('fullscreenchange', changed)
    return () => document.removeEventListener('fullscreenchange', changed)
  }, [setFullId])
  async function toggleFullscreen(id: string, tile: HTMLElement) {
    try {
      if (document.fullscreenElement === tile) {
        await document.exitFullscreen()
      } else {
        // Removing the shared tile also releases its fullscreen session.
        await tile.requestFullscreen()
        if (document.fullscreenElement === tile) {
          setFullId(id)
          tile.focus({preventScroll: true})
        }
      }
    } catch (error) {
      if (!document.fullscreenElement) setFullId('')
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
