import {useCallback, useEffect, useRef, useState} from 'react'
import {createRoot} from 'react-dom/client'
import {Check, ChevronUp, Copy, DoorOpen, FileDown, Grid2X2, LayoutPanelTop, Mic, MicOff, MonitorUp,
  PanelRight, PhoneOff, RefreshCw, Settings, Square, Video, VideoOff, VolumeX, X} from 'lucide-react'
import {IconButton, soundIcon} from '../../../packages/roomtone-call/controls'
import {deviceChoices, deviceName, selectedInput} from '../../../packages/roomtone-call/devices'
import {availableChoice, layouts, Preferences, type Layout} from '../../../packages/roomtone-call/preferences'
import {cameraHeights, frameRates, shareHeights, type VideoSettings} from '../../../packages/roomtone-call/quality'
import type {Device} from '../../../packages/roomtone-call/contracts'
import {WebCall} from './call'
import {InvitationPage, needsInvitationChoice} from './invitation'
import {DevicePreview, type PreviewInputs} from './preview'
import {PreviewVersion} from '../../../packages/roomtone-call/preview-version'
import {UpdateNotice, useLobbyUpdate} from '../../../packages/roomtone-call/lobby-update'
import {Stage, FloatingPreview} from './stage'
import {canPresent, canRouteOutput} from './browser'
import {diagnostics} from './diagnostics'
import {checkVersion, createRoom, endRoom, invitation, inviteCode, joinRoom, rotateRoom, UpdateRequired} from './rooms'
import '../../../packages/roomtone-call/style.css'
import './web.css'

const layoutIcons = {Auto: LayoutPanelTop, Grid: Grid2X2, Sidebar: PanelRight, Spotlight: Square}
type Help = 'share' | 'output' | 'pip' | 'fullscreen' | 'leave' | 'end' | 'copy'
const helpText = {
  share: ['Share film', 'You can watch and talk here. To share a film with sound, open this room in desktop Chrome. A second join uses another seat. Leaving clears host controls.'],
  output: ['Audio output', 'Your browser is using the system output. You can still adjust each voice and the film separately. ' +
    (canRouteOutput() ? 'Connect another output and check site permissions. Your browser may show more devices after you allow microphone access.'
      : 'For individual output selection, try desktop Chrome.')],
  pip: ['Picture in picture', 'Use the speaker tile in fullscreen on this browser. For a floating window, try desktop Chrome.'],
  fullscreen: ['Fullscreen', 'This browser cannot open the film in fullscreen. Choose Spotlight from Change layout or try desktop Chrome.'],
  leave: ['Leave call?', 'You can rejoin with a valid invitation. If you leave as host, you lose the room controls.'],
  end: ['End room?', 'Everyone will disconnect and the invitation will expire.'],
  copy: ['Copy invitation', 'Select and copy the link below.'],
}

function Modal({title, close, children}: {title: string; close: () => void; children: React.ReactNode}) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const element = ref.current!
    const trigger = document.activeElement
    element.showModal()
    return () => {
      element.close()
      if (trigger instanceof HTMLElement) trigger.focus()
    }
  }, [])
  return <dialog ref={ref} aria-labelledby="modal-heading" onCancel={event => {
    event.preventDefault()
    close()
  }}>
    <div className="heading"><h2 id="modal-heading">{title}</h2>
      <IconButton icon={X} label="Close" onClick={close}/>
    </div>
    {children}
  </dialog>
}

function Outputs({devices, value, select, help}: {
  devices: Device[]; value: string; select: (id: string) => void; help: () => void
}) {
  return <div className="row">
    <select aria-label="Output" value={value} onChange={event => select(event.target.value)}>
      <option value="">System default</option>
      {devices.map(device => <option value={device.id} key={device.id}>{device.label}</option>)}
    </select>
    {(!canRouteOutput() || !devices.length) && <IconButton icon={VolumeX} label="Output help" onClick={help}/>}
  </div>
}

