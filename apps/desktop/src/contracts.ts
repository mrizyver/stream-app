export type Kind = 'mic' | 'app' | 'system' | 'share' | 'camera'
export type Source = {id:string; kind:Kind; label:string; pair?:string}
export type Device = {id:string; label:string}
export type Screen = Device & {thumbnail:string}
export type RoomReply = {invite:string;hostKey:string}
export type JoinReply = {url:string;token:string;identity:string;transport?:'p2p'}
export type PlaybackResult = 'play' | 'pause' | 'toggle'
export type PipMedia = {camera:boolean; mic:boolean; busy:boolean}
export type PipSnapshot = {
  name: string
  frame?: string
  notice?: number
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
  requestPlaybackAccess():Promise<void>
  request<T>(route:'rooms'|'join'|'rotate'|'end', data:Record<string,string>): Promise<T>
  copyInvite(link:string):Promise<void>
  copyLogs():Promise<void>
  exportLogs():Promise<void>
  logEvent(event:'error'|'connection'|'source',detail:string):void
  requestAccess(kind:'camera'|'microphone'):Promise<void>
  openSettings(kind:'screen'|'camera'|'microphone'|'audio'|'accessibility'):Promise<void>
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
  platform:string
  testMode:boolean
  tabAudio:boolean
  inviteOrigin:string
}
declare global { interface Window { desktop:Bridge; pip:PipBridge } }
export function supportsStreamAudio(desktop:Bridge) {
  return desktop.platform==='darwin' || desktop.platform==='win32' || desktop.testMode
}
export function parseInvite(raw:string, origin?:string):string {
  const value = raw.trim()
  const prefix = origin && origin.startsWith('https://') ? origin + '/join#' : ''
  const code = prefix && value.startsWith(prefix) ? value.slice(prefix.length) : value
  const match=code.match(/^(?:roomtone:\/\/join\/)?([A-Za-z0-9_-]{32})$/)
  if(!match) throw Error('Enter a Roomtone invitation link or code.')
  return match[1]
}
export function encodeSource(s:Source):string {
  return [s.kind,s.id,s.pair??'',s.label.slice(0,40)].join('|')
}
export function decodeSource(name:string):Source | undefined {
  const [kind,id,pair,...rest]=name.split('|')
  if(!['mic','app','system','share','camera'].includes(kind)||!/^[-a-z0-9]{1,48}$/.test(id))return
  if(pair && (!/^[-a-z0-9]{1,48}$/.test(pair) || !['share','app','system'].includes(kind)))return
  const label=rest.join('|').slice(0,40)
  return {kind:kind as Kind,id,pair:pair||undefined,label:label||kind}
}
export const defaultMix={volume:1,muted:false,output:''}
export type Mix=typeof defaultMix
export function effectiveMix(m:Mix,output:string) {
  return {volume:m.muted ? 0 : Math.max(0,Math.min(m.volume,1)),device:m.output||output||'default'}
}
