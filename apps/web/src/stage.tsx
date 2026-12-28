import {useEffect, useId, useRef, useState, type CSSProperties, type ReactNode} from 'react'
import {createPortal} from 'react-dom'
import {Ellipsis, Maximize, Mic, MicOff, Minimize, MonitorUp, PictureInPicture2, Video, VideoOff} from 'lucide-react'
import {defaultMix, type Device, type Source} from '../../../packages/roomtone-call/contracts'
import {IconButton, Meter, soundIcon} from '../../../packages/roomtone-call/controls'
import {useFullscreenControls} from '../../../packages/roomtone-call/fullscreen-controls'
import {ShareControls, usePlaybackControl, type PlaybackShortcut} from '../../../packages/roomtone-call/share-controls'
import type {Layout} from '../../../packages/roomtone-call/preferences'
import {useSpeakers} from '../../../packages/roomtone-call/use-speakers'
import {VideoFrame} from '../../../packages/roomtone-call/video-frame'
import {SpeakerPip} from '../../../packages/roomtone-call/speaker-pip'
import {canFloat, canRouteOutput} from './browser'
import type {WebCall} from './call'
import '../../../packages/roomtone-call/stage.css'
import './stage.css'

type Controls = {
  call: WebCall
  onHelp: (kind: 'output' | 'pip' | 'fullscreen') => void
  setMedia: (kind: 'mic' | 'camera', active: boolean) => void
}
type Mixer = Pick<Controls, 'call' | 'onHelp'> & {outputs: Device[]}
type Person = {id: string; name: string; camera?: MediaStreamTrack; muted: boolean}
type Share = {id: string; sourceId: string; owner: string; name: string; track: MediaStreamTrack; muted: boolean
  playback: Source['playback']}

function FilmControls({call, share, shortcut, fullscreen, visible, devices, children}: {
  call: WebCall; share: Share; shortcut: PlaybackShortcut; fullscreen: boolean; visible: boolean; devices: ReactNode; children: ReactNode
}) {
  const viewer = share.owner !== call.identity
  const {button, overlay} = usePlaybackControl(call, share.owner, share.sourceId, shortcut,
    {web: true, name: share.name, playback: share.playback})
  return <>
    <ShareControls fullscreen={fullscreen} visible={visible} playback={viewer && button} devices={devices}>
      {children}
    </ShareControls>
    {viewer && overlay}
  </>
}

function TileAudio({call, outputs, owner, name, shareId, onHelp}: Mixer & {
  owner: string; name: string; shareId?: string
}) {
  const id = useId()
  const incoming = [...call.incoming.values()].filter(item =>
    item.key.startsWith(owner + '/') && item.playback && (shareId
      ? item.source.pair === shareId && ['app', 'system'].includes(item.source.kind)
      : item.source.kind === 'mic' || (item.source.kind === 'app' && !item.source.pair)))
  if (!incoming.length) return null
  const label = (shareId ? 'Stream audio for ' : 'Audio for ') + name
  return <>
    <IconButton className="tile-audio" icon={Ellipsis} label={label} tip="Audio" popoverTarget={id}/>
    <div id={id} popover="auto" className="audio-menu" role="group" aria-label={label}>
      <h3>{shareId ? 'Stream sound' : name}</h3>
      {incoming.map(({key, source, muted, playback}) => {
        const mix = call.mixes.get(key) ?? defaultMix
        return <div key={key} className="channel" data-source={source.label}>
          <div className="row"><strong>{source.label}</strong><Meter meter={playback!.meter}/></div>
          {muted && <small>Muted by sender</small>}
          <div className="row">
            <IconButton icon={soundIcon(mix.muted || call.speakersMuted ? 0 : mix.volume)}
              label={mix.muted ? 'Unmute' : 'Mute'} aria-pressed={mix.muted}
              onClick={() => call.mix(key, {muted: !mix.muted})}/>
            <input aria-label={source.label + ' volume'} type="range" min="0" max="100"
              value={Math.round(mix.volume * 100)} onChange={event => call.mix(key, {volume: Number(event.target.value) / 100})}/>
            <span>{Math.round(mix.volume * 100)}%</span>
          </div>
          {canRouteOutput() ? <select aria-label={source.label + ' output'} value={mix.output}
            onChange={event => call.mix(key, {output: event.target.value})}>
            <option value="">Call output</option>
            <option value="default">System default</option>
            {outputs.map(device => <option value={device.id} key={device.id}>{device.label}</option>)}
          </select> :
            <button type="button" className="system-output" onClick={() => onHelp('output')}>System output</button>}
        </div>
      })}
    </div>
  </>
}

