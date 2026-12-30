import {EventEmitter} from 'node:events'
import {afterEach, beforeAll, beforeEach, expect, it, vi} from 'vitest'
import type {Bridge} from '../src/contracts'
import {version} from '../../../package.json'

const origin = 'roomtone-app://call'
const page = origin + '/index.html'
const frame = {url: page}
const contents = Object.assign(new EventEmitter(), {
  mainFrame: frame, getURL: () => page, send: vi.fn(), setWindowOpenHandler: vi.fn(),
})
const app = Object.assign(new EventEmitter(), {
  isPackaged: false, getAppPath: () => '/app', getPath: () => '/profile', getVersion: () => '0.1.0',
  getAppMetrics: () => [],
  whenReady: async () => {},
  commandLine: {getSwitchValue: () => '', appendSwitch: vi.fn(), hasSwitch: () => false},
  requestSingleInstanceLock: () => true,
})
const win = Object.assign(new EventEmitter(), {
  webContents: contents, loadURL: vi.fn(), isDestroyed: () => false, focus: vi.fn(), isFocused: vi.fn(),
})
const sender = {sender: contents, senderFrame: frame}
type Handler = (event: unknown, ...args: unknown[]) => Promise<unknown>
const handlers = new Map<string, Handler>()
const ipc = Object.assign(new EventEmitter(), {
  invoke: (channel: string, ...args: unknown[]) => handlers.get(channel)!(sender, ...args),
})
const permissions = {
  setPermissionCheckHandler: vi.fn<Electron.Session['setPermissionCheckHandler']>(),
  setPermissionRequestHandler: vi.fn<Electron.Session['setPermissionRequestHandler']>(),
  setDisplayMediaRequestHandler: vi.fn<Electron.Session['setDisplayMediaRequestHandler']>(),
}
const getSources = vi.fn()
const writeText = vi.fn()
const openExternal = vi.fn()
const spawn = vi.fn()
const execFile = vi.fn()
let bridge: Bridge

beforeAll(async () => {
  vi.stubEnv('ROOMTONE_TEST', '0')
  vi.stubEnv('ROOMTONE_SERVER', 'https://call.example')
  vi.doMock('electron', () => ({
    app, BrowserWindow: class { constructor() { return win } },
    clipboard: {writeText}, ipcMain: {handle: handlers.set.bind(handlers), on: vi.fn()},
    shell: {openExternal},
    session: {defaultSession: permissions},
    protocol: {registerSchemesAsPrivileged: vi.fn(), handle: vi.fn()},
    desktopCapturer: {getSources}, systemPreferences: {getMediaAccessStatus: () => 'granted'},
    ipcRenderer: ipc, contextBridge: {exposeInMainWorld: (_: string, api: Bridge) => { bridge = api }},
  }))
  vi.doMock('node:child_process', () => ({spawn, execFile}))
  if (process.platform === 'win32') {
    vi.doMock('node:os', async importOriginal => ({...await importOriginal<typeof import('node:os')>(), release: () => '10.0.22631'}))
    vi.doMock('node:fs', async importOriginal => ({...await importOriginal<typeof import('node:fs')>(), existsSync: () => true}))
  }
  vi.doMock('./diagnostics', () => ({logStartup: vi.fn(), createDiagnostics: () => ({log: vi.fn(), copy: vi.fn(), exportFile: vi.fn()})}))
  await import('./main')
  await import('./preload')
  vi.unstubAllEnvs()
})

