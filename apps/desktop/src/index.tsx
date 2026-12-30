import {useCallback, useEffect, useRef, useState} from 'react'
import {createRoot} from 'react-dom/client'
import {Call} from './session'
import {parseInvite, supportsStreamAudio, type Device, type JoinReply, type RoomReply} from './contracts'
import {DevicePreview, type PreviewInputs} from './preview'
import {PreviewVersion} from '../../../packages/roomtone-call/preview-version'
import {useLobbyUpdate} from '../../../packages/roomtone-call/lobby-update'
import type {UpdateOffer} from '../../../packages/roomtone-call/versions'
import {DesktopUpdate} from './update'
import {defaultDevice, deviceName, deviceChoices, selectedInput} from './devices'
import {describeError, ErrorBar, type Problem} from './errors'
import {availableChoice, layouts, Preferences, type Layout} from './preferences'
import {cameraHeights, frameRates, shareHeights, type VideoSettings} from './quality'
import {DeviceButton, IconButton, soundIcon} from './controls'
import {AudioLines, Check, ChevronUp, Copy, DoorOpen, Grid2X2, LayoutPanelTop, MicOff, MonitorUp,
  PanelRight, PhoneOff, RefreshCw, Settings, Square, Video as VideoIcon, VolumeX, X} from 'lucide-react'
import {Stage, useSpeakers} from './stage'
import {FloatingPip, PipControl} from './floating-pip'
import {SharePicker} from './share-picker'
import {MicrophoneGain, Outputs} from './audio-controls'
import {Diagnostics} from './diagnostics'
import {LobbySettings, PermissionButtons, PermissionProvider} from './permissions'
import {usePermissions} from './permissions-context'
import './style.css'

const desktop = window.desktop
const checkVersion = () => desktop.request<UpdateOffer | undefined>('version', {})

const layoutIcons = {Auto: LayoutPanelTop, Grid: Grid2X2, Sidebar: PanelRight, Spotlight: Square}

