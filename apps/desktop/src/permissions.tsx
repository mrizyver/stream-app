import {useCallback, useEffect, useRef, useState, type ReactNode} from 'react'
import {Check, ChevronsRight, CircleHelp, Mic, Minus, MonitorUp, Settings, ShieldCheck, Video, Volume2, X} from 'lucide-react'
import {IconButton} from './controls'
import {describeError} from './errors'
import type {PermissionStates} from './contracts'
import {Permissions, usePermissions, type Permission} from './permissions-context'
import './permissions.css'

const order: Permission[] = ['microphone', 'camera', 'screen', 'audio', 'accessibility']
const storageKey = 'roomtone.permissions.v1'
const desktop = window.desktop
// The floating speaker window uses a separate preload without desktop IPC.
const mac = desktop?.platform === 'darwin'
const supported = mac || desktop?.platform === 'win32'
const inputs = {
  microphone: {label: 'Microphone', icon: Mic, detail: 'Let others hear you when your microphone is on.'},
  camera: {label: 'Camera', icon: Video, detail: 'Let others see you when your camera is on.'},
}

function explanation(kind: Permission) {
  if (kind === 'microphone' || kind === 'camera') {
    const input = inputs[kind]
    return {...input, request: true, settings: true, instructions: mac
      ? 'Allow access when macOS asks. If you blocked access, turn on Roomtone in System Settings.'
      : 'In Windows privacy settings, allow desktop apps to use your ' + input.label.toLowerCase() + '.'}
  }
  if (kind === 'screen') return {
    label: 'Screen sharing', icon: MonitorUp, request: mac, settings: true,
    detail: 'Roomtone needs to see your screens and windows so you can choose what to share.',
    instructions: mac
      ? 'Allow screen recording in System Settings. If prompted, quit and reopen Roomtone.'
      : 'Choose a screen or window when you share. Windows usually allows desktop apps to capture your display.',
  }
  if (kind === 'audio') return {
    label: 'Shared audio', icon: Volume2, request: false, settings: true,
    detail: desktop.tabAudio
      ? 'Share sound from one browser tab. Your microphone stays separate.'
      : 'Share system sounds, including notifications, with the call. Roomtone excludes call audio.',
    instructions: mac
      ? 'Allow Roomtone in Screen & System Audio Recording. Sound capture starts when you share with sound on.'
      : desktop.tabAudio
        ? 'When sharing, choose the playing tab in Chrome or Edge and turn on tab audio.'
        : 'Turn on Share sound when you share. Check the output device in Windows sound settings if the stream is silent.',
  }
  return {
    label: 'Playback control', icon: ShieldCheck, request: mac, settings: mac,
    detail: 'The share picker allows viewer control by default. You can turn it off before sharing or revoke access for each viewer.',
    instructions: mac
      ? 'Accessibility lets Roomtone send play, pause and seek commands. macOS may control another player. Keep the shared Chrome video focused for seeking.'
      : 'Windows uses the active media session for play and pause. Seeking needs a focused Chrome video. No extra permission is needed.',
  }
}

async function request(kind: Permission) {
  if (kind === 'screen') return desktop.requestScreenAccess()
  if (kind === 'accessibility') {
    await desktop.requestPlaybackAccess()
    return
  }
  if (kind !== 'camera' && kind !== 'microphone') return
  await desktop.requestAccess(kind)
  if (mac || desktop.testMode) return
  // Windows requests access through Chromium. Stop the probe before moving on.
  const stream = await navigator.mediaDevices.getUserMedia({video: kind === 'camera', audio: kind === 'microphone'})
  stream.getTracks().forEach(track => track.stop())
}

const indicators = {
  granted: {label: 'Granted', icon: Check},
  denied: {label: 'Blocked', icon: X},
  restricted: {label: 'Restricted', icon: X},
  'not-determined': {label: 'Not granted', icon: Minus},
  unknown: {label: 'Check settings', icon: CircleHelp},
  'per-share': {label: 'Per share', icon: CircleHelp},
  'not-required': {label: 'No permission needed', icon: Minus},
}

type Question = {kind: Permission; resolve?: (accepted: boolean) => void}
export function PermissionButtons() {
  const {show, states} = usePermissions()
  if (!supported) return null
  return <section className="permission-buttons" aria-label="Permissions">
    <h3>Permissions</h3>
    <div className="row">
      {order.map(kind => {
        const {icon: Icon, label} = explanation(kind)
        const status = states?.[kind] ?? 'unknown'
        const {icon: Indicator, label: state} = indicators[status]
        return <button key={kind} type="button" aria-label={label + ' permission'} aria-haspopup="dialog"
          data-tip={label + ' · ' + state} aria-description={state} onClick={() => show(kind)}>
          <Icon size={20} strokeWidth={1.8} aria-hidden="true"/>
          <span className="permission-indicator" data-status={status}>
            <Indicator size={11} strokeWidth={3} aria-hidden="true"/>
          </span>
        </button>
      })}
    </div>
  </section>
}

export function LobbySettings() {
  const panel = useRef<HTMLDivElement>(null)
  const {refresh} = usePermissions()
  if (!supported) return null
  return <>
    <IconButton icon={Settings} label="Preview settings" tip="Settings" popoverTarget="preview-settings" onClick={refresh}/>
    <div ref={panel} id="preview-settings" popover="auto" onClick={() => panel.current?.hidePopover()}>
      <PermissionButtons/>
    </div>
  </>
}

