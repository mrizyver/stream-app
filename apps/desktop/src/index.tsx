import {useCallback, useEffect, useRef, useState} from 'react'
import {createRoot} from 'react-dom/client'
import {Call} from './session'
import {defaultMix, parseInvite, type Device, type JoinReply, type RoomReply} from './contracts'
import {level} from './playback'
import {DevicePreview, type PreviewInputs} from './preview'
import {defaultDevice, deviceName, deviceChoices, selectedInput} from './devices'
import {describeError, ErrorBar, type Problem} from './errors'
import {availableChoice, layouts, Preferences, recentApp, type Layout} from './preferences'
import {cameraHeights, frameRates, shareHeights, type VideoSettings} from './quality'
import {IconButton, soundIcon} from './controls'
import {AppWindow, AudioLines, Check, Copy, DoorOpen, Grid2X2, Headphones, LayoutPanelTop, Mic, MicOff, MonitorUp,
  PanelRight, PhoneOff, Plus, RefreshCw, Settings, SlidersHorizontal, Square, Trash2, Video as VideoIcon, VideoOff, VolumeX, X} from 'lucide-react'
import {Stage, useSpeakers} from './stage'
import {FloatingPip, PipControl} from './floating-pip'
import {SharePicker} from './share-picker'
import {PlaybackGrants} from './share-controls'
import './style.css'

const desktop = window.desktop

function Outputs({devices, value, change, label, defaultLabel}: {
  devices: Device[]; value: string; change: (id: string) => void; label: string
  defaultLabel?: string
}) {
  return <select aria-label={label} value={value} onChange={event => change(event.target.value)}>
    <option value="">{defaultLabel ?? 'Call output'}</option>
    {value === 'default' && <option value="default">System default</option>}
    {value && value !== 'default' && !devices.some(d => d.id === value) && <option value={value}>Disconnected</option>}
    {devices.map(d => <option key={d.id} value={d.id}>{d.label}</option>)}
  </select>
}

function Meter({meter}: {meter: AnalyserNode}) {
  const ref = useRef<HTMLMeterElement>(null)
  useEffect(() => {
    const timer = setInterval(() => {
      if (ref.current) ref.current.value = Math.min(1, level(meter) * 4)
    }, 100)
    return () => clearInterval(timer)
  }, [meter])
  return <meter ref={ref} min="0" max="1" aria-label="Audio level"/>
}

function Mixer({call, outputs, defaultOutput}: {call: Call; outputs: Device[]; defaultOutput: string}) {
  return <>
    <label>Output<Outputs label="Output" defaultLabel={defaultOutput} devices={outputs} value={call.output}
      change={id => call.chooseOutput(id)}/></label>
    {[...call.participants.values()].map(person => {
      const sources = [...call.incoming.values()].filter(item =>
        item.key.startsWith(person.identity + '/') && item.playback)
      return <section key={person.identity}>
        <h3>{person.name}</h3>
        {sources.length === 0 && <small>Listening</small>}
        {sources.map(({key, source, muted, playback}) => {
          const mix = call.mixes.get(key) ?? defaultMix
          return <div className="channel" key={key} data-source={source.label}>
            <div className="row"><strong>{source.label}</strong><Meter meter={playback!.meter}/></div>
            {muted && <small>Muted by sender</small>}
            <div className="row">
              <IconButton icon={soundIcon(mix.muted || call.speakersMuted ? 0 : mix.volume)}
                label={mix.muted ? 'Unmute' : 'Mute'} aria-pressed={mix.muted}
                onClick={() => call.mix(key, {muted: !mix.muted})}/>
              <input aria-label={source.label + ' volume'} type="range" min="0" max="100"
                value={Math.round(mix.volume * 100)} onChange={e => call.mix(key, {volume: Number(e.target.value) / 100})}/>
              <span>{Math.round(mix.volume * 100)}%</span>
            </div>
            <Outputs label={source.label + ' output'} devices={outputs} value={mix.output}
              change={output => call.mix(key, {output})}/>
            {playback!.error && <>
              <IconButton icon={Headphones} label="Use system default" onClick={() => call.mix(key, {output: 'default'})}/>
            </>}
          </div>
        })}
      </section>
    })}
  </>
}

type Panel = 'Audio' | 'Sources' | 'Call settings'
const layoutIcons = {Auto: LayoutPanelTop, Grid: Grid2X2, Sidebar: PanelRight, Spotlight: Square}
const panels = {Audio: SlidersHorizontal, Sources: AudioLines, 'Call settings': Settings} as const