function PersonTile({person, speaking, focused, mixer}: {
  person: Person; speaking: boolean; focused?: boolean; mixer?: Mixer
}) {
  return <figure data-kind="person" data-local={person.id === mixer?.call.identity} data-focus={focused} data-speaking={speaking} aria-label={person.name}>
    {person.camera ? <VideoFrame track={person.camera}/> :
      <b className="initial" aria-hidden="true">{Array.from(person.name)[0]?.toUpperCase()}</b>}
    <figcaption>
      <span>{person.name}</span>
      {person.muted && <MicOff size={15} aria-label="Microphone off"/>}
    </figcaption>
    {mixer && <TileAudio {...mixer} owner={person.id} name={person.name}/>}
  </figure>
}

function PreviewButtons({call, setMedia}: Pick<Controls, 'call' | 'setMedia'>) {
  const camera = !!call.source('camera')
  const mic = call.source('mic')
  const talking = !!mic && !mic.muted
  return <div className="pip-actions" onPointerDown={event => event.stopPropagation()}>
    <IconButton icon={camera ? Video : VideoOff} label={camera ? 'Camera off' : 'Camera on'}
      disabled={call.started.has('camera')} aria-pressed={camera} onClick={() => setMedia('camera', !camera)}/>
    <IconButton icon={talking ? Mic : MicOff} label={talking ? 'Mute microphone' : mic ? 'Unmute microphone' : 'Microphone on'}
      meter={talking ? mic?.audio?.meter : undefined} disabled={call.started.has('mic')} aria-pressed={talking} onClick={() => setMedia('mic', !talking)}/>
  </div>
}

export function Stage({call, outputs, layout, onHelp, fullId, setFullId, deviceControls, audioRetry}: Omit<Controls, 'setMedia'> & {
  outputs: Device[]; layout: Layout; fullId: string; setFullId: (id: string) => void
  deviceControls: ReactNode; audioRetry: ReactNode
}) {
  const [hideSpeaker, setHideSpeaker] = useState(false)
  const [selected, setSelected] = useState('')
  const {active, last} = useSpeakers(call)
  const {controlsVisible, showControls} = useFullscreenControls(!!fullId)
  useEffect(() => {
    if (!fullId) setHideSpeaker(false)
  }, [fullId])
  const mixer = {call, outputs, onHelp}
  const people: Person[] = []
  const shares: Share[] = []
  for (const participant of [...call.participants.values(), {identity: call.identity, name: call.preferences.name.trim()}]) {
    const id = participant.identity
    const name = participant.name || 'Guest'
    const sources = id === call.identity ? [...call.outgoing.values()] :
      [...call.incoming.values()].filter(item => item.key.startsWith(id + '/'))
    const camera = sources.find(item => item.source.kind === 'camera' && !item.muted)
    const muted = !sources.some(item => item.source.kind === 'mic' && !item.muted)
    people.push({id, name, camera: camera?.track, muted})
    for (const item of sources) {
      if (item.source.kind === 'share') {
        shares.push({id: id + '/' + item.source.id, sourceId: item.source.id, owner: id, name: id === call.identity ? 'You' : name,
          track: item.track, muted: item.muted, playback: item.source.playback})
      }
    }
  }

  const full = shares.find(share => share.id === fullId)
  useEffect(() => {
    if (fullId && !full) setFullId('')
  }, [fullId, full, setFullId])
  const remote = people.filter(person => person.id !== call.identity)
  const speaker = remote.find(person => person.id === last) ?? remote.find(person => person.id === full?.owner) ?? remote[0]
  const focus = shares[0]?.id ?? speaker?.id ?? call.identity
  const mode = full ? 'fullscreen' : layout === 'Auto' ? (shares.length ? 'sidebar' : 'grid') : layout.toLowerCase()
  const incoming = shares.filter(share => share.owner !== call.identity)
  const ownShare = shares.find(share => share.owner === call.identity)
  const shortcut = full?.id ?? (mode === 'spotlight' ? focus :
    shares.find(share => share.id === selected)?.id ?? ownShare?.id ?? (incoming.length === 1 ? incoming[0].id : undefined))
  const count = people.length + shares.length
  const columns = Math.ceil(Math.sqrt(count))
  const rows = Math.ceil(count / columns)

  useEffect(() => {
    const changed = () => {
      if (!document.fullscreenElement) setFullId('')
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && document.fullscreenElement && !document.querySelector(':popover-open, dialog:modal')) {
        void document.exitFullscreen().catch(changed)
      }
    }
    document.addEventListener('fullscreenchange', changed)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('fullscreenchange', changed)
      document.removeEventListener('keydown', escape)
    }
  }, [setFullId])

  async function toggleFullscreen(id: string, tile: HTMLElement) {
    try {
      if (document.fullscreenElement === tile) {
        await document.exitFullscreen()
        return
      }
      if (!document.fullscreenEnabled || !tile.requestFullscreen) return onHelp('fullscreen')
      setHideSpeaker(false)
      await tile.requestFullscreen()
      if (document.fullscreenElement === tile) {
        setFullId(id)
        tile.focus({preventScroll: true})
      }
    } catch {
      onHelp('fullscreen')
    }
  }

  return <div className="stage web-stage" data-layout={mode}
    style={{'--columns': columns, '--rows': rows, '--tiles': count} as CSSProperties}>
    {shares.map(share => {
      const fullscreen = full?.id === share.id
      const selectedShare = share.id === shortcut
      const play = call.canTogglePlayback(share.owner, share.sourceId)
      const seek = call.canSeek(share.owner, share.sourceId)
      return <figure key={share.id} data-kind="share" data-focus={share.id === (full?.id ?? focus)}
        data-playback-target={selectedShare && (play || seek)}
        aria-keyshortcuts={seek ? (play ? 'Space ArrowLeft ArrowRight' : 'ArrowLeft ArrowRight') : play ? 'Space' : undefined}
        aria-label={share.name + ' · Film'} tabIndex={0}
        onFocus={event => {
          if (event.target === event.currentTarget || event.target.matches('[data-playback-button]')) setSelected(share.id)
        }}
        onPointerDown={event => {
          if (event.button === 0 && !(event.target as Element).closest('button, .audio-menu, .speaker-pip, .fullscreen-devices')) {
            event.currentTarget.focus({preventScroll: true})
          }
        }}
        onPointerMove={fullscreen ? showControls : undefined} onPointerEnter={fullscreen ? showControls : undefined}>
        {share.muted ? <span>Film paused</span> : <VideoFrame track={share.track}/>}
        <figcaption><MonitorUp size={16} aria-hidden="true"/><span>Film</span><small>· {share.name}</small></figcaption>
        {fullscreen && audioRetry && <div className="fullscreen-audio" role="status">{audioRetry}</div>}
        <FilmControls call={call} share={share} fullscreen={fullscreen} visible={controlsVisible} devices={deviceControls}
          shortcut={share.owner === call.identity ? undefined : selectedShare ? 'toggle' : !shortcut && share === incoming[0] ? 'select' : undefined}>
          <TileAudio {...mixer} owner={share.owner} name={share.name} shareId={share.sourceId}/>
          <IconButton icon={fullscreen ? Minimize : Maximize} label={fullscreen ? 'Exit fullscreen' : 'Fullscreen'}
            onClick={event => void toggleFullscreen(share.id, event.currentTarget.closest('figure')!)}/>
        </FilmControls>
        {fullscreen && speaker && !hideSpeaker && <SpeakerPip name={speaker.name} preferences={call.preferences} close={() => setHideSpeaker(true)}>
          <PersonTile person={speaker} speaking={active.includes(speaker.id)} mixer={mixer}/>
        </SpeakerPip>}
      </figure>
    })}
    {!full && people.map(person => <PersonTile key={person.id} person={person} mixer={mixer}
      speaking={active.includes(person.id)} focused={person.id === focus}/>)}
  </div>
}

