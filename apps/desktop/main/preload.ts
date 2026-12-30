import {contextBridge,ipcRenderer} from 'electron'
import type {Bridge} from '../src/contracts'

async function invoke<T>(channel:string,...args:unknown[]):Promise<T>{
  const result: {ok:true; value:T} | {ok:false; error:string} = await ipcRenderer.invoke(channel,...args)
  if(!result.ok) throw Error(result.error)
  return result.value
}

function listen(channel:string,fn:(...args:any[])=>void){
  const handler=(_:Electron.IpcRendererEvent,...args:any[])=>fn(...args)
  ipcRenderer.on(channel,handler)
  return ()=>ipcRenderer.removeListener(channel,handler)
}
const bridge:Bridge={
  setFloatingPip:enabled=>invoke('pip-enable',enabled),
  updatePip:snapshot=>invoke('pip-update',snapshot),
  onPipEvent:fn=>listen('pip-event',fn),
  onPipMedia:fn=>listen('pip-media',fn),
  playPause:()=>invoke('play-pause'),
  seek:direction=>invoke('seek',direction),
  requestPlaybackAccess:()=>invoke('playback-access'),
  request:(route,data)=>invoke('rooms',route,data),
  copyInvite:link=>invoke('copy-invite',link),
  copyLogs:()=>invoke('copy-logs'),
  exportLogs:()=>invoke('export-logs'),
  logEvent:(event,detail)=>{void invoke('log-event',event,detail).catch(()=>{})},
  requestAccess:kind=>invoke('request-access',kind),
  requestScreenAccess:()=>invoke('request-screen-access'),
  permissionStatus:()=>invoke('permission-status'),
  openSettings:kind=>invoke('open-settings',kind),
  listApps:()=>invoke('apps'),
  screens:()=>invoke('screens'),
  selectScreen:id=>invoke('select-screen',id),
  cancelScreen:()=>invoke('cancel-screen'),
  endScreen:()=>invoke('end-screen'),
  startCapture:(id,target)=>invoke('start-capture',id,target),
  stopCapture:id=>invoke('stop-capture',id),
  onSamples:fn=>listen('samples',fn),
  onFailure:fn=>listen('failure',fn),
  onInvite:fn=>listen('invite',fn),
  initialInvite:()=>invoke('initial-invite'),
  onUpdateRequired:fn=>listen('update-required',fn),
  onUpdateProgress:fn=>listen('update-progress',fn),
  updateTarget: (process.argv.find(arg=>arg.startsWith('--roomtone-update-target='))?.split('=')[1] ?? 'manual') as Bridge['updateTarget'],
  downloadUpdate:()=>invoke('download-update'),
  cancelUpdate:()=>invoke('cancel-update'),
  installUpdate:()=>invoke('install-update'),
  callEnded:()=>invoke('call-ended'),
  openUpdate:()=>invoke('open-update'),
  platform:process.platform,
  version:process.argv.find(arg=>arg.startsWith('--roomtone-version='))?.split('=')[1] ?? '',
  debug:process.argv.includes('--roomtone-debug'),
  testMode:process.argv.includes('--roomtone-test'),
  tabAudio:process.argv.includes('--roomtone-tab-audio'),
  testWebOrigin:process.argv.find(arg=>arg.startsWith('--test-web-origin='))?.slice(18),
  inviteOrigin:process.argv.find(arg => arg.startsWith('--invite-origin='))?.slice(16) ?? ''
}
contextBridge.exposeInMainWorld('desktop',bridge)
