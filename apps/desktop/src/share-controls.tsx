import {useCallback, useEffect, useId, useLayoutEffect, useRef, useState} from 'react'
import {CircleAlert, CirclePlay, LockKeyhole, Pause, Play, ShieldCheck, ShieldOff} from 'lucide-react'
import {IconButton} from './controls'
import type {Call} from './session'

export function PlaybackPulse() {
  return <div data-playback-notice className="playback-pulse" role="status" aria-label="Play or pause sent">
    <Play fill="currentColor" aria-hidden="true"/>
  </div>
}

export function PlaybackGrants({call, shareId}: {call: Call; shareId: string}) {
  const warning = useId()
  const people = [...call.participants.values()]
  if (!call.supportsPlayback) return null
  return <section className="playback-grants">
    <h3>Playback control</h3>
    <small id={warning}>{window.desktop.platform === 'darwin' ? 'macOS' : 'Your system'} may control another active player.</small>
    {!call.canGrantPlayback && <div className="row">
      <strong>Allow viewers to play or pause</strong>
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

const feedback = {
  play: {icon: Play, label: 'Playing'},
  pause: {icon: Pause, label: 'Paused'},
  toggle: {icon: Play, label: 'Play or pause sent'},
  error: {icon: CircleAlert, label: 'Playback unavailable'},
}

export type PlaybackShortcut = 'toggle' | 'select' | undefined

export function usePlaybackControl(call: Call, owner: string, shareId: string, shortcut: PlaybackShortcut) {
  const allowed = call.canControlPlayback(owner, shareId)
  const local = owner === call.identity
  const [notice, setNotice] = useState<{result: keyof typeof feedback; id: number; label: string}>()
  const result = notice?.result
  const count = useRef(0)
  const pending = useRef<symbol | undefined>(undefined)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => {
    setNotice(undefined)
    return () => {
      pending.current = undefined
      clearTimeout(timer.current)
    }
  }, [allowed])

  const toggle = useCallback(async (selectFirst = false) => {
    if (pending.current) return
    const request = Symbol()
    pending.current = request
    let response: keyof typeof feedback
    try {
      response = allowed && !selectFirst ? await call.togglePlayback(owner, shareId) : 'error'
    } catch {
      response = 'error'
    }
    if (pending.current !== request) return
    pending.current = undefined
    const presenter = call.participants.get(owner)?.name || 'the presenter'
    const label = selectFirst ? 'Select a stream first.' :
      allowed ? feedback[response].label : 'Ask ' + presenter + ' to allow playback control.'
    setNotice({result: response, id: ++count.current, label})
    clearTimeout(timer.current)
    timer.current = setTimeout(() => setNotice(undefined), response === 'error' ? 2500 : 350)
  }, [allowed, call, owner, shareId])

  useLayoutEffect(() => {
    if (!shortcut) return
    const onSpace = (event: KeyboardEvent) => {
      if (event.key !== ' ' || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
      if (document.querySelector('.leave-confirmation:modal') || (local && document.querySelector('dialog:modal'))) return
      // Capture both phases before a focused button, field or dialog can use Space.
      event.preventDefault()
      event.stopPropagation()
      if (event.type === 'keydown' && !event.repeat) void toggle(shortcut === 'select')
    }
    document.addEventListener('keydown', onSpace, true)
    document.addEventListener('keyup', onSpace, true)
    return () => {
      document.removeEventListener('keydown', onSpace, true)
      document.removeEventListener('keyup', onSpace, true)
    }
  }, [shortcut, toggle, local])

  const button = local ? <PlaybackAccess call={call} shareId={shareId}/> :
    <IconButton icon={allowed ? CirclePlay : LockKeyhole} label={allowed ? 'Play or pause' : 'Playback access required'}
      tip={allowed ? 'Play / pause' : 'Access help'} className="playback-button" data-playback-button onClick={() => toggle()}/>
  const Icon = result && feedback[result].icon
  const overlay = <>
    {allowed && !local && <small className="playback-hint" data-playback-control>
      <CirclePlay size={16} aria-hidden="true"/>Space to play or pause
    </small>}
    <div role="status" className="playback-feedback">
      {result && Icon && <span key={notice.id} data-playback-feedback={result}>
        <Icon size={result === 'toggle' ? 23 : 34} fill={result === 'error' ? 'none' : 'currentColor'} aria-hidden="true"/>
        {result === 'toggle' && <Pause size={23} fill="currentColor" aria-hidden="true"/>}
        <span className="playback-label">{notice.label}</span>
      </span>}
    </div>
  </>
  return {allowed, button, overlay}
}