export function FloatingPreview({call, onHelp, setMedia}: Controls) {
  const [preview, setPreview] = useState<Window>()
  const pending = useRef(false)
  const {last, active} = useSpeakers(call, !!preview)
  const share = call.source('share')
  useEffect(() => {
    if (!preview) return
    const closed = () => setPreview(undefined)
    preview.addEventListener('pagehide', closed)
    return () => {
      preview.removeEventListener('pagehide', closed)
      preview.close()
    }
  }, [preview, share])

  async function toggle() {
    if (preview) return preview.close()
    if (pending.current) return
    if (!canFloat()) return onHelp('pip')
    pending.current = true
    try {
      const pip = (window as Window & {documentPictureInPicture?: {
        requestWindow(options: {width: number; height: number}): Promise<Window>
      }}).documentPictureInPicture
      const next = await pip!.requestWindow({width: 320, height: 232})
      if (call.closed || call.source('share') !== share) return next.close()
      next.document.title = 'Roomtone'
      for (const style of document.querySelectorAll('style, link[rel="stylesheet"]')) {
        next.document.head.append(style.cloneNode(true))
      }
      setPreview(next)
    } catch {
      onHelp('pip')
    } finally {
      pending.current = false
    }
  }

  const participant = call.participants.get(last) ?? call.participants.values().next().value
  const id = participant?.identity ?? ''
  const sources = [...call.incoming.values()].filter(item => item.key.startsWith(id + '/'))
  const person = {
    id, name: participant ? participant.name || 'Guest' : 'Waiting for others',
    camera: sources.find(item => item.source.kind === 'camera' && !item.muted)?.track,
    muted: !sources.some(item => item.source.kind === 'mic' && !item.muted),
  }
  return <>
    <IconButton icon={PictureInPicture2} label="Picture in picture" aria-pressed={!!preview} onClick={() => void toggle()}/>
    {preview && createPortal(<div className="stage web-preview">
      <PersonTile person={person} speaking={active.includes(id)}/>
      <PreviewButtons call={call} setMedia={setMedia}/>
    </div>, preview.document.body)}
  </>
}
