import {app, BrowserWindow, ipcMain, screen} from 'electron'
import {join} from 'node:path'
import {readFileSync, writeFileSync} from 'node:fs'
import {fitPip, floatingPanelHeight, pipRatio, validPipBox, type PipBox} from '../src/pip-position'
import type {PipEvent, PipSnapshot} from '../src/contracts'

const width = 320
const margin = 20
const validName = (name: unknown) => typeof name === 'string' && name.length <= 64

function snapshot(value: PipSnapshot): PipSnapshot {
  if (!value || !validName(value.name)) {
    throw Error('Invalid floating preview.')
  }
  const {name, frame, notice, direction, media} = value
  if (frame !== undefined && (typeof frame !== 'string' || frame.length > 512 * 1024 ||
    !/^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/.test(frame))) {
    throw Error('Invalid floating preview image.')
  }
  if (notice !== undefined && !Number.isSafeInteger(notice)) {
    throw Error('Invalid floating preview notice.')
  }
  // Forward only the display fields, even if the caller supplied extra properties.
  if (direction !== undefined && direction !== 'backward' && direction !== 'forward') {
    throw Error('Invalid floating preview direction.')
  }
  if (!media) return {name, frame, notice, direction}
  const {camera, mic, busy} = media
  if (typeof camera !== 'boolean' || typeof mic !== 'boolean' || typeof busy !== 'boolean') {
    throw Error('Invalid floating preview controls.')
  }
  return {name, frame, notice, direction, media: {camera, mic, busy}}
}

export function floatingPip(main: BrowserWindow, dist: string, page: string, backgroundTest = false) {
  const url = page + '?pip=1'
  const file = join(app.getPath('userData'), 'pip-position.json')
  let position: PipBox | undefined
  try {
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    if (validPipBox(saved)) position = saved
  } catch {
    // The first preview has no saved position.
  }
  let enabled = false
  let floating: BrowserWindow | undefined
  let latest: PipSnapshot | undefined
  let ready = false
  let visible = false

  function notify(event: PipEvent) {
    if (!main.isDestroyed()) main.webContents.send('pip-event', event)
  }

  function dismiss(manual = false) {
    const window = floating
    if (window && position) {
      try { writeFileSync(file, JSON.stringify(position), {mode: 0o600}) }
      catch { /* Keep the position in memory when the profile is read-only. */ }
    }
    floating = undefined
    latest = undefined
    ready = false
    if (manual) {
      enabled = false
      notify('closed')
    }
    if (visible) notify('hidden')
    visible = false
    if (window && !window.isDestroyed()) window.destroy()
  }

  function bounds(box: PipBox) {
    const target = {x: Math.round(box.left), y: Math.round(box.top), width: Math.round(box.width),
      height: Math.round(box.width / pipRatio) + floatingPanelHeight}
    const {workArea} = screen.getDisplayMatching(target)
    const fitted = fitPip(box, workArea, margin, floatingPanelHeight)
    return {x: Math.round(fitted.left), y: Math.round(fitted.top), width: Math.round(fitted.width),
      height: Math.round(fitted.width / pipRatio) + floatingPanelHeight}
  }

  function show() {
    if (!enabled || floating || main.isDestroyed() || main.isFocused()) return
    const {workArea} = screen.getDisplayMatching(main.getBounds())
    const window = new BrowserWindow({
      ...bounds(position ?? {left: workArea.x + workArea.width - width,
        top: workArea.y + workArea.height - width / pipRatio - floatingPanelHeight, width}),
      show: false, frame: false, focusable: false, skipTaskbar: true, alwaysOnTop: true,
      resizable: false, minimizable: false, maximizable: false, fullscreenable: false,
      backgroundColor: '#111418', title: 'Roomtone preview',
      type: process.platform === 'darwin' ? 'panel' : undefined,
      webPreferences: {
        preload: join(dist, 'pip-preload.cjs'), contextIsolation: true,
        nodeIntegration: false, sandbox: true, devTools: false,
      },
    })
    floating = window
    if (process.platform === 'darwin') {
      window.setVisibleOnAllWorkspaces(true, {visibleOnFullScreen: true, skipTransformProcessType: true})
      window.setHiddenInMissionControl(true)
    }
    window.webContents.setAudioMuted(true)
    window.webContents.setWindowOpenHandler(() => ({action: 'deny'}))
    window.webContents.on('will-navigate', event => event.preventDefault())
    const closed = () => { if (floating === window) dismiss(true) }
    window.webContents.on('render-process-gone', closed)
    window.webContents.on('did-start-navigation', event => {
      if (event.isMainFrame && event.url !== url) closed()
    })
    window.on('closed', closed)
    window.once('ready-to-show', () => {
      if (floating !== window || window.isDestroyed()) return
      if (main.isFocused()) return dismiss()
      window.showInactive()
      window.setAlwaysOnTop(true, 'floating')
      if (floating !== window) return
      visible = true
      notify('shown')
    })
    void window.loadURL(url).catch(closed)
  }

  function restore() {
    if (!main.isDestroyed() && main.isFocused()) dismiss()
  }
  main.on('blur', show)
  main.on('minimize', show)
  main.on('hide', show)
  main.on('focus', () => dismiss())
  main.on('restore', restore)
  app.on('did-resign-active', show)
  app.on('did-become-active', restore)
  main.once('closed', () => {
    app.removeListener('did-resign-active', show)
    app.removeListener('did-become-active', restore)
    dismiss()
  })

  function trusted(event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent) {
    return !!floating && !floating.isDestroyed() && event.sender === floating.webContents &&
      event.senderFrame === floating.webContents.mainFrame && event.senderFrame?.url === url
  }
  ipcMain.on('pip-ready', event => {
    if (!trusted(event)) return
    ready = true
    if (latest) event.sender.send('pip-snapshot', latest)
  })
  ipcMain.handle('pip-close', (event, ...args) => {
    if (trusted(event) && !args.length) dismiss(true)
  })
  ipcMain.on('pip-arrange', (event, box: unknown, ...extra: unknown[]) => {
    if (!trusted(event) || !visible || !ready || extra.length || !validPipBox(box)) return
    const next = bounds(box)
    floating!.setBounds(next)
    position = {left: next.x, top: next.y, width: next.width}
  })
  ipcMain.handle('pip-media', (event, kind: unknown, value: unknown, ...extra) => {
    if (!trusted(event) || !visible || !ready || main.isDestroyed() || extra.length ||
        (kind !== 'camera' && kind !== 'mic') || typeof value !== 'boolean') return
    if (!latest?.media || latest.media.busy || latest.media[kind] === value) return
    main.webContents.send('pip-media', kind, value)
  })

  return {
    setEnabled(value: boolean) {
      if (typeof value !== 'boolean') throw Error('Invalid floating preview setting.')
      enabled = value
      if (!enabled) return dismiss()
      // An unfocused test launch is not a transition away from the call.
      // Explicit blur and minimize events still exercise the real panel.
      if (!backgroundTest) show()
    },
    update(value: PipSnapshot) {
      if (!enabled || !floating) return
      latest = snapshot(value)
      if (ready) floating.webContents.send('pip-snapshot', latest)
    },
  }
}
