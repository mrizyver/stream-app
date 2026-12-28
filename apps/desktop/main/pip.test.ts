import {EventEmitter} from 'node:events'
import {join} from 'node:path'
import {beforeEach, expect, it, vi} from 'vitest'
import type {PipBridge, PipSnapshot} from '../src/contracts'

const page = 'roomtone-app://call/index.html'
const app = Object.assign(new EventEmitter(), {getPath: () => '/app'})
const ipc = new EventEmitter()
const handlers = new Map<string, (event: unknown, ...args: unknown[]) => void>()
const windows: MockWindow[] = []
let pip: PipBridge
let savedPosition = ''
vi.doMock('node:fs', () => ({
  readFileSync: () => savedPosition,
  writeFileSync: (_file: string, value: string) => { savedPosition = value },
}))

class MockWindow extends EventEmitter {
  destroyed = false
  focused = true
  webContents = Object.assign(new EventEmitter(), {
    mainFrame: {url: page}, send: vi.fn(), setAudioMuted: vi.fn(), setWindowOpenHandler: vi.fn(),
  })
  setAlwaysOnTop = vi.fn()
  setVisibleOnAllWorkspaces = vi.fn()
  setHiddenInMissionControl = vi.fn()
  showInactive = vi.fn()
  setBounds = vi.fn()
  isDestroyed = () => this.destroyed
  isFocused = () => this.focused
  isMinimized = () => false
  isVisible = () => true
  getBounds = () => ({x: 0, y: 0, width: 900, height: 600})
  constructor(readonly options?: Electron.BrowserWindowConstructorOptions) {
    super()
    if (options) windows.push(this)
  }
  async loadURL(url: string) { this.webContents.mainFrame.url = url }
  destroy() {
    this.destroyed = true
    this.emit('closed')
  }
  get sender() { return {sender: this.webContents, senderFrame: this.webContents.mainFrame} }
}

vi.doMock('electron', () => ({
  app, BrowserWindow: MockWindow,
  screen: {getDisplayMatching: () => ({workArea: {x: 0, y: 0, width: 1200, height: 800}})},
  ipcMain: {on: ipc.on.bind(ipc), handle: handlers.set.bind(handlers)},
  ipcRenderer: {
    on: ipc.on.bind(ipc), removeListener: ipc.removeListener.bind(ipc),
    send: (channel: string, ...args: unknown[]) => ipc.emit(channel, windows.at(-1)!.sender, ...args),
    invoke: async (channel: string, ...args: unknown[]) => handlers.get(channel)!(windows.at(-1)!.sender, ...args),
  },
  contextBridge: {exposeInMainWorld: (name: string, value: PipBridge) => {
    expect(name).toBe('pip')
    pip = value
  }},
}))
const {floatingPip} = await import('./pip')
await import('./pip-preload')
const preview = {name: 'Bea', notice: 1}
let main: MockWindow
let controller: ReturnType<typeof floatingPip>

beforeEach(() => {
  savedPosition = ''
  windows.length = 0
  app.removeAllListeners()
  ipc.removeAllListeners()
  handlers.clear()
  main = new MockWindow()
  controller = floatingPip(main as unknown as Electron.BrowserWindow, '/app', page)
})

it('waits for a real window transition before floating a background test share', () => {
  main.focused = false
  const background = floatingPip(main as unknown as Electron.BrowserWindow, '/app', page, true)
  background.setEnabled(true)
  expect(windows).toHaveLength(0)
  main.emit('blur')
  expect(windows).toHaveLength(1)
  windows[0].emit('ready-to-show')
  expect(windows[0].showInactive).toHaveBeenCalledOnce()
  main.emit('focus')
  expect(windows[0].destroyed).toBe(true)
})