beforeEach(() => {
  win.isFocused.mockReturnValue(false)
  contents.send.mockClear()
  writeText.mockClear()
  openExternal.mockClear()
  spawn.mockReset()
  execFile.mockReset()
  getSources.mockReset()
})
afterEach(() => {
  app.emit('before-quit')
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('allows media only for the trusted page, including Electron’s trailing slash', () => {
  const check = permissions.setPermissionCheckHandler.mock.calls[0][0]!
  const wc = contents as unknown as Electron.WebContents
  const details = {isMainFrame: true, requestingUrl: page, securityOrigin: origin + '/'}
  expect(check(wc, 'media', origin + '/', details)).toBe(true)
  expect(check(wc, 'fullscreen', origin, details)).toBe(true)
  expect(check(wc, 'display-capture', origin, details)).toBe(false)
  expect(check(wc, 'automatic-fullscreen', origin, details)).toBe(false)
  expect(check(wc, 'media', origin + '.example', details)).toBe(false)
  expect(check(wc, 'media', origin, {...details, embeddingOrigin: 'https://other.example'})).toBe(false)
  const request = permissions.setPermissionRequestHandler.mock.calls[0][0]!
  const respond = vi.fn()
  request(wc, 'media', respond, details)
  request(wc, 'media', respond, {...details, isMainFrame: false})
  request(wc, 'media', respond, {...details, requestingUrl: origin + '/other.html'})
  expect(respond.mock.calls).toEqual([[true], [false], [false]])
})

it('allows exporting logs only from the trusted frame and without a renderer-provided path', async () => {
  const exportLogs = handlers.get('export-logs')!
  expect(await exportLogs({...sender, senderFrame: null})).toMatchObject({ok: false})
  expect(await exportLogs(sender, '/some/path')).toMatchObject({ok: false})
  await expect(bridge.exportLogs()).resolves.toBeUndefined()
})

it('rejects IPC from a subframe, a missing frame or another window before touching the clipboard', async () => {
  const link = 'roomtone://join/' + 'a'.repeat(32)
  const copy = handlers.get('copy-invite')!
  for (const event of [{...sender, senderFrame: {...frame}}, {...sender, senderFrame: null},
    {...sender, sender: {...contents}}]) {
    expect(await copy(event, link)).toEqual({ok: false, error: 'Invalid sender.'})
  }
  expect(writeText).not.toHaveBeenCalled()
})

it('accepts only a trusted, argument-free Play/Pause request and runs one fixed helper command', async () => {
  const playPause = handlers.get('play-pause')!
  expect(await playPause({...sender, senderFrame: null})).toEqual({ok: false, error: 'Invalid sender.'})
  expect(await playPause(sender, 'Space')).toMatchObject({ok: false})
  expect(execFile).not.toHaveBeenCalled()
  execFile.mockImplementation((_file, _args, _options, callback) => callback(null, {stdout: 'toggle\n', stderr: ''}))
  await expect(bridge.playPause()).resolves.toBe('toggle')
  expect(execFile).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/audio-capture(\.exe)?$/), ['play-pause'],
    expect.objectContaining({timeout: 3000}), expect.any(Function))
  execFile.mockImplementationOnce((_file, _args, _options, callback) => callback({stderr: 'No active player'}))
  await expect(bridge.playPause()).rejects.toThrow('Start a video')
  expect(execFile).toHaveBeenCalledTimes(2)
})

it('checks playback status without invoking a permission prompt or media command', async () => {
  const status = handlers.get('permission-status')!
  expect(await status({...sender, senderFrame: null})).toMatchObject({ok: false})
  expect(await status(sender, 'play-pause')).toMatchObject({ok: false})
  expect(execFile).not.toHaveBeenCalled()
  if (process.platform === 'darwin') {
    execFile.mockImplementationOnce((_file, _args, _options, callback) => callback(null, {stdout: 'granted\n'}))
    expect(await bridge.permissionStatus()).toMatchObject({accessibility: 'granted', audio: 'unknown'})
    expect(execFile.mock.calls.map(call => call[1])).toEqual([['playback-status']])
    execFile.mockImplementationOnce((_file, _args, _options, callback) => callback({code: 'ENOENT'}))
    expect(await bridge.permissionStatus()).toMatchObject({accessibility: 'unknown'})
  }
})

it('requests playback access separately from the media command and rejects unexpected arguments', async () => {
  const access = handlers.get('playback-access')!
  expect(await access(sender, 'play-pause')).toMatchObject({ok: false})
  expect(await access({...sender, senderFrame: null})).toMatchObject({ok: false})
  expect(execFile).not.toHaveBeenCalled()
  execFile.mockImplementationOnce((_file, _args, _options, callback) => callback(null, {stdout: 'ready\n'}))
  await bridge.requestPlaybackAccess()
  expect(execFile).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/audio-capture(\.exe)?$/), ['playback-access'],
    expect.objectContaining({timeout: process.platform === 'win32' ? 12000 : 3000}), expect.any(Function))
  if (process.platform === 'darwin') {
    execFile.mockImplementationOnce((_file, _args, _options, callback) => callback({stderr: 'Accessibility'}))
    await expect(bridge.requestPlaybackAccess()).rejects.toThrow(/Electron\.app.*Accessibility/)
  }
})

