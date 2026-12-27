import {contextBridge, ipcRenderer} from 'electron'
import type {PipBridge, PipSnapshot} from '../src/contracts'

const pip: PipBridge = {
  arrange: box => ipcRenderer.send('pip-arrange', box),
  onSnapshot(fn) {
    const handler = (_: Electron.IpcRendererEvent, snapshot: PipSnapshot) => fn(snapshot)
    ipcRenderer.on('pip-snapshot', handler)
    ipcRenderer.send('pip-ready')
    return () => ipcRenderer.removeListener('pip-snapshot', handler)
  },
  close: () => ipcRenderer.invoke('pip-close'),
  setMedia: (kind, enabled) => ipcRenderer.invoke('pip-media', kind, enabled),
}
contextBridge.exposeInMainWorld('pip', pip)