function PermissionDialog({kind, step, onDemand, close}: {
  kind: Permission; step?: number; onDemand: boolean; close: (accepted: boolean, all?: boolean) => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const info = explanation(kind)
  const Icon = info.icon
  const {states, refresh} = usePermissions()
  const status = states?.[kind] ?? 'unknown'
  const blocked = status === 'denied' || status === 'restricted'
  const settings = info.settings && (blocked || (kind === 'audio' && mac && !onDemand && status !== 'granted'))
  const grant = info.request && status !== 'granted' && !settings
  const action = settings ? 'Open settings' : grant ? 'Grant' : step || onDemand ? 'Continue' : 'Done'
  useEffect(() => {
    const element = dialog.current!
    element.showModal()
    element.querySelector('h2')?.focus()
    return () => element.close()
  }, [])

  async function act(openSettings: boolean) {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      if (openSettings) await desktop.openSettings(kind)
      else {
        // On demand, the initiating action requests access itself.
        if (grant && !onDemand) await request(kind)
        close(true)
      }
    } catch (error) {
      const problem = describeError(error, kind)
      setError(error instanceof DOMException && error.name === 'NotAllowedError' ? info.instructions : problem.message)
    } finally {
      refresh()
      setBusy(false)
    }
  }

  return <dialog className="permission-dialog" ref={dialog} aria-labelledby="permission-title"
    aria-describedby="permission-explanation" onCancel={event => {
      event.preventDefault()
      if (!busy) close(false)
    }}>
    <div className="row">
      <Icon aria-hidden="true" size={24}/>
      <h2 tabIndex={-1} id="permission-title">{info.label}</h2>
      {step && <small>{step} of {order.length}</small>}
      <IconButton icon={X} label={step ? 'Skip' : 'Close'} disabled={busy} onClick={() => close(false)}/>
    </div>
    <div id="permission-explanation">
      <p>{info.detail}</p>
      <p>{info.instructions}</p>
    </div>
    {error && <p role="alert">{error}</p>}
    <div className="permission-actions">
      {step && <IconButton icon={ChevronsRight} label="Skip all" disabled={busy} onClick={() => close(false, true)}/>}
      {grant && info.settings && <IconButton icon={Settings} label="Open settings" tip="Settings"
        disabled={busy} onClick={() => act(true)}/>}
      <button type="button" className="primary" disabled={busy} onClick={() => act(settings)}>{action}</button>
    </div>
  </dialog>
}

function walkthrough() {
  const acknowledged = new Set<Permission>()
  if (!supported) return {enabled: false, first: false, acknowledged}
  try {
    if (desktop.testMode && localStorage.getItem('roomtone:show-first-permissions') !== '1') {
      return {enabled: false, first: false, acknowledged}
    }
    const seen = localStorage.getItem(storageKey)
    const choices = seen?.split(',')
    for (const kind of order) {
      if (choices?.includes(kind)) acknowledged.add(kind)
    }
    return {enabled: true, first: seen === null, acknowledged}
  } catch {
    return {enabled: !desktop.testMode, first: !desktop.testMode, acknowledged}
  }
}

export function PermissionProvider({children, onGranted}: {children: ReactNode; onGranted: (kind: Permission) => void}) {
  const [{enabled, first, acknowledged}] = useState(walkthrough)
  const [states, setStates] = useState<PermissionStates>()
  const revision = useRef(0)
  const refresh = useCallback(() => {
    if (!supported) return
    const id = ++revision.current
    void desktop.permissionStatus().then(result => {
      if (id === revision.current) setStates(result)
    }).catch(() => {
      if (id === revision.current) setStates(undefined)
    })
  }, [])
  useEffect(() => {
    refresh()
    window.addEventListener('focus', refresh)
    return () => {
      ++revision.current
      window.removeEventListener('focus', refresh)
    }
  }, [refresh])
  const [step, setStep] = useState(first ? 1 : 0)
  const [queue, setQueue] = useState<Question[]>([])
  const current = queue[0]
  const kind = step ? order[step - 1] : current?.kind
  const show = (kind: Permission) => {
    refresh()
    setQueue(pending => [...pending, {kind}])
  }
  const ask = useCallback((kind: Permission) => {
    if (!enabled || states?.[kind] === 'granted' || states?.[kind] === 'not-required') return Promise.resolve(true)
    if (acknowledged.has(kind) && states?.[kind] !== 'denied' && states?.[kind] !== 'restricted') return Promise.resolve(true)
    return new Promise<boolean>(resolve => setQueue(pending => [...pending, {kind, resolve}]))
  }, [enabled, acknowledged, states])

  function close(accepted: boolean, all?: boolean) {
    if (accepted) acknowledged.add(kind)
    if (step && !all && step < order.length) return setStep(step + 1)
    try {
      // Only remember explanations. The OS remains the source of truth for access.
      localStorage.setItem(storageKey, [...acknowledged].join(','))
    } catch {
      // The walkthrough can still be dismissed when storage is disabled.
    }
    if (!step) {
      setQueue(pending => pending.slice(1))
      if (current.resolve) current.resolve(accepted)
      else if (accepted) onGranted(kind)
      return
    }
    setStep(0)
  }

  return <Permissions.Provider value={{show, ask, states, refresh}}>
    {children}
    {kind && <PermissionDialog key={kind} kind={kind} step={step || undefined} onDemand={!!current?.resolve} close={close}/>}
  </Permissions.Provider>
}