function CallView({call, devices, outputs, defaultOutput, report, inviteButtons, hostButtons, choose}: {
  call: Call; devices: MediaDeviceInfo[]; outputs: Device[]; defaultOutput: string
  report: (error: unknown, permission?: Problem['permission']) => void
  choose: (kind: 'camera' | 'mic', id: string) => void
  inviteButtons: React.ReactNode; hostButtons: React.ReactNode
}) {
  const [settings, setSettings] = useState(false)
  const {ask, refresh} = usePermissions()
  useEffect(() => {
    call.requestPlayback = () => ask('accessibility')
    return () => { call.requestPlayback = undefined }
  }, [call, ask])
  const [fullId, setFullId] = useState('')
  const [picker, setPicker] = useState(false)
  const closePicker = useCallback(() => setPicker(false), [])
  const [busy, setBusy] = useState(false)
  const menu = useRef<HTMLDivElement>(null)
  const leave = useRef<HTMLDialogElement>(null)
  const {preferences} = call
  const [layout, setLayout] = useState(preferences.layout)
  const chooseLayout = (next: Layout) => {
    preferences.layout = next
    preferences.save()
    setLayout(next)
    menu.current?.hidePopover()
  }
  const run = async (action: () => Promise<void>, permission?: Problem['permission']) => {
    if (busy) return
    setBusy(true)
    try { await action() } catch (error) { report(error, permission) } finally { setBusy(false) }
  }
  const sources = [...call.outgoing.values()]
  const camera = sources.find(item => item.source.kind === 'camera')
  const mics = sources.filter(item => item.source.kind === 'mic')
  const share = sources.find(item => item.source.kind === 'share')
  const speakers = useSpeakers(call)
  const mic = selectedInput(devices, 'mic', preferences.history.mic)
  const cam = selectedInput(devices, 'camera', preferences.history.camera)
  const inputs = deviceChoices(devices, 'mic')
  const streamSound = share && sources.find(item => item.audio && item.source.pair === share.source.id)
  const cameras = deviceChoices(devices, 'camera')
  const media = {camera: !!camera, mic: !!mics.length && !call.microphonesMuted, busy}
  const setMedia = (kind: 'camera' | 'mic', enabled: boolean) => {
    if (busy || media[kind] === enabled) return
    if (kind === 'camera') {
      if (camera) call.remove(camera.source.id)
      else void run(async () => {
        if (await ask('camera')) await call.add('camera', cam)
      })
    } else {
      void run(async () => {
        if (!mics.length && !await ask('microphone')) return
        if (mics.length || call.microphonesMuted) await call.muteMicrophones()
        if (!mics.length) await call.add('mic', mic)
      })
    }
  }
  const changeDevice = (kind: 'camera' | 'mic', id: string) => {
    const current = kind === 'camera' ? camera : mics[0]
    const device = (kind === 'camera' ? cameras : inputs).find(item => item.id === id)
    if (!device) return
    if (!current) return choose(kind, id)
    void run(() => kind === 'camera' ? call.switchCamera(current.source.id, device) : call.switchMic(current.source.id, device))
  }
  const changeVideo = (changes: Partial<VideoSettings>) => run(async () => {
    await call.setVideoSettings({...call.videoSettings, ...changes})
  })

  const deviceControls = <>
    <div className="device-pair">
      <DeviceButton kind="camera" active={media.camera} disabled={busy} setMedia={setMedia}/>
      <IconButton className="device-arrow" icon={ChevronUp} label="Camera devices" tip="Cameras" popoverTarget="camera-devices"/>
      <div popover="auto" className="device-menu" id="camera-devices">
        <label>Camera
          <select value={camera?.input?.slice(7) ?? cam.id} disabled={busy} onChange={event => changeDevice('camera', event.target.value)}>
            {cameras.map(item => <option value={item.id} key={item.id}>{item.label}</option>)}
          </select>
        </label>
      </div>
    </div>
    <div className="device-pair">
      <DeviceButton kind="mic" active={media.mic} available={!!mics.length} disabled={busy} setMedia={setMedia}
        meter={mics[0]?.muted ? undefined : mics[0]?.audio?.meter}/>
      <IconButton className="device-arrow" icon={ChevronUp} label="Audio devices" tip="Audio devices" popoverTarget="audio-devices"/>
      <div popover="auto" className="device-menu" id="audio-devices">
        <label>Microphone
          <select value={mics[0]?.input?.slice(4) ?? mic.id} disabled={busy} onChange={event => changeDevice('mic', event.target.value)}>
            {inputs.map(item => <option value={item.id} key={item.id}>{item.label}</option>)}
          </select>
        </label>
        {mics.map(item => <MicrophoneGain key={item.source.id} call={call} id={item.source.id}/>)}
        <div className="output-choice">
          <label>Output<Outputs label="Output" defaultLabel={defaultOutput} devices={outputs} value={call.output}
            change={id => call.chooseOutput(id)}/></label>
          <IconButton icon={call.speakersMuted ? VolumeX : soundIcon(1)}
            tip={call.speakersMuted ? 'Sound on' : 'Sound off'}
            label={call.speakersMuted ? 'Turn sound on' : 'Turn sound off'}
            aria-pressed={!call.speakersMuted} onClick={() => call.toggleSpeakers()}/>
        </div>
        {desktop.testMode && mics.length > 0 && <IconButton icon={MicOff} label="Turn microphones off" tip="Mics off" disabled={busy}
          onClick={() => mics.forEach(item => call.remove(item.source.id))}/>}
      </div>
    </div>
  </>

  return <div className="workspace">
    <div className="call-content">
      <Stage call={call} layout={layout} speakers={speakers} outputs={outputs}
        fullId={fullId} setFullId={setFullId} deviceControls={deviceControls}/>
      <aside hidden={!settings} aria-label="Call settings" id="call-panel">
        <div className="heading">
          <h2>Call settings</h2>
          <IconButton icon={X} label="Close panel" tip="Close" onClick={() => setSettings(false)}/>
        </div>
        <fieldset className="video-settings" disabled={busy}>
          <legend>Video quality</legend>
          <label>Camera resolution
            <select value={call.videoSettings.camera} onChange={event => changeVideo({
              camera: Number(event.target.value) as VideoSettings['camera'],
            })}>
              {cameraHeights.map(height => <option key={height} value={height}>{height}p</option>)}
            </select>
          </label>
          <label>Screen share resolution
            <select value={call.videoSettings.share} onChange={event => changeVideo({
              share: Number(event.target.value) as VideoSettings['share'],
            })}>
              {shareHeights.map(height => <option key={height} value={height}>{height}p</option>)}
            </select>
          </label>
          <label>Frame rate
            <select value={call.videoSettings.fps} onChange={event => changeVideo({
              fps: Number(event.target.value) as VideoSettings['fps'],
            })}>
              {frameRates.map(fps => <option key={fps} value={fps}>{fps} FPS</option>)}
            </select>
          </label>
          <label className="adaptive-video">
            <input type="checkbox" checked={call.videoSettings.adaptive}
              onChange={event => changeVideo({adaptive: event.target.checked})}/>
            Adjust quality to connection
          </label>
          <small role="status">{call.videoStatus}</small>
        </fieldset>
        {hostButtons && <section className="row"><h3>Room</h3>{hostButtons}</section>}
        <Diagnostics report={report}/>
        <PermissionButtons/>
      </aside>
    </div>
    <div className="call-bar">
      <div className="room-info">
        <span>{call.state} · {call.participants.size + 1} people</span>
        {inviteButtons}
      </div>
      <div className="controls" role="group" aria-label="Call controls">
        {!fullId && deviceControls}
        <IconButton icon={share ? Square : MonitorUp} label={share ? 'Stop sharing' : 'Share screen'}
          aria-pressed={!!share} disabled={busy} onClick={() => {
            if (share) call.remove(share.source.id)
            else void run(async () => {
              if (await ask('screen')) setPicker(true)
            })
          }}/>
        {streamSound && <IconButton icon={soundIcon(streamSound.muted ? 0 : streamSound.audio!.gain.gain.value)}
          meter={streamSound.muted ? undefined : streamSound.audio?.meter}
          label={streamSound.muted ? 'Unmute stream sound' : 'Mute stream sound'}
          tip={streamSound.muted ? 'Unmute stream' : 'Mute stream'}
          aria-pressed={!streamSound.muted} disabled={busy || !streamSound.publication || !supportsStreamAudio(desktop)}
          onClick={() => run(async () => {
            if (!streamSound.muted || await ask('audio')) await call.mute(streamSound.source.id)
          })}/>}
        {share && <PipControl key={share.source.id} call={call} lastSpeaker={speakers.last} media={media} setMedia={setMedia}/>}
        <IconButton icon={DoorOpen} label="Leave" className="leave" aria-haspopup="dialog"
          onClick={() => leave.current?.showModal()}/>
        {desktop.testMode && ([false, true] as const).map(returnOnly => <IconButton key={String(returnOnly)} disabled={busy}
          icon={returnOnly ? AudioLines : VideoIcon} label={returnOnly ? 'Test return' : 'Test movie'}
          onClick={() => run(async () => (await import('./fixtures')).publishFixture(call, returnOnly))}/>)}
      </div>
      <div className="panel-actions">
        <IconButton icon={layoutIcons[layout]} label="Change layout" tip="Layout" popoverTarget="layouts"/>
        <div ref={menu} id="layouts" popover="auto" role="group" aria-label="Layout">
          {layouts.map(option => <IconButton key={option} icon={layoutIcons[option]} label={option}
            aria-pressed={option === layout} onClick={() => chooseLayout(option)}/>)}
        </div>
        <IconButton icon={Settings} label="Call settings" tip="Settings" aria-controls="call-panel"
          aria-expanded={settings} onClick={() => {
            if (!settings) refresh()
            setSettings(!settings)
          }}/>
      </div>
    </div>
    <dialog ref={leave} className="leave-confirmation" aria-labelledby="leave-title">
      <h2 id="leave-title">Leave call?</h2>
      <IconButton icon={X} label="Stay in call" tip="Stay" onClick={() => leave.current?.close()}/>
      <IconButton icon={DoorOpen} label="Confirm leave" tip="Leave" className="leave" onClick={() => call.close()}/>
    </dialog>
    {picker && <SharePicker call={call} onClose={closePicker} report={report}/>}
  </div>
}