function CallView({call, devices, outputs, defaultOutput, report, inviteButtons, hostButtons, choose}: {
  call: Call; devices: MediaDeviceInfo[]; outputs: Device[]; defaultOutput: string
  report: (error: unknown, permission?: Problem['permission']) => void
  choose: (kind: 'camera' | 'mic', id: string) => void
  inviteButtons: React.ReactNode; hostButtons: React.ReactNode
}) {
  const [panel, setPanel] = useState<Panel>()
  const [picker, setPicker] = useState(false)
  const closePicker = useCallback(() => setPicker(false), [])
  const [apps, setApps] = useState<Device[]>([])
  const [appId, setAppId] = useState('')
  const [busy, setBusy] = useState(false)
  const menu = useRef<HTMLDivElement>(null)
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
  const selectedApp = apps.find(item => item.id === appId)
  const changeVideo = (changes: Partial<VideoSettings>) => run(async () => {
    await call.setVideoSettings({...call.videoSettings, ...changes})
  })

  return <div className="workspace">
    <div className="call-content">
      <Stage call={call} layout={layout} speakers={speakers}/>
      <aside hidden={!panel} aria-label={panel} id="call-panel">
        <div className="heading">
          <h2>{panel === 'Audio' ? 'Incoming audio' : panel}</h2>
          <IconButton icon={X} label="Close panel" tip="Close" onClick={() => setPanel(undefined)}/>
        </div>
        {panel === 'Audio' && <Mixer call={call} outputs={outputs} defaultOutput={defaultOutput}/>}
        {panel === 'Call settings' && <>
          <label>Camera
            <select value={cam.id} onChange={event => choose('camera', event.target.value)}
              disabled={!!camera || busy}>
              {deviceChoices(devices, 'camera').map(item => <option value={item.id} key={item.id}>{item.label}</option>)}
            </select>
          </label>
          <label>Microphone
            <select value={mic.id} onChange={event => choose('mic', event.target.value)}
              disabled={mics.length > 0 || busy}>
              {inputs.map(item => <option value={item.id} key={item.id}>{item.label}</option>)}
            </select>
          </label>
          <label>Output<Outputs label="Output" defaultLabel={defaultOutput} devices={outputs} value={call.output}
            change={id => call.chooseOutput(id)}/></label>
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
        </>}
        {panel === 'Sources' && <div className="sender">
          <div className="heading"><h3>Live sources</h3>
            {mics.length > 0 && <IconButton icon={MicOff} label="Turn microphones off" tip="Mics off" disabled={busy} onClick={() => mics.forEach(item => call.remove(item.source.id))}/>}
            {(sources.length > 0 || busy) && <IconButton icon={Square} label="Stop all" onClick={() => call.stopAll()}/>}
          </div>
          <div className="tools">
            <IconButton label="App audio" icon={AppWindow} disabled={busy} onClick={() => run(async () => {
              setApps([])
            const players = await desktop.listApps()
              if (!players.length) throw Error('Start playback in an app, then try again.')
              setApps(players)
              setAppId(recentApp(preferences.history.app, players))
            }, 'audio')}/>

            {mics.length > 0 && inputs.length > 1 && <select value="" aria-label="Add mic" disabled={busy}
              onChange={event => {
                const item = inputs.find(d => d.id === event.target.value)!
                void run(async () => {
                  await call.add('mic', item)
                  preferences.choose('mic', item.id)
                })
              }}>
              <option value="">Add microphone</option>
              {inputs.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
            </select>}
          </div>
          {apps.length > 0 && <div className="tools">
            <select aria-label="Application" value={appId} onChange={event => setAppId(event.target.value)}>
              <option value="">Choose an app</option>
              {apps.map(app => <option value={app.id} key={app.id}>{app.label}</option>)}
            </select>
            <IconButton icon={Plus} label="Share app audio" disabled={!selectedApp || busy} onClick={() => run(async () => {
              await call.add('app', selectedApp!)
              preferences.choose('app', selectedApp!.label)
              setApps([])
            }, 'audio')}/>
            <IconButton icon={X} label="Cancel" onClick={() => setApps([])}/>
          </div>}
          {sources.map(({source, publication, audio, muted, input}) => <div className="row source" key={source.id} data-sending={source.label}>
            <strong>{source.label}</strong>
            {source.kind === 'mic' && input && <select aria-label={source.label + ' input'} disabled={busy}
              value={input.slice(4)} onChange={event => {
                const selected = inputs.find(item => item.id === event.target.value)!
                void run(() => call.switchMic(source.id, selected))
              }}>
              {inputs.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
            </select>}
            {audio && <>
              <Meter meter={audio.meter}/>
              <input aria-label={source.label + ' gain'} type="range" min="0" max="100" value={Math.round(audio.gain.gain.value * 100)}
                onChange={event => call.setGain(source.id, Number(event.target.value) / 100)}/>
              <span>{Math.round(audio.gain.gain.value * 100)}%</span>
            </>}
            {audio && <IconButton icon={source.kind === 'mic' ? (muted || call.microphonesMuted ? MicOff : Mic)
              : soundIcon(muted ? 0 : audio.gain.gain.value)} label={muted ? 'Unmute' : 'Mute'} aria-pressed={muted}
              disabled={!publication || busy} onClick={() => run(() => call.mute(source.id))}/>}
            <IconButton icon={Trash2} label="Remove" onClick={() => call.remove(source.id)}/>
          </div>)}
          {share && <PlaybackGrants call={call} shareId={share.source.id}/>}
        </div>}
      </aside>
    </div>
    <div className="call-bar">
      <div className="room-info">
        <span>{call.state} · {call.participants.size + 1} people</span>
        {inviteButtons}
      </div>
      <div className="controls" role="group" aria-label="Call controls">
        <IconButton icon={camera ? VideoIcon : VideoOff} label={camera ? 'Turn camera off' : 'Turn camera on'}
          tip={camera ? 'Camera off' : 'Camera on'}
          disabled={busy} aria-pressed={!!camera} onClick={() => camera
          ? call.remove(camera.source.id) : run(() => call.add('camera', cam))}/>
        <IconButton icon={mics.length && !call.microphonesMuted ? Mic : MicOff}
          tip={!mics.length ? 'Mic on' : call.microphonesMuted ? 'Unmute' : 'Mute'}
          label={!mics.length ? 'Turn microphone on' : call.microphonesMuted ? 'Unmute microphones' : 'Mute microphones'}
          disabled={busy} aria-pressed={!!mics.length && !call.microphonesMuted} onClick={() => run(async () => {
          if (!mics.length) {
            if (call.microphonesMuted) await call.muteMicrophones()
            await call.add('mic', mic)
          } else await call.muteMicrophones()
        })}/>
        <IconButton icon={call.speakersMuted ? VolumeX : soundIcon(1)}
          tip={call.speakersMuted ? 'Sound on' : 'Sound off'}
          label={call.speakersMuted ? 'Turn sound on' : 'Turn sound off'}
          aria-pressed={!call.speakersMuted} onClick={() => call.toggleSpeakers()}/>
        <IconButton icon={share ? Square : MonitorUp} label={share ? 'Stop sharing' : 'Share screen'}
          aria-pressed={!!share} disabled={busy} onClick={() => {
            if (share) call.remove(share.source.id)
            else setPicker(true)
          }}/>
        {share && <PipControl key={share.source.id} call={call} lastSpeaker={speakers.last}/>}
        <IconButton icon={DoorOpen} label="Leave" className="leave" onClick={() => call.close()}/>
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
        {(Object.keys(panels) as Panel[]).map(option => <IconButton key={option} icon={panels[option]}
          label={option} tip={option === 'Call settings' ? 'Settings' : option}
          aria-controls="call-panel" aria-expanded={panel === option} onClick={() =>
            setPanel(current => current === option ? undefined : option)}/>)}
      </div>
    </div>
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
    setErrors(history => [...history, problem])
  }, [])
  const [busy, setBusy] = useState(false)
  const [call, setCall] = useState<Call>()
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
        Object.assign(window, {probe: () => probe(call), testInvite: link,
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
    if (busy) return
    setBusy(true)
    const session = new Call(() => redraw(n => n + 1), report, preferences)
    try {
      await Promise.all([...previews.values()].map(preview => preview.ready))
      const room = create ? await desktop.request<RoomReply>('rooms', {transport: 'p2p'}) : undefined
      const code = room?.invite ?? parseInvite(invite, desktop.inviteOrigin)
      const request = {transport: 'p2p', name, invite: code, retryKey: crypto.randomUUID()}
      const reply = await desktop.request<JoinReply>('join', request).catch(error => {
        if (!/fetch failed|timed out|timeout|network error/i.test(String(error))) throw error
        return desktop.request<JoinReply>('join', request)
      })
      await session.connect(reply)
      session.setOutputs(outputs)
      setHost(room?.hostKey ?? '')
      setInvite(code)
      setCall(session)
      session.onClose(() => {
        setCall(undefined)
        setHost('')
      })
      for (const [kind, preview] of previews) {
        const track = preview.take()
        if (track) void session.add(kind, preview.device, track).catch(report)
      }
    } catch (error) {
      session.close()
      report(error)
    } finally { setBusy(false) }
  }
  return <>
    {!call && <header><div className="brand"><i/>Roomtone</div></header>}
    <ErrorBar errors={errors} report={report}/>
    {!call ? <form onSubmit={event => {event.preventDefault(); void join(false)}}>
      <div className="setup">
      <h1>Join a call</h1>
      <label>Your name<input value={name} onChange={e => {
        preferences.name = e.target.value
        preferences.save()
        setName(e.target.value)
      }} maxLength={64} required/></label>
      <label>Invitation<input placeholder="Paste a link or code" value={invite} onChange={e => setInvite(e.target.value)}/></label>
      <label>Output<Outputs label="Output" defaultLabel={defaultOutput} devices={outputs} value={output}
        change={id => choose('output', id)}/></label>
      <div className="join-actions">
        <button type="submit" className="primary" disabled={busy || !name.trim() || !invite.trim()}>Join room</button>
        <button type="button" disabled={busy || !name.trim()} onClick={() => join(true)}>Create a room</button>
      </div>
      </div>
      <DevicePreview devices={devices} output={output} preferences={preferences} choose={choose}
        inputs={previews} busy={busy} onError={report}/>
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
  </>
}
const floating = new URLSearchParams(location.search).get('pip') === '1'
createRoot(document.getElementById('root')!).render(floating ? <FloatingPip/> : <App/>)