function SettingsPanel({call, host, onClose, rotate, end}: {
  call: WebCall; host: boolean; onClose: () => void; rotate: () => void; end: () => void
}) {
  const [notice, setNotice] = useState('')
  const change = (values: Partial<VideoSettings>) => void call.setVideoSettings({...call.videoSettings, ...values})
  const settings = call.videoSettings
  return <aside aria-label="Call settings" id="call-panel">
    <div className="heading"><h2>Call settings</h2>
      <IconButton icon={X} label="Close panel" tip="Close" onClick={onClose}/>
    </div>
    <fieldset className="video-settings">
      <legend>Video quality</legend>
      <label>Camera resolution
        <select value={settings.camera} onChange={event => change({camera: Number(event.target.value) as VideoSettings['camera']})}>
          {cameraHeights.map(height => <option key={height} value={height}>{height}p</option>)}
        </select>
      </label>
      <label>Screen share resolution
        <select value={settings.share} onChange={event => change({share: Number(event.target.value) as VideoSettings['share']})}>
          {shareHeights.map(height => <option key={height} value={height}>{height}p</option>)}
        </select>
      </label>
      <label>Frame rate
        <select value={settings.fps} onChange={event => change({fps: Number(event.target.value) as VideoSettings['fps']})}>
          {frameRates.map(fps => <option key={fps} value={fps}>{fps} FPS</option>)}
        </select>
      </label>
      <label className="adaptive-video">
        <input type="checkbox" checked={settings.adaptive} onChange={event => change({adaptive: event.target.checked})}/>
        Adjust quality to connection
      </label>
    </fieldset>
    {host && <section className="row"><h3>Room</h3>
      <IconButton icon={RefreshCw} label="Replace invite" onClick={rotate}/>
      <IconButton icon={PhoneOff} label="End room" className="danger" onClick={end}/>
    </section>}
    <section className="row"><h3>Diagnostics</h3>
      <small role="status">{notice}</small>
      <IconButton icon={Copy} label="Copy logs" onClick={() => void diagnostics.copy().then(
        () => setNotice('Logs copied'), error => call.fail(error))}/>
      <IconButton icon={FileDown} label="Download logs" onClick={() => {
        diagnostics.download()
        setNotice('Download started')
      }}/>
    </section>
  </aside>
}