it('opens a single muted, non-focusing panel and destroys it on focus', () => {
  controller.setEnabled(true)
  expect(windows).toHaveLength(0)
  app.emit('did-resign-active')
  expect(windows).toHaveLength(0)
  main.focused = false
  main.emit('blur')
  main.emit('minimize')
  app.emit('did-resign-active')
  expect(windows).toHaveLength(1)
  const [window] = windows
  expect(window.options).toMatchObject({
    width: 320, height: 232, show: false, focusable: false, skipTaskbar: true,
    webPreferences: {preload: join('/app', 'pip-preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false},
  })
  expect(window.webContents.mainFrame.url).toBe(page + '?pip=1')
  expect(window.webContents.setAudioMuted).toHaveBeenCalledWith(true)
  if (process.platform === 'darwin') {
    expect(window.setVisibleOnAllWorkspaces).toHaveBeenCalledWith(true, expect.objectContaining({visibleOnFullScreen: true}))
  }
  window.emit('ready-to-show')
  expect(window.showInactive).toHaveBeenCalledOnce()
  expect(window.setAlwaysOnTop).toHaveBeenCalledWith(true, 'floating')
  main.emit('focus')
  expect(window.destroyed).toBe(true)
  expect(main.webContents.send.mock.calls).toEqual([['pip-event', 'shown'], ['pip-event', 'hidden']])
})

it('clamps the floating preview to the work area and restores its size and location', () => {
  main.focused = false
  controller.setEnabled(true)
  const [window] = windows
  window.emit('ready-to-show')
  ipc.emit('pip-ready', window.sender)
  ipc.emit('pip-arrange', main.sender, {left: 100, top: 100, width: 240})
  pip.arrange({left: 0, top: 0, width: Infinity})
  expect(window.setBounds).not.toHaveBeenCalled()
  pip.arrange({left: -100, top: 1200, width: 400})
  const bounds = {x: 20, y: 503, width: 400, height: 277}
  expect(window.setBounds).toHaveBeenCalledWith(bounds)
  main.emit('focus')
  expect(JSON.parse(savedPosition)).toEqual({left: 20, top: 503, width: 400})
  main.emit('blur')
  expect(windows[1].options).toMatchObject(bounds)
  ipc.emit('pip-arrange', window.sender, {left: 100, top: 100, width: 240})
  expect(windows[1].setBounds).not.toHaveBeenCalled()
})

it('forwards only validated snapshots and sends the current one on attach', () => {
  main.focused = false
  controller.setEnabled(true)
  const [window] = windows
  controller.update({...preview, secret: 'private', granted: true} as PipSnapshot)
  expect(window.webContents.send).not.toHaveBeenCalled()
  const callback = vi.fn()
  const unsubscribe = pip.onSnapshot(callback)
  expect(window.webContents.send).toHaveBeenCalledWith('pip-snapshot', preview)
  const frame = 'data:image/jpeg;base64,abc='
  controller.update({...preview, frame})
  expect(window.webContents.send).toHaveBeenLastCalledWith('pip-snapshot', {...preview, frame})
  for (const invalid of [{...preview, frame: 'https://other.example'},
    {...preview, notice: Infinity}, {...preview, name: 'a'.repeat(65)}]) {
    expect(() => controller.update(invalid as PipSnapshot)).toThrow()
  }
  ipc.emit('pip-snapshot', {}, preview)
  unsubscribe()
  ipc.emit('pip-snapshot', {}, preview)
  expect(callback).toHaveBeenCalledExactlyOnceWith(preview)
  expect(Object.keys(pip).sort()).toEqual(['arrange', 'close', 'onSnapshot', 'setMedia'])
  expect(handlers.has('pip-revoke')).toBe(false)
})

it('only forwards a valid local media change from the visible floating panel', async () => {
  main.focused = false
  controller.setEnabled(true)
  const [window] = windows
  window.emit('ready-to-show')
  ipc.emit('pip-ready', window.sender)
  const media = {camera: false, mic: true, busy: false}
  controller.update({...preview, media})
  const change = handlers.get('pip-media')!
  change(main.sender, 'camera', true)
  change(window.sender, 'screen', true)
  change(window.sender, 'mic', 'false')
  change(window.sender, 'camera', true, 'extra')
  await pip.setMedia('mic', true)
  expect(main.webContents.send).toHaveBeenCalledOnce()
  await pip.setMedia('camera', true)
  expect(main.webContents.send).toHaveBeenLastCalledWith('pip-media', 'camera', true)
  controller.update({...preview, media: {...media, busy: true}})
  await pip.setMedia('mic', false)
  expect(main.webContents.send).toHaveBeenCalledTimes(2)
  await pip.close()
  change(window.sender, 'mic', false)
  expect(main.webContents.send).toHaveBeenLastCalledWith('pip-event', 'hidden')
})

it('isolates controls from foreign or stale frames and suppresses manual reopen', async () => {
  controller.setEnabled(true)
  main.focused = false
  main.emit('blur')
  const [window] = windows
  window.emit('ready-to-show')
  controller.update(preview)
  for (const sender of [main.sender, {...window.sender, senderFrame: null},
    {...window.sender, senderFrame: {...window.sender.senderFrame}}]) {
    handlers.get('pip-close')!(sender)
  }
  expect(main.webContents.send).toHaveBeenCalledOnce()
  await pip.close()
  expect(main.webContents.send.mock.calls.slice(-2)).toEqual([['pip-event', 'closed'], ['pip-event', 'hidden']])
  main.emit('focus')
  main.emit('blur')
  expect(windows).toHaveLength(1)
  main.focused = false
  controller.setEnabled(true)
  const next = windows[1]
  ipc.emit('pip-ready', next.sender)
  expect(next.webContents.send).not.toHaveBeenCalled()
  handlers.get('pip-close')!(window.sender)
  expect(next.destroyed).toBe(false)
})

it('cancels a pending show on share end and tears down on renderer loss or main close', () => {
  main.focused = false
  controller.setEnabled(true)
  controller.setEnabled(false)
  windows[0].emit('ready-to-show')
  expect(windows[0].showInactive).not.toHaveBeenCalled()
  controller.setEnabled(true)
  windows[1].emit('ready-to-show')
  windows[1].webContents.emit('render-process-gone')
  expect(windows[1].destroyed).toBe(true)
  controller.setEnabled(true)
  main.destroy()
  expect(windows[2].destroyed).toBe(true)
  expect(app.listenerCount('did-resign-active')).toBe(0)
})

it('does not show a late window if the presenter has returned to Roomtone', () => {
  main.focused = false
  controller.setEnabled(true)
  main.focused = true
  windows[0].emit('ready-to-show')
  expect(windows[0].showInactive).not.toHaveBeenCalled()
  expect(windows[0].destroyed).toBe(true)
})
