import type {Device, PlaybackResult, SeekDirection} from '../../../packages/roomtone-call/contracts'
import type {UpdateOffer} from '../../../packages/roomtone-call/versions'
export * from '../../../packages/roomtone-call/contracts'

export type Screen = Device & {thumbnail:string}
export type Permission = 'camera' | 'microphone' | 'screen' | 'audio' | 'accessibility'
export type PermissionStatus = 'granted' | 'denied' | 'restricted' | 'not-determined' | 'unknown' | 'per-share' | 'not-required'
export type PermissionStates = Record<Permission, PermissionStatus>
export type PipMedia = {camera:boolean; mic:boolean; busy:boolean}
export type PipSnapshot = {
  name: string
  frame?: string
  notice?: number
  direction?: SeekDirection
  media?: PipMedia
}
export type PipEvent = 'shown' | 'hidden' | 'closed'
export interface PipBridge {
  arrange(box: import('./pip-position').PipBox): void
  onSnapshot(fn: (snapshot: PipSnapshot) => void): () => void
  setMedia(kind: 'camera' | 'mic', enabled: boolean): Promise<void>
  close(): Promise<void>
}
export interface Bridge {
  setFloatingPip(enabled: boolean): Promise<void>
  updatePip(snapshot: PipSnapshot): Promise<void>
  onPipEvent(fn: (event: PipEvent) => void): () => void
  onPipMedia(fn: (kind: 'camera' | 'mic', enabled: boolean) => void): () => void
  playPause():Promise<PlaybackResult>
  seek(direction:SeekDirection):Promise<'sent' | 'unavailable'>
  requestPlaybackAccess():Promise<'ready' | 'seek-only'>
  request<T>(route:'rooms'|'join'|'rotate'|'end'|'version', data:Record<string,string>): Promise<T>
  copyInvite(link:string):Promise<void>
  copyLogs():Promise<void>
  exportLogs():Promise<void>
  logEvent(event:'error'|'connection'|'source',detail:string):void
  requestAccess(kind:'camera'|'microphone'):Promise<void>
  requestScreenAccess():Promise<void>
  permissionStatus():Promise<PermissionStates>
  openSettings(kind:Permission):Promise<void>
  listApps():Promise<Device[]>
  screens():Promise<Screen[]>
  selectScreen(id:string):Promise<void>
  cancelScreen():Promise<void>
  endScreen():Promise<void>
  startCapture(id:string,target:string):Promise<void>
  stopCapture(id:string):Promise<void>
  onSamples(fn:(id:string,data:ArrayBuffer)=>void):()=>void
  onFailure(fn:(id:string,message:string)=>void):()=>void
  onInvite(fn:(code:string)=>void):()=>void
  initialInvite():Promise<string>
  onUpdateRequired(fn:(offer:UpdateOffer)=>void):()=>void
  onUpdateProgress(fn:(percent:number)=>void):()=>void
  updateTarget: 'store' | 'mac' | 'win' | 'manual'
  downloadUpdate():Promise<void>
  cancelUpdate():Promise<void>
  installUpdate():Promise<void>
  callEnded():Promise<void>
  openUpdate():Promise<void>
  platform:string
  version:string
  debug:boolean
  testMode:boolean
  tabAudio:boolean
  inviteOrigin:string
  testWebOrigin?:string
}
declare global { interface Window { desktop:Bridge; pip:PipBridge } }
export function supportsStreamAudio(desktop:Bridge) {
  return desktop.platform==='darwin' || desktop.platform==='win32' || desktop.testMode
}
export {parseInvite} from '../../../packages/roomtone-call/invitations'