function App() {
  const [preferences] = useState(() => new Preferences())
  const [previews] = useState<PreviewInputs>(() => new Map())
  const [name, setName] = useState(preferences.name)
  const [invite, setInvite] = useState('')
  const [host, setHost] = useState('')
  const [errors, setErrors] = useState<Problem[]>([])
  const [copied, setCopied] = useState(false)
  const report = useCallback((error: unknown, permission?: Problem['permission']) => {
    const problem = describeError(error, permission)
    desktop.logEvent('error', problem.message)
    setErrors(history => [...history, problem])
  }, [])
  const [busy, setBusy] = useState(false)
  const [call, setCall] = useState<Call>()
  const {offer, setOffer} = useLobbyUpdate(!!call, checkVersion)
  useEffect(() => desktop.onUpdateRequired(setOffer), [setOffer])
  useEffect(() => {
    if (call) desktop.logEvent('connection', call.state + ' · ' + (call.participants.size + 1) + ' people')
  }, [call, call?.state, call?.participants.size])
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([])
  const link = (desktop.inviteOrigin ? desktop.inviteOrigin + '/join#' : 'roomtone://join/') + invite
  const [, redraw] = useState(0)
  const outputs = devices.filter(d => d.kind === 'audiooutput' && d.deviceId && d.deviceId !== 'default')
    .map((d, i) => ({id: d.deviceId, label: deviceName(d) || 'Output ' + (i + 1)}))
  const defaultOutput = defaultDevice(devices, 'audiooutput').label
  const output = availableChoice(preferences.history.output, outputs.map(item => item.id), '')
  const choose = (kind: 'camera' | 'mic' | 'output', id: string) => {
    preferences.choose(kind, id)
    redraw(value => value + 1)
  }
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 1800)
    return () => clearTimeout(timer)
  }, [copied])
  useEffect(() => {
    if (call) return
    const unsubscribe = desktop.onInvite(setInvite)
    if (!invite) desktop.initialInvite().then(code => { if (code) setInvite(code) })
    return unsubscribe
  }, [call])
  useEffect(() => {
    if (call && desktop.testMode) {
      import('./fixtures').then(({probe, measureMovie}) => {
        Object.assign(window, {probe: (tapered?: boolean) => probe(call, tapered), testInvite: link,
          measureMovie: () => measureMovie(call), reconnect: () => call.reconnect(),
          testBandwidth: (...args: Parameters<Call['testBandwidth']>) => call.testBandwidth(...args),
          testBandwidthState: (...args: Parameters<Call['testBandwidthState']>) => call.testBandwidthState(...args),
        })
      })
    }
    let active = true
    const refresh = async () => {
      const list = await navigator.mediaDevices.enumerateDevices()
      if (!active) return
      setDevices([...list])
      call?.setOutputs(list.filter(d => d.kind === 'audiooutput').map(d => ({id: d.deviceId, label: d.label})))
    }
    const update = () => refresh().catch(report)
    update()
    navigator.mediaDevices.addEventListener('devicechange', update)
    return () => {
      active = false
      navigator.mediaDevices.removeEventListener('devicechange', update)
    }
  }, [call, link])
  async function join(create: boolean) {
    if (busy || offer?.required) return
    setBusy(true)
    const session = new Call(() => redraw(n => n + 1), report, preferences)
    let pendingHostKey = ''
    try {
      await Promise.all([...previews.values()].map(preview => preview.ready))
      const room = create ? await desktop.request<RoomReply>('rooms', {transport: 'p2p'}) : undefined
      pendingHostKey = room?.hostKey ?? ''
      const code = room?.invite ?? parseInvite(invite, desktop.inviteOrigin, desktop.testWebOrigin)
      const request = {transport: 'p2p', name, invite: code, retryKey: crypto.randomUUID()}
      const reply = await desktop.request<JoinReply>('join', request).catch(error => {
        if (!/fetch failed|timed out|timeout|network error/i.test(String(error))) throw error
        return desktop.request<JoinReply>('join', request)
      })
      await session.connect(reply)
      session.setOutputs(outputs)
      setHost(room?.hostKey ?? '')
      pendingHostKey = ''
      setInvite(code)
      setCall(session)
      session.onClose(() => {
        void desktop.callEnded().catch(report)
        setCall(undefined)
        setHost('')
      })
      for (const [kind, preview] of previews) {
        const track = preview.take()
        if (track) void session.add(kind, preview.device, track).catch(report)
      }
    } catch (error) {
      session.close()
      void desktop.callEnded().catch(report)
      if (pendingHostKey) void desktop.request('end', {hostKey: pendingHostKey}).catch(report)
      report(error)
    } finally { setBusy(false) }
  }
  return <PermissionProvider onGranted={kind => {
    if (kind === 'accessibility' && call?.pendingPlaybackRetry) void call.enablePlayback(call.pendingPlaybackRetry)
  }}>
    {!call && <header><div className="brand"><i/>Roomtone</div><LobbySettings/></header>}
    <ErrorBar errors={errors}/>
    {!call ? <form onSubmit={event => {event.preventDefault(); void join(false)}}>
      <div className="setup">
      <h1>Join a call</h1>
      {offer && <DesktopUpdate key={offer.version} offer={offer} busy={busy} setBusy={setBusy}
        dismiss={() => setOffer(undefined)}/>}
      <label>Your name<input value={name} onChange={e => {
        preferences.name = e.target.value
        preferences.save()
        setName(e.target.value)
      }} maxLength={64} required/></label>
      <label>Invitation<input placeholder="Paste a link or code" value={invite} onChange={e => setInvite(e.target.value)}/></label>
      <label>Output<Outputs label="Output" defaultLabel={defaultOutput} devices={outputs} value={output}
        change={id => choose('output', id)}/></label>
      <div className="join-actions">
        <button type="submit" className="primary" disabled={busy || offer?.required || !name.trim() || !invite.trim()}>Join room</button>
        <button type="button" disabled={busy || offer?.required || !name.trim()} onClick={() => join(true)}>Create a room</button>
      </div>
      </div>
      <DevicePreview devices={devices} output={output} preferences={preferences} choose={choose}
        inputs={previews} busy={busy} onError={report}/>
      <PreviewVersion version={desktop.version} debug={desktop.debug}/>
    </form> : <CallView call={call} choose={choose} devices={devices} outputs={outputs} defaultOutput={defaultOutput} report={report}
      inviteButtons={
        <IconButton icon={copied ? Check : Copy} label={copied ? 'Copied' : 'Copy invite'} tip="Copy invite"
          onClick={() => desktop.copyInvite(link).then(() => setCopied(true)).catch(report)}/>
      }
      hostButtons={host && <>
        <IconButton icon={RefreshCw} label="Replace invite" onClick={() => desktop.request<{invite: string}>('rotate', {hostKey: host})
          .then(result => setInvite(result.invite)).catch(error => call.fail(error))}/>
        <IconButton icon={PhoneOff} label="End room" className="danger"
          onClick={() => desktop.request('end', {hostKey: host}).then(() => call.close()).catch(error => call.fail(error))}/>
      </>}/>}
  </PermissionProvider>
}
const floating = new URLSearchParams(location.search).get('pip') === '1'
createRoot(document.getElementById('root')!).render(floating ? <FloatingPip/> : <App/>)