it('only copies canonical invitations and passes an IPC failure back through the preload', async () => {
  const code = 'a'.repeat(32)
  const valid = ['roomtone://join/' + code, 'https://call.example/join#' + code,
    'https://roomtone-web-9eu.pages.dev/join#' + code]
  for (const link of valid) await bridge.copyInvite(link)
  for (const link of [code, ' ' + valid[0], valid[0] + '?extra', 'https://other.example/join#' + code]) {
    await expect(bridge.copyInvite(link)).rejects.toThrow(/Invalid|invitation/)
  }
  expect(writeText.mock.calls).toEqual(valid.map(link => [link]))
})

it('blocks unsupported routes and rejects redirects when sending a room request', async () => {
  const fetch = vi.fn().mockResolvedValue({ok: false, json: async () => ({error: 'Room closed'})})
  vi.stubGlobal('fetch', fetch)
  await expect(bridge.request('../other' as 'join', {})).rejects.toThrow('Invalid request')
  expect(fetch).not.toHaveBeenCalled()
  await expect(bridge.request('join', {name: 'Guest'})).rejects.toThrow('Room closed')
  const [url, options] = fetch.mock.calls[0]
  expect(url.href).toBe('https://call.example/join')
  expect(options).toMatchObject({method: 'POST', redirect: 'error', body: '{"name":"Guest"}'})
})

it('sends the installed version and offers only the trusted update destination', async () => {
  const fetch = vi.fn().mockResolvedValue(Response.json({minimumVersion: '2.0.0', url: 'https://other.example'}, {status: 409}))
  vi.stubGlobal('fetch', fetch)
  await expect(bridge.request('rooms', {transport: 'p2p'})).rejects.toThrow('Roomtone v2.0.0 or later')
  expect(fetch.mock.calls[0][1].headers['X-Roomtone-Version']).toBe(version)
  expect(contents.send).toHaveBeenCalledWith('update-required', {version: '2.0.0', required: true})
  expect(openExternal).not.toHaveBeenCalled()
  await bridge.openUpdate()
  expect(openExternal).toHaveBeenCalledWith('https://roomtone-downloads.pages.dev/')
})

it('explains an unreachable room service without exposing the underlying network error', async () => {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('fetch failed')))
  await expect(bridge.request('rooms', {transport: 'p2p'})).rejects.toThrow('Check your internet connection')
})

it('forwards only valid deep links and unsubscribes individual preload listeners', async () => {
  const code = 'b'.repeat(32)
  const preventDefault = vi.fn()
  app.emit('open-url', {preventDefault}, 'roomtone://join/invalid')
  expect(contents.send).not.toHaveBeenCalled()
  app.emit('open-url', {preventDefault}, 'roomtone://join/' + code)
  expect(preventDefault).toHaveBeenCalledTimes(2)
  expect(await bridge.initialInvite()).toBe(code)
  expect(contents.send).toHaveBeenCalledWith('invite', code)
  const first = vi.fn()
  const second = vi.fn()
  const unsubscribe = bridge.onInvite(first)
  const stop = bridge.onInvite(second)
  ipc.emit('invite', {}, code)
  unsubscribe()
  ipc.emit('invite', {}, code)
  stop()
  expect(first.mock.calls).toEqual([[code]])
  expect(second.mock.calls).toEqual([[code], [code]])
})

const screen = {id: 'screen:0:0', name: 'Desktop', thumbnail: {toDataURL: () => 'preview'}}

