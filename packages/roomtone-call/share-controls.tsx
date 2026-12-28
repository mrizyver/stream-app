import {useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode} from 'react'
import {CircleAlert, CirclePlay, Pause, Play, RotateCcw, RotateCw} from 'lucide-react'
import type {PlaybackAction, SeekDirection, SharePlayback} from './contracts'
import {IconButton} from './controls'
import {playbackKey} from './playback-control'

export function PlaybackPulse({direction}: {direction?: SeekDirection}) {
  const {icon: Icon, label} = feedback[direction ?? 'toggle']
  return <div data-playback-notice className="playback-pulse" role="status" aria-label={label}>
    <Icon fill={direction ? 'none' : 'currentColor'} aria-hidden="true"/>
  </div>
}

const feedback = {
  play: {icon: Play, label: 'Playing'},
  pause: {icon: Pause, label: 'Paused'},
  toggle: {icon: Play, label: 'Play or pause sent'},
  backward: {icon: RotateCcw, label: 'Backward key sent'},
  forward: {icon: RotateCw, label: 'Forward key sent'},
  error: {icon: CircleAlert, label: 'Playback unavailable'},
}

export type PlaybackShortcut = 'toggle' | 'select' | undefined

export function ShareControls({fullscreen, visible, playback, devices, children}: {
  fullscreen: boolean; visible: boolean; playback?: ReactNode; devices: ReactNode; children: ReactNode
}) {
  if (!fullscreen) return <>{playback}{children}</>
  return <div className="controls fullscreen-devices" role="group" aria-label="Fullscreen controls" data-active={visible}>
    {playback}
    {devices}
    {children}
  </div>
}

function reservedArrow(event: KeyboardEvent) {
  if (document.querySelector('dialog:modal, :popover-open')) return true
  const target = event.target
  return target instanceof Element && (target.closest(
    'input, textarea, select, [contenteditable], [role="textbox"], [role="slider"], [role="menu"], [role="dialog"], .speaker-pip'
  ) !== null)
}

type PlaybackClient = {
  identity: string
  supportsSeeking: boolean
  canControlPlayback(owner: string, share: string): boolean
  canSeek(owner: string, share: string): boolean
  canTogglePlayback(owner: string, share: string): boolean
  togglePlayback(owner: string, share: string, action: PlaybackAction): Promise<keyof typeof feedback | 'unavailable'>
}

