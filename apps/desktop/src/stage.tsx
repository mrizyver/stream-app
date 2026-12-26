import {useEffect, useRef, useState} from 'react'
import {RoomEvent, type Participant, type RemoteVideoTrack} from 'livekit-client'
import {Maximize, Minimize, MicOff, MonitorUp} from 'lucide-react'
import {IconButton} from './controls'
import {SpeakerPip} from './speaker-pip'
import type {Call} from './session'
import type {Layout} from './preferences'
import './stage.css'

type Video = {track: MediaStreamTrack; video?: RemoteVideoTrack}
type Person = {id: string; name: string; camera?: Video; muted: boolean}
type Share = Video & {id: string; owner: string; name: string; label: string}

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

function PersonTile({person, speaking, focused}: {person: Person; speaking: boolean; focused?: boolean}) {
  return <figure data-kind="person" data-focus={focused} data-speaking={speaking} aria-label={person.name}>
    {person.camera ? <VideoFrame {...person.camera}/> :
      <b className="initial" aria-hidden="true">{Array.from(person.name)[0]?.toUpperCase()}</b>}
    <figcaption>
      <span>{person.name}</span>
      {person.muted && <MicOff size={15} aria-label="Microphone off"/>}
    </figcaption>
  </figure>
}

function useSpeakers(call: Call) {
  const [active, setActive] = useState<string[]>([])
  const [last, setLast] = useState('')
  useEffect(() => {
    const update = (speakers: Participant[]) => {
      const ids = speakers.map(speaker => speaker.identity)
      setActive(ids)
      const remote = ids.find(id => call.room.remoteParticipants.has(id))
      if (remote) setLast(remote)
    }
    update(call.room.activeSpeakers)
    call.room.on(RoomEvent.ActiveSpeakersChanged, update)
    return () => { call.room.off(RoomEvent.ActiveSpeakersChanged, update) }
  }, [call])
  return {active, last}
}

export function Stage({call, layout}: {call: Call; layout: Layout}) {
  const [fullId, setFullId] = useState('')
  const {active, last} = useSpeakers(call)
  const local = call.room.localParticipant.identity
  const people: Person[] = []
  const shares: Share[] = []
  for (const participant of [...call.room.remoteParticipants.values(), call.room.localParticipant]) {
    const id = participant.identity
    const mine = id === local
    const name = mine ? 'You' : participant.name || 'Guest'
    const sources = mine ? [...call.outgoing.values()] :
      [...call.incoming.values()].filter(item => item.key.startsWith(id + '/'))
    const camera = sources.find(item => item.source.kind === 'camera' && !item.muted)
    const muted = (mine && call.microphonesMuted) || !sources.some(item => item.source.kind === 'mic' && !item.muted)
    people.push({id, name, camera, muted})
    for (const item of sources) {
      if (item.source.kind === 'share') {
        shares.push({...item, id: id + '/' + item.source.id, owner: id, name, label: item.source.label})
      }
    }
  }
  const full = shares.find(share => share.id === fullId)
  const remote = people.filter(person => person.id !== local)
  const speaker = remote.find(person => person.id === last) ??
    remote.find(person => person.id === full?.owner) ?? remote[0]
  const focus = shares[0]?.id ?? speaker?.id ?? local
  const mode = full ? 'fullscreen' : layout === 'Auto' ? (shares.length ? 'sidebar' : 'grid') : layout.toLowerCase()
  const count = people.length + shares.length
  const columns = Math.ceil(Math.sqrt(count))
  const rows = Math.ceil(count / columns)

  useEffect(() => {
    const changed = () => {
      if (!document.fullscreenElement) setFullId('')
    }
    document.addEventListener('fullscreenchange', changed)
    return () => document.removeEventListener('fullscreenchange', changed)
  }, [])
  async function toggleFullscreen(id: string, tile: HTMLElement) {
    try {
      if (document.fullscreenElement === tile) {
        await document.exitFullscreen()
      } else {
        setFullId(id)
        // Removing the shared tile also releases its fullscreen session.
        await tile.requestFullscreen()
      }
    } catch (error) {
      setFullId('')
      call.fail(error)
    }
  }

  return <div className="stage" data-layout={mode}
    style={{'--columns': columns, '--rows': rows, '--tiles': count} as React.CSSProperties}>
    {shares.map(share => <figure key={share.id} data-kind="share"
      data-focus={share.id === (full?.id ?? focus)} aria-label={share.name + ' · ' + share.label}>
      <VideoFrame {...share}/>
      <figcaption><MonitorUp size={16} aria-hidden="true"/><span>{share.label}</span><small>· {share.name}</small></figcaption>
      <IconButton icon={full ? Minimize : Maximize} label={full ? 'Exit fullscreen' : 'Fullscreen'}
        onClick={event => toggleFullscreen(share.id, event.currentTarget.parentElement!)}/>
      {full?.id === share.id && speaker && <SpeakerPip name={speaker.name}>
        <PersonTile person={speaker} speaking={active.includes(speaker.id)}/>
      </SpeakerPip>}
    </figure>)}
    {!full && people.map(person => <PersonTile key={person.id} person={person}
      focused={person.id === focus} speaking={active.includes(person.id)}/>)}
  </div>
}