it('discards late screen enumeration after canceling and clears a selection on navigation', async () => {
  let resolve!: (screens: typeof screen[]) => void
  const pending = new Promise<typeof screen[]>(done => { resolve = done })
  getSources.mockReturnValueOnce(pending).mockResolvedValue([screen])
  const result = bridge.screens()
  await bridge.cancelScreen()
  resolve([screen])
  expect(await result).toEqual([])
  await expect(bridge.selectScreen(screen.id)).rejects.toThrow('Choose a screen again')
  expect(await bridge.screens()).toEqual([{id: screen.id, label: screen.name, thumbnail: 'preview'}])
  await bridge.selectScreen(screen.id)
  contents.emit('did-start-navigation')
  const check = permissions.setPermissionCheckHandler.mock.calls[0][0]!
  expect(check(contents as unknown as Electron.WebContents, 'display-capture', origin,
    {isMainFrame: true, requestingUrl: page})).toBe(false)
})

it('serves a selected screen once and rejects audio and untrusted frames', async () => {
  getSources.mockResolvedValue([screen])
  await bridge.screens()
  await bridge.selectScreen(screen.id)
  const display = permissions.setDisplayMediaRequestHandler.mock.calls[0][0]!
  const request = {frame: frame as Electron.WebFrameMain, securityOrigin: origin + '/',
    videoRequested: true, audioRequested: false, userGesture: true}
  const respond = vi.fn()
  display({...request, audioRequested: true}, respond)
  display({...request, frame: null}, respond)
  display({...request, securityOrigin: origin + '.example'}, respond)
  display(request, respond)
  display(request, respond)
  expect(respond.mock.calls).toEqual([[null], [null], [null], [{video: screen}], [null]])
})

it('binds arrows to the captured window, rejecting extra arguments, changed tabs and Roomtone focus', async () => {
  const seek = handlers.get('seek')!
  expect(await seek({...sender, senderFrame: null}, 'forward')).toMatchObject({ok: false})
  expect(await seek(sender, 'forward', '123')).toMatchObject({ok: false})
  expect(await seek(sender, 'ArrowRight')).toMatchObject({ok: false})
  const window = {...screen, id: 'window:472:0', name: 'Film - Google Chrome'}
  getSources.mockResolvedValue([window])
  await bridge.screens()
  await bridge.selectScreen(window.id)
  await expect(bridge.seek('forward')).resolves.toBe('unavailable')
  permissions.setDisplayMediaRequestHandler.mock.calls[0][0]!({
    frame: frame as Electron.WebFrameMain, securityOrigin: origin, videoRequested: true, audioRequested: false, userGesture: true,
  }, vi.fn())
  win.isFocused.mockReturnValue(true)
  await expect(bridge.seek('backward')).resolves.toBe('unavailable')
  win.isFocused.mockReturnValue(false)
  if (process.platform === 'win32') {
    execFile.mockImplementationOnce((_file, _args, _options, callback) => callback({stderr: 'No active player'}))
    await expect(bridge.requestPlaybackAccess()).resolves.toBe('seek-only')
    execFile.mockClear()
  }
  getSources.mockResolvedValueOnce([{...window, name: 'Other tab'}])
  await expect(bridge.seek('forward')).resolves.toBe('unavailable')
  expect(execFile).not.toHaveBeenCalled()
  execFile.mockImplementation((_file, _args, _options, callback) => callback(null, {stdout: 'sent\n', stderr: ''}))
  if (process.platform !== 'linux') {
    await expect(bridge.seek('backward')).resolves.toBe('sent')
    await expect(bridge.seek('forward')).resolves.toBe('sent')
    expect(execFile.mock.calls.map(call => call[1])).toEqual([['seek', 'backward', '472'], ['seek', 'forward', '472']])
  }
  await bridge.endScreen()
  await expect(bridge.seek('forward')).resolves.toBe('unavailable')
})