export function usePlaybackControl(call: PlaybackClient, owner: string, shareId: string, shortcut: PlaybackShortcut,
                                   {web = false, name, playback}: {web?: boolean; name: string; playback?: SharePlayback}) {
  const allowed = call.canControlPlayback(owner, shareId)
  const seek = call.canSeek(owner, shareId)
  const play = call.canTogglePlayback(owner, shareId)
  const local = owner === call.identity
  const explanationId = useId()
  const unavailable = playback === 'web'
    ? name + ' is sharing from the web, where playback controls are unavailable. Ask them to share from the desktop app so you can pause, resume and seek.'
    : playback === 'permission'
      ? name + ' needs to allow playback control in system settings on their computer.'
      : playback === 'unavailable'
        ? 'Ask ' + name + ' to start a supported player and retry playback access.'
        : 'Ask ' + name + ' to allow playback control.'
  const explanation = !allowed ? unavailable : !play
    ? 'Play/Pause is unavailable. Ask ' + name + ' to start playback in a supported player.'
    : 'Seeking is unavailable. Ask ' + name + ' to share a Chrome window from the desktop app.'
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

  const run = useCallback(async (action: PlaybackAction, selectFirst = false) => {
    if (pending.current) return
    const request = Symbol()
    pending.current = request
    let response: keyof typeof feedback
    try {
      const sent = !selectFirst && (action === 'play-pause' ? play : seek)
        ? await call.togglePlayback(owner, shareId, action) : 'unavailable'
      response = sent === 'unavailable' ? 'error' : sent
    } catch {
      response = 'error'
    }
    if (pending.current !== request) return
    pending.current = undefined
    const label = selectFirst ? 'Select a stream first.' :
      !allowed ? unavailable :
      action === 'play-pause' && !play ? 'Play/Pause unavailable.' :
      response === 'error' && action !== 'play-pause' ?
        (seek ? 'Focus the shared video in Chrome.' : 'Seeking unavailable for this share.') : feedback[response].label
    setNotice({result: response, id: ++count.current, label: web && !allowed && !selectFirst ? 'Playback unavailable.' : label})
    clearTimeout(timer.current)
    timer.current = setTimeout(() => setNotice(undefined), response === 'error' ? 2500 : 350)
  }, [allowed, call, owner, shareId, seek, play, unavailable, web])

  useLayoutEffect(() => {
    if (!shortcut) return
    const onKey = (event: KeyboardEvent) => {
      const symbol = web && !event.isComposing && !event.altKey && !event.ctrlKey && !event.metaKey
      const action = symbol && event.key === '<' ? 'backward' : symbol && event.key === '>' ? 'forward' : playbackKey(event)
      if (!action || (action !== 'play-pause' && (!call.supportsSeeking || reservedArrow(event)))) return
      if (web && (reservedArrow(event) || (action === 'play-pause' && event.target instanceof Element &&
        event.target.closest('button, a, [role="button"]')))) return
      if (document.querySelector('.permission-dialog:modal')) return
      if (document.querySelector('.leave-confirmation:modal') || (local && document.querySelector('dialog:modal'))) return
      // Capture both phases so a single keystroke cannot trigger two actions.
      event.preventDefault()
      event.stopPropagation()
      if (event.type === 'keydown' && !event.repeat) void run(action, shortcut === 'select')
    }
    document.addEventListener('keydown', onKey, true)
    document.addEventListener('keyup', onKey, true)
    return () => {
      document.removeEventListener('keydown', onKey, true)
      document.removeEventListener('keyup', onKey, true)
    }
  }, [shortcut, run, local, call, web])

  const actions = [
    {action: 'backward', icon: feedback.backward.icon, label: 'Seek backward', tip: 'Back', enabled: seek, key: 'ArrowLeft'},
    {action: 'play-pause', icon: CirclePlay, label: 'Play or pause', tip: 'Play / pause', enabled: play, key: 'Space'},
    {action: 'forward', icon: feedback.forward.icon, label: 'Seek forward', tip: 'Forward', enabled: seek, key: 'ArrowRight'},
  ] as const
  const button = <>
    {(!local || seek) && actions.map(({action, icon, label, tip, enabled, key}) =>
      <IconButton key={action} icon={icon} label={label} tip={tip} aria-disabled={!enabled}
        aria-describedby={!enabled ? explanationId : undefined} aria-keyshortcuts={enabled ? key : undefined}
        className={action === 'play-pause' ? 'seek-toggle' : 'seek-' + action} data-playback-button
        onClick={enabled ? () => run(action) : undefined}/>)}
    {!local && (!play || !seek) && <span id={explanationId} role="tooltip" className="playback-explanation">
      {explanation}
    </span>}
  </>
  const Icon = result && feedback[result].icon
  const overlay = <>
    {allowed && !local && <small className="playback-hint" data-playback-control>
      {play && <><CirclePlay size={16} aria-hidden="true"/>Space to play or pause</>}
      {seek && (play ? ' · ← → to seek' : '← → to seek')}
    </small>}
    <div role="status" className="playback-feedback">
      {result && Icon && <span key={notice.id} data-playback-feedback={result}>
        <Icon size={result === 'toggle' ? 23 : 34} fill={result === 'toggle' || result === 'play' || result === 'pause'
          ? 'currentColor' : 'none'} aria-hidden="true"/>
        {result === 'toggle' && <Pause size={23} fill="currentColor" aria-hidden="true"/>}
        <span className="playback-label">{notice.label}</span>
      </span>}
    </div>
  </>
  return {allowed, seek, play, button, overlay}
}