function CallView({call, devices, outputs, host, copy, rotate, help, refresh}: {
  call: WebCall; devices: MediaDeviceInfo[]; outputs: Device[]; host: boolean; copy: () => void
  rotate: () => void; help: (kind: Help) => void; refresh: () => void
}) {
  const [fullId, setFullId] = useState('')
  const [settings, setSettings] = useState(false)
  const [layout, setLayout] = useState(call.preferences.layout)
  const menu = useRef<HTMLDivElement>(null)
  const mic = call.source('mic')
  const camera = call.source('camera')
  const share = call.source('share')
  const sound = call.source('system')
  const micOn = !!mic && !mic.muted
  const micLabel = micOn ? 'Mute microphone' : mic ? 'Unmute microphone' : 'Microphone on'

  function setMedia(kind: 'camera' | 'mic', active: boolean) {
    const current = call.source(kind)
    if (kind === 'mic' && current) {
      if (current.muted === active) call.mute(current)
    } else if (active && !current) {
      const device = selectedInput(devices, kind, call.preferences.history[kind])
      void call.input(kind, device).then(refresh)
    } else if (!active && current) call.remove(current.source.id)
  }

  function selector(kind: 'camera' | 'mic') {
    const options = deviceChoices(devices, kind)
    const current = call.source(kind)
    const selected = current?.device ?? selectedInput(devices, kind, call.preferences.history[kind]).id
    return <label>{kind === 'mic' ? 'Microphone' : 'Camera'}
      <select aria-label={kind === 'mic' ? 'Microphone' : 'Camera'} value={selected} disabled={call.started.has(kind)} onChange={event => {
        const device = options.find(item => item.id === event.target.value)
        if (!device) return
        if (current) void call.input(kind, device).then(refresh)
        else {
          call.preferences.choose(kind, device.id)
          call.changed()
        }
      }}>
        {options.map(item => <option value={item.id} key={item.id}>{item.label}</option>)}
      </select>
    </label>
  }

  const deviceControls = <>
    <div className="device-pair">
      <IconButton icon={camera ? Video : VideoOff} label={camera ? 'Camera off' : 'Camera on'}
        disabled={call.started.has('camera')} aria-pressed={!!camera} onClick={() => setMedia('camera', !camera)}/>
      <IconButton className="device-arrow" icon={ChevronUp} label="Camera devices" tip="Cameras" popoverTarget="camera-devices"/>
      <div popover="auto" className="device-menu" id="camera-devices">{selector('camera')}</div>
    </div>
    <div className="device-pair">
      <IconButton icon={micOn ? Mic : MicOff} label={micLabel} tip={micOn ? 'Mute' : mic ? 'Unmute' : 'Mic on'}
        disabled={call.started.has('mic')} aria-pressed={micOn} meter={micOn ? mic?.audio?.meter : undefined}
        onClick={() => setMedia('mic', !micOn)}/>
      <IconButton className="device-arrow" icon={ChevronUp} label="Audio devices" tip="Audio" popoverTarget="audio-devices"/>
      <div popover="auto" className="device-menu" id="audio-devices">
        {selector('mic')}
        {mic?.audio && <label>Microphone level
          <input type="range" min="0" max="100" value={Math.round(mic.audio.gain.gain.value * 100)}
            onChange={event => call.gain(Number(event.target.value) / 100)}/>
        </label>}
        <strong>Output</strong>
        <div className="row output-choice">
          <Outputs devices={outputs} value={call.output} select={id => call.chooseOutput(id)} help={() => help('output')}/>
          <IconButton icon={call.speakersMuted ? VolumeX : soundIcon(1)}
            label={call.speakersMuted ? 'Turn sound on' : 'Turn sound off'}
            aria-pressed={!call.speakersMuted} onClick={() => call.toggleSpeakers()}/>
        </div>
      </div>
    </div>
  </>

  const audioRetry = call.audioBlocked && <button className="primary action" onClick={() => call.startAudio()}>Start audio</button>
  return <div className="workspace">
    {!fullId && audioRetry}
    <div className="call-content">
      <Stage call={call} outputs={outputs} layout={layout} onHelp={help} fullId={fullId}
        setFullId={setFullId} deviceControls={deviceControls} audioRetry={audioRetry}/>
      {settings && <SettingsPanel call={call} host={host} onClose={() => setSettings(false)}
        rotate={rotate} end={() => help('end')}/>}
    </div>
    <div className="call-bar">
      <div className="room-info">
        <span>{call.mesh?.state} · {call.participants.size + 1} {call.participants.size ? 'people' : 'person'}</span>
        <IconButton icon={Copy} label="Copy invite" onClick={copy}/>
      </div>
      <div className="controls" role="group" aria-label="Call controls">
        {!fullId && deviceControls}
        <IconButton icon={share ? Square : MonitorUp} label={share ? 'Stop sharing' : 'Share film'}
          aria-pressed={!!share} disabled={call.started.has('share')} onClick={() => {
            if (share) call.remove(share.source.id)
            else if (!canPresent()) help('share')
            else void call.share()
          }}/>
        {sound && <IconButton icon={soundIcon(sound.muted ? 0 : 1)}
          label={sound.muted ? 'Unmute stream sound' : 'Mute stream sound'}
          tip={sound.muted ? 'Unmute stream' : 'Mute stream'} aria-pressed={!sound.muted} meter={sound.muted ? undefined : sound.audio?.meter}
          onClick={() => call.mute(sound)}/>}
        {share && <FloatingPreview call={call} onHelp={help} setMedia={setMedia}/>}
        <IconButton icon={DoorOpen} label="Leave" className="leave" aria-haspopup="dialog" onClick={() => help('leave')}/>
      </div>
      <div className="panel-actions">
        <IconButton icon={layoutIcons[layout]} label="Change layout" tip="Layout" popoverTarget="layouts"/>
        <div ref={menu} id="layouts" popover="auto" role="group" aria-label="Layout">
          {layouts.map(option => <IconButton key={option} icon={layoutIcons[option]} label={option}
            aria-pressed={option === layout} onClick={() => {
              call.preferences.layout = option
              call.preferences.save()
              setLayout(option)
              menu.current?.hidePopover()
            }}/>)}
        </div>
        <IconButton icon={Settings} label="Call settings" tip="Settings" aria-controls="call-panel"
          aria-expanded={settings} onClick={() => setSettings(!settings)}/>
      </div>
    </div>
    {call.pendingFilm && <Modal title="No tab audio" close={() => call.cancelFilm()}>
      <p>Choose the film tab and enable tab audio to share sound.</p>
      <div className="actions">
        <button className="primary" onClick={() => {
          call.cancelFilm()
          void call.share()
        }}>Try again</button>
        <button onClick={() => call.confirmFilm()}>Share without sound</button>
      </div>
    </Modal>}
  </div>
}

