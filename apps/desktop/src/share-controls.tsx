import {useId} from 'react'
import {ShieldCheck, ShieldOff} from 'lucide-react'
import {IconButton} from './controls'
import type {Call} from './session'
export {PlaybackPulse, usePlaybackControl, type PlaybackShortcut} from '../../../packages/roomtone-call/share-controls'

export function PlaybackGrants({call, shareId}: {call: Call; shareId: string}) {
  const warning = useId()
  const people = [...call.participants.values()]
  if (!call.supportsPlayback) return null
  return <section className="playback-grants">
    <h3>Playback control</h3>
    <small id={warning}>{window.desktop.platform === 'darwin' ? 'macOS' : 'Your system'} may control another active player.
      {call.canSeek(call.identity, shareId) && ' Focus the shared video in Chrome to let viewers seek.'}</small>
    {!call.canGrantPlayback && <div className="row">
      <strong>Allow viewers to play or pause{call.canSeek(call.identity, shareId) && ' and seek'}</strong>
      <IconButton icon={ShieldOff} label="Enable playback control" tip="Enable" aria-describedby={warning}
        onClick={() => call.enablePlayback(shareId)}/>
    </div>}
    {call.canGrantPlayback && !people.length && <span>Waiting for viewers</span>}
    {call.canGrantPlayback && people.map((person, index) => {
      const name = person.name || 'Guest'
      const displayName = people.some(other => other !== person && other.name === person.name)
        ? name + ' (' + (index + 1) + ')' : name
      const allowed = call.hasPlaybackGrant(shareId, person.identity)
      return <div key={person.identity} className="row">
        <strong>{displayName}</strong>
        <IconButton icon={allowed ? ShieldCheck : ShieldOff} aria-pressed={allowed}
          label={(allowed ? 'Revoke' : 'Allow') + ' playback control for ' + displayName}
          tip={allowed ? 'Revoke' : 'Allow'} aria-describedby={warning}
          onClick={() => call.setPlaybackGrant(shareId, person.identity, !allowed)}/>
      </div>
    })}
  </section>
}

export function PlaybackAccess({call, shareId}: {call: Call; shareId: string}) {
  const panel = useId()
  if (!call.supportsPlayback) return null
  const granted = [...call.participants.keys()].some(peer => call.hasPlaybackGrant(shareId, peer))
  return <>
    <IconButton icon={granted ? ShieldCheck : ShieldOff} label="Playback access" tip="Playback access"
      className="playback-button" popoverTarget={panel}/>
    <div id={panel} popover="auto" className="playback-access" role="group" aria-label="Playback access">
      <PlaybackGrants call={call} shareId={shareId}/>
    </div>
  </>
}