it('uses the native system tap with the main process as the exclusion root', async () => {
  const child = Object.assign(new EventEmitter(), {kill: vi.fn(), stdin: {end: vi.fn()}})
  spawn.mockReturnValue(child)
  if (process.platform !== 'darwin') {
    await expect(bridge.startCapture('stream', 'system')).rejects.toThrow('unavailable')
    expect(spawn).not.toHaveBeenCalled()
    if (process.platform !== 'win32') return
    getSources.mockResolvedValue([screen])
    await bridge.screens()
    await bridge.selectScreen(screen.id)
    const display = permissions.setDisplayMediaRequestHandler.mock.calls[0][0]!
    display({frame: frame as Electron.WebFrameMain, securityOrigin: origin + '/',
      videoRequested: true, audioRequested: false, userGesture: true}, vi.fn())
  }
  await bridge.startCapture('stream', 'system')
  expect(spawn).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/audio-capture(\.exe)?$/),
    ['capture', 'system', String(process.pid)], expect.any(Object))
  await expect(bridge.startCapture('another', 'system')).rejects.toThrow('already active')
  await bridge.endScreen()
  if (process.platform === 'win32') {
    expect(child.stdin.end).toHaveBeenCalledOnce()
    await expect(bridge.startCapture('stream', 'system')).rejects.toThrow('unavailable')
  }
  child.emit('exit')
})

it('rejects unsupported, malformed and duplicate capture requests before spawning another helper', async () => {
  for (const [id, target] of [['../app', 'system'], ['../app', '13'], ['app', '-1'], ['app', '1;2']]) {
    await expect(bridge.startCapture(id, target)).rejects.toThrow()
  }
  expect(spawn).not.toHaveBeenCalled()
  const child = Object.assign(new EventEmitter(), {kill: vi.fn(), stdin: {end: vi.fn()}})
  spawn.mockReturnValue(child)
  await bridge.startCapture('app', '13')
  await expect(bridge.startCapture('app', '14')).rejects.toThrow('Invalid capture request')
  expect(spawn).toHaveBeenCalledTimes(1)
  await bridge.stopCapture('app')
  child.emit('exit')
})

it('drops samples and exit events from a stopped helper after its ID is reused', async () => {
  vi.useFakeTimers()
  const makeHelper = () => Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn(), stdin: {end: vi.fn()},
  })
  const first = makeHelper()
  const next = makeHelper()
  spawn.mockReturnValueOnce(first).mockReturnValueOnce(next)
  await bridge.startCapture('app', '13')
  await bridge.stopCapture('app')
  await bridge.startCapture('app', '14')
  first.stdout.emit('data', Buffer.from([1]))
  first.emit('exit')
  first.emit('close')
  expect(contents.send).not.toHaveBeenCalled()
  next.stdout.emit('data', Buffer.from([2]))
  next.stderr.emit('data', Buffer.from('ENOENT'))
  next.emit('close')
  expect(contents.send).toHaveBeenNthCalledWith(1, 'samples', 'app', Uint8Array.of(2).buffer)
  expect(contents.send).toHaveBeenNthCalledWith(2, 'failure', 'app', expect.stringContaining('Reinstall'))
  vi.advanceTimersByTime(1500)
  expect(first.kill).not.toHaveBeenCalledWith('SIGKILL')
})

it('force-stops an unresponsive helper after navigation and suppresses its late errors', async () => {
  vi.useFakeTimers()
  const child = Object.assign(new EventEmitter(), {kill: vi.fn(), stdin: {end: vi.fn()}})
  spawn.mockReturnValue(child)
  await bridge.startCapture('app', '13')
  contents.emit('did-start-navigation')
  await bridge.stopCapture('app')
  vi.advanceTimersByTime(1499)
  expect(child.kill).not.toHaveBeenCalledWith('SIGKILL')
  vi.advanceTimersByTime(1)
  expect(child.kill).toHaveBeenLastCalledWith('SIGKILL')
  child.emit('error', Error('Late helper error'))
  child.emit('close')
  expect(contents.send).not.toHaveBeenCalled()
})

it('reports a helper spawn error once and permits retry with the same source ID', async () => {
  const child = Object.assign(new EventEmitter(), {kill: vi.fn(), stdin: {end: vi.fn()}})
  spawn.mockReturnValue(child)
  await bridge.startCapture('app', '13')
  child.emit('error', Error('spawn ENOENT'))
  child.emit('close')
  expect(contents.send).toHaveBeenCalledExactlyOnceWith('failure', 'app', expect.stringContaining('Reinstall'))
  await bridge.startCapture('app', '13')
  await bridge.stopCapture('app')
  child.emit('exit')
})
