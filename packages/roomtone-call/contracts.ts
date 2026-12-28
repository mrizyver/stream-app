export type Kind = 'mic' | 'app' | 'system' | 'share' | 'camera'
export type PlaybackResult = 'play' | 'pause' | 'toggle'
export type SeekDirection = 'backward' | 'forward'
export type PlaybackAction = 'play-pause' | SeekDirection
export type SharePlayback = 'web' | 'desktop' | 'permission' | 'unavailable'
export type Source = {id:string; kind:Kind; label:string; pair?:string; playback?:SharePlayback}
export type Device = {id:string; label:string}
export type RoomReply = {invite:string;hostKey:string}
export type JoinReply = {url:string;token:string;identity:string;transport?:'p2p'}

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