function App() {
  const [preferences] = useState(() => {
    try {
      return new Preferences()
    } catch {
      return new Preferences({
        length: 0, key: () => null, getItem: () => null, setItem() {}, removeItem() {}, clear() {},
      })
    }
  })
  const [previews] = useState<PreviewInputs>(() => new Map())
  const [name, setName] = useState(preferences.name)
  const [invite, setInvite] = useState(location.pathname === '/join' ? location.hash.slice(1) : '')
  const [host, setHost] = useState('')
  const [call, setCall] = useState<WebCall>()
  const {offer, setOffer} = useLobbyUpdate(!!call, checkVersion)
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [dialog, setDialog] = useState<Help>()
  const [copied, setCopied] = useState(false)
  const current = useRef<WebCall | undefined>(undefined)
  const [, redraw] = useState(0)
  const changed = useCallback(() => redraw(value => value + 1), [])
  const report = useCallback((reason: unknown) => setError(reason instanceof Error ? reason.message : typeof reason === 'string' ? reason : 'Try again.'), [])
  const outputs = devices.filter(item => canRouteOutput() && item.kind === 'audiooutput' && item.deviceId && item.deviceId !== 'default')
    .map((item, index) => ({id: item.deviceId, label: deviceName(item) || 'Output ' + (index + 1)}))
  const output = availableChoice(preferences.history.output, outputs.map(item => item.id), '')
  const refresh = useCallback(() => {
    void navigator.mediaDevices?.enumerateDevices().then(setDevices).catch(() => setDevices([]))
  }, [])

  useEffect(() => {
    refresh()
    const media = navigator.mediaDevices
    media?.addEventListener('devicechange', refresh)
    const leave = () => {
      for (const preview of previews.values()) preview.stop()
      current.current?.close()
    }
    const changeInvite = () => {
      if (!current.current && location.pathname === '/join') {
        setInvite(location.hash.slice(1))
        setError('')
      }
    }
    window.addEventListener('hashchange', changeInvite)
    window.addEventListener('pagehide', leave)
    return () => {
      media?.removeEventListener('devicechange', refresh)
      window.removeEventListener('hashchange', changeInvite)
      window.removeEventListener('pagehide', leave)
      leave()
    }
  }, [refresh, previews])

  useEffect(() => {
    call?.setOutputs(outputs)
  }, [call, devices])

  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 1800)
    return () => clearTimeout(timer)
  }, [copied])

  async function join(create: boolean) {
    if (busy || current.current || offer?.required) return
    setBusy(true)
    setError('')
    const session = new WebCall(preferences, changed, report, () => {
      current.current = undefined
      setCall(undefined)
      setHost('')
      setDialog(undefined)
    })
    current.current = session
    let pendingHostKey = ''
    try {
      await Promise.all([...previews.values()].map(preview => preview.ready))
      if (session.closed) return
      const room = create ? await createRoom() : undefined
      pendingHostKey = room?.hostKey ?? ''
      if (session.closed) return
      const code = room?.invite ?? inviteCode(invite)
      const reply = await joinRoom(name, code)
      await session.connect(reply)
      if (session.closed) return
      setInvite(code)
      setHost(pendingHostKey)
      pendingHostKey = ''
      setCall(session)
      for (const [kind, preview] of previews) {
        const track = preview.take()
        if (track) void session.input(kind, preview.device, track)
      }
      if (import.meta.env.VITE_ROOMTONE_TEST === '1') {
        void import('./test-hooks').then(module => module.attach(session))
      }
    } catch (reason) {
      if (!session.closed) {
        session.close()
        if (reason instanceof UpdateRequired) setOffer(reason.offer)
        else report(reason)
      }
    } finally {
      // Only a newly created room needs rollback. Never end a room a guest tried to join.
      if (pendingHostKey) void endRoom(pendingHostKey).catch(() => diagnostics.log('error'))
      setBusy(false)
    }
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(invitation(invite))
      setCopied(true)
    } catch {
      setDialog('copy')
    }
  }

  async function manage(action: 'rotate' | 'end') {
    if (!host || busy) return
    setBusy(true)
    try {
      if (action === 'rotate') {
        const room = await rotateRoom(host)
        setInvite(room.invite)
        setCopied(false)
      } else {
        await endRoom(host)
        call?.close()
      }
    } catch (reason) {
      report(reason)
    } finally {
      setBusy(false)
    }
  }

  return <>
    {!call && <header><div className="brand"><i/>Roomtone</div></header>}
    {error && <div className="errors error-header" role="alert"><span>{error}</span>
      <IconButton icon={X} label="Dismiss error" onClick={() => setError('')}/>
    </div>}
    {copied && <span className="copied" role="status"><Check size={16}/> Invitation copied</span>}
    {!call ? <form onSubmit={event => {event.preventDefault(); void join(false)}}>
      <div className="setup">
        <h1>Join a call</h1>
        {offer && <UpdateNotice offer={offer}>
          {offer.required && <small>Reload this page to get the latest version. Your invitation link stays open.</small>}
          <div className="row">
            <button type="button" className="primary" disabled={busy} onClick={() => location.reload()}>Reload Roomtone</button>
            {!offer.required && <button type="button" onClick={() => setOffer(undefined)}>Later</button>}
          </div>
        </UpdateNotice>}
        <label>Your name<input value={name} maxLength={64} autoComplete="nickname" disabled={busy}
          onChange={event => {
            preferences.name = event.target.value
            preferences.save()
            setName(event.target.value)
          }}/></label>
        <label>Invitation<input placeholder="Paste a link or code" value={invite} autoComplete="off" disabled={busy}
          onChange={event => setInvite(event.target.value)}/></label>
        <label>Output</label>
        <Outputs devices={outputs} value={output} select={id => {
          preferences.choose('output', id)
          changed()
        }} help={() => setDialog('output')}/>
        <div className="join-actions">
          <button type="submit" className="primary" disabled={busy || offer?.required || !name.trim() || !invite.trim()}>Join room</button>
          <button type="button" disabled={busy || offer?.required || !name.trim()} onClick={() => void join(true)}>Create a room</button>
        </div>
        {location.pathname === '/join' && /^[A-Za-z0-9_-]{32}$/.test(invite) &&
          <a className="desktop-invite" href={'roomtone://join/' + invite}>Open Roomtone on desktop</a>}
      </div>
      <DevicePreview devices={devices} output={output} preferences={preferences} inputs={previews} busy={busy}
        refresh={refresh} onError={report} choose={(kind, id) => {
          preferences.choose(kind, id)
          changed()
        }}/>
      <PreviewVersion/>
    </form> : <CallView call={call} devices={devices} outputs={outputs} host={!!host} copy={copy} refresh={refresh}
      rotate={() => void manage('rotate')} help={setDialog}/>}
    {dialog && <Modal title={helpText[dialog][0]} close={() => setDialog(undefined)}>
      <p>{helpText[dialog][1]}</p>
      {dialog === 'copy' && <input readOnly aria-label="Invitation link" value={invitation(invite)}
        onFocus={event => event.target.select()}/>}
      {dialog === 'share' && <button className="action" onClick={() => void copy()}>Copy invitation</button>}
      {dialog === 'leave' && <IconButton icon={DoorOpen} className="danger" label="Confirm leave" onClick={() => call?.close()}/>}
      {dialog === 'end' && <IconButton icon={PhoneOff} className="danger" label="Confirm end room"
        onClick={() => {setDialog(undefined); void manage('end')}}/>}
    </Modal>}
  </>
}

createRoot(document.getElementById('root')!).render(needsInvitationChoice() ? <InvitationPage/> : <App/>)
