import {app,BrowserWindow,clipboard,ipcMain,session,protocol,net} from 'electron'
import {spawn,execFile, type ChildProcess} from 'node:child_process'
import {promisify} from 'node:util'
import {join,resolve,sep} from 'node:path'
import {pathToFileURL} from 'node:url'
import {parseInvite} from '../src/contracts'
import {captureError,getScreens,openSettings,requestAccess} from './access'
import {floatingPip} from './pip'

const testMode=!app.isPackaged && process.env.ROOMTONE_TEST==='1'
// Keep Roomtone's own audio/video elements out of the system media-key path.
if(!testMode){
  const disabled=app.commandLine.getSwitchValue('disable-features')
  app.commandLine.appendSwitch('disable-features',[disabled,'HardwareMediaKeyHandling'].filter(Boolean).join(','))
}
const root=app.getAppPath()
declare const packagedRoomServer: string
// Both source and packaged launches use the configured coordinator. The
// local development launcher explicitly supplies its own loopback address.
const base=new URL(process.env.ROOMTONE_SERVER || packagedRoomServer || 'http://127.0.0.1:8787')
const inviteOrigin=base.protocol==='https:' ? base.origin : ''
const origin='roomtone-app://call'
const page=origin+'/index.html'
// Electron can serialize the same origin with a trailing slash in permission callbacks.
const trustedOrigin=(value:string)=>value===origin || value===origin+'/'
if(base.protocol!=='https:' && !(base.protocol==='http:' && ['localhost','127.0.0.1'].includes(base.hostname))) throw Error('Use HTTPS for remote rooms')
const platform={darwin:'macos',win32:'windows',linux:'linux'}[process.platform as 'darwin'|'win32'|'linux']
const helper=join(app.isPackaged?process.resourcesPath:root,'native',platform,'audio-capture'+(process.platform==='win32'?'.exe':''))
const active=new Map<string,ChildProcess>()
let win:BrowserWindow
let pip:ReturnType<typeof floatingPip> | undefined
let invite=''
let source:Electron.DesktopCapturerSource|undefined
let choices:Electron.DesktopCapturerSource[]=[]
let screenRequest=0
protocol.registerSchemesAsPrivileged([{scheme:'roomtone-app',privileges:{standard:true,secure:true,supportFetchAPI:true,stream:true}}])
function receive(args:string[]) {
  const raw=args.find(x=>x.startsWith('roomtone://join/'))
  if(!raw)return
  try { invite=parseInvite(raw) } catch {return}
  if(win&&!win.isDestroyed()){
    win.webContents.send('invite',invite)
    win.focus()
  }
}
app.on('open-url',(event,url)=>{event.preventDefault();receive([url])})
if(!testMode&&!app.requestSingleInstanceLock())app.exit()
app.on('second-instance',(_,args)=>receive(args))
receive(process.argv)
function stop(id:string){
  const child=active.get(id)
  if(!child)return
  active.delete(id)
  if(process.platform==='win32')child.stdin?.end()
  else child.kill('SIGTERM')
  const timer=setTimeout(()=>child.kill('SIGKILL'),1500)
  child.once('exit',()=>clearTimeout(timer))
}
function cancelScreen(){
  ++screenRequest
  choices=[]
  source=undefined
}
function release(){
  pip?.setEnabled(false)
  for(const id of active.keys()) stop(id)
  cancelScreen()
}
function trustedFrame(frame:Electron.WebFrameMain|null){
  return !!frame && !!win && !win.isDestroyed() && frame===win.webContents.mainFrame && frame.url===page
}
function handle(name:string,fn:(...args:any[])=>unknown){
  ipcMain.handle(name,async(event,...args)=>{
    if(!trustedFrame(event.senderFrame)||event.sender!==win.webContents) return {ok:false,error:'Invalid sender.'}
    try {
      return {ok:true,value:await fn(...args)}
    } catch (error) {
      return {ok:false,error:error instanceof Error ? error.message : 'Request failed.'}
    }
  })
}
function copyInvite(link:string){
  if(typeof link!=='string') throw Error('Invalid invitation.')
  const code=parseInvite(link,inviteOrigin)
  if(link!=='roomtone://join/'+code && (!inviteOrigin || link!==inviteOrigin+'/join#'+code)) {
    throw Error('Invalid invitation.')
  }
  clipboard.writeText(link)
}
async function startCapture(id:string,target:string){
  if(target==='system') throw Error('System audio is unavailable until call audio isolation is verified.')
  if(typeof id!=='string'||typeof target!=='string'||!/^[a-z0-9-]{1,48}$/.test(id)||
     !/^[0-9]{1,20}$/.test(target)||active.has(id)) throw Error('Invalid capture request')
  const child=spawn(helper,['capture',target,String(process.pid)],{stdio:[process.platform==='win32'?'pipe':'ignore','pipe','pipe'],windowsHide:true})
  active.set(id,child)
  let detail=''
  child.stderr?.on('data',data=>{detail=(detail+data.toString()).slice(-400)})
  child.stdout?.on('data',(data:Buffer)=>{
    if(active.get(id)===child&&!win.isDestroyed())win.webContents.send('samples',id,Uint8Array.from(data).buffer)
  })
  child.once('error',error=>{detail=error.message})
  child.once('close',()=>{
    if(active.get(id)!==child)return
    active.delete(id)
    if(!win.isDestroyed())win.webContents.send('failure',id,captureError(detail.trim()))
  })
}
async function playbackCommand(command:'playback-access'|'play-pause', args:unknown[]){
  if(args.length)throw Error('Playback commands take no arguments.')
  const expected=command==='playback-access'?'ready':'toggle'
  if(testMode)return expected
  const log=(status:string)=>console.info('[roomtone:playback]',process.platform,command,status)
  log('started')
  const result=await promisify(execFile)(helper,[command],{timeout:3000,windowsHide:true})
    .catch(error=>{
      const detail=String(error.stderr)
      if(process.platform==='darwin' && detail.includes('Accessibility')){
        log('accessibility-required')
        const name=app.isPackaged?app.name:'Electron.app'
        throw Error('Allow '+name+' in System Settings → Privacy & Security → Accessibility, then retry from the playback shield.')
      }
      if(detail.includes('No active player')){
        log('no-active-player')
        throw Error('Start a video in a supported player, then retry from the playback shield.')
      }
      log(error.killed?'timeout':error.code==='ENOENT'?'missing-helper':'failed')
      throw Error('Unable to use playback control. Check the Roomtone helper and try again.')
    })
  if(result.stdout.trim()!==expected){
    log('unexpected-response')
    throw Error('Playback control was not confirmed.')
  }
  log(expected)
  return expected
}
app.whenReady().then(async()=>{
  if(app.isPackaged) app.setAsDefaultProtocolClient('roomtone')
  const dist=join(root,'dist')
  protocol.handle('roomtone-app',request=>{
    const url=new URL(request.url)
    const file=resolve(dist,'.'+decodeURIComponent(url.pathname))
    if(url.hostname!=='call'||!file.startsWith(dist+sep))return new Response(null,{status:403})
    return net.fetch(pathToFileURL(file).href)
  })
  const permissions=['media','display-capture','speaker-selection','fullscreen']
  const allowed=(wc:Electron.WebContents|null,p:string,details:Electron.PermissionCheckHandlerHandlerDetails)=>
    !!win && !win.isDestroyed() && wc===win.webContents && wc.getURL()===page &&
    details.isMainFrame && details.requestingUrl===page && permissions.includes(p) &&
    (!details.securityOrigin || trustedOrigin(details.securityOrigin)) &&
    (!details.embeddingOrigin || trustedOrigin(details.embeddingOrigin)) &&
    (p!=='display-capture' || !!source)
  session.defaultSession.setPermissionRequestHandler((wc,p,cb,details)=>cb(allowed(wc,p,details)))
  session.defaultSession.setPermissionCheckHandler((wc,p,requestingOrigin,details)=>
    trustedOrigin(requestingOrigin) && allowed(wc,p,details))
  session.defaultSession.setDisplayMediaRequestHandler((request,cb)=>{
    if(!trustedFrame(request.frame)||!trustedOrigin(request.securityOrigin)||!request.videoRequested||request.audioRequested) return cb(null)
    const selected=source
    cancelScreen()
    if(!selected)return cb(null)
    cb({video:selected})
  })
  handle('copy-invite',copyInvite)
  handle('request-access',kind=>requestAccess(kind,testMode))
  handle('open-settings',kind=>openSettings(kind,testMode))
  handle('initial-invite',()=>invite)
  handle('playback-access',(...args:unknown[])=>playbackCommand('playback-access',args))
  handle('play-pause',(...args:unknown[])=>playbackCommand('play-pause',args))
  handle('rooms',async(route:string,data:Record<string,string>)=>{
    if(!['rooms','join','end','rotate'].includes(route))throw Error('Invalid request')
    const response=await fetch(new URL('/'+route,base),{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data),redirect:'error',signal:AbortSignal.timeout(12000)})
      .catch(()=>{
        throw Error(inviteOrigin
          ? 'Room service network error. Check your internet connection and try again.'
          : 'Local room service network error. Start the coordinator or use the hosted room service.')
      })
    const body=await response.json()
    if(!response.ok)throw Error(body.error||'Room service unavailable')
    if(route==='join' && data.transport==='p2p'){
      if(body.transport!=='p2p')throw Error('This room service needs an update for direct calls.')
      const signal=new URL('/signal',base)
      signal.protocol=base.protocol==='https:'?'wss:':'ws:'
      return {...body,url:signal.href}
    }
    return body
  })
  handle('screens',async()=>{
    cancelScreen()
    const request=screenRequest
    const sources=await getScreens(testMode)
    if(request!==screenRequest) return []
    choices=sources
    return choices.map(s=>({id:s.id,label:s.name,thumbnail:s.thumbnail.toDataURL()}))
  })
  handle('select-screen',(id:string)=>{
    source=choices.find(c=>c.id===id)
    choices=[]
    if(!source)throw Error('Choose a screen again.')
  })
  handle('cancel-screen',cancelScreen)
  handle('apps',async()=>{
    try {
      const result=await promisify(execFile)(helper,['list'],{timeout:5000,windowsHide:true})
      const apps=JSON.parse(result.stdout)
      return apps.filter((device:{id:string})=>device.id!==String(process.pid))
    } catch (error) {
      if(error instanceof Error && /ENOENT|EACCES/.test(error.message)) throw Error(captureError(error.message))
      throw Error('Unable to list playing apps. Check audio capture permissions and try again.')
    }
  })
  handle('start-capture',startCapture)
  handle('stop-capture',stop)
  win=new BrowserWindow({width:1230,height:820,minWidth:850,minHeight:580,backgroundColor:'#111418',
    webPreferences:{preload:join(dist,'preload.cjs'),contextIsolation:true,nodeIntegration:false,sandbox:true,
    disableHtmlFullscreenWindowResize:process.platform==='darwin',
    additionalArguments:['--invite-origin='+inviteOrigin,...(testMode?['--roomtone-test']:[])]}})
  win.webContents.setWindowOpenHandler(()=>({action:'deny'}))
  pip=floatingPip(win,dist,page)
  handle('pip-enable',(enabled:boolean)=>pip!.setEnabled(enabled))
  handle('pip-update',snapshot=>pip!.update(snapshot))
  if(process.platform==='darwin'){
    // Keep the native Space transition independent of Chromium's fullscreen lifecycle.
    let restoreWindow=false
    win.webContents.on('enter-html-full-screen',()=>{
      restoreWindow=!win.isFullScreen()
      if(restoreWindow)win.setFullScreen(true)
    })
    win.webContents.on('leave-html-full-screen',()=>{
      if(restoreWindow)win.setFullScreen(false)
      restoreWindow=false
    })
  }
  if(testMode || app.commandLine.hasSwitch('mute-audio')) win.webContents.setAudioMuted(true)
  win.webContents.on('will-navigate',event=>event.preventDefault())
  win.webContents.on('render-process-gone',release)
  win.webContents.on('did-start-navigation',release)
  win.on('closed',release)
  await win.loadURL(page)
})
app.on('before-quit',release)
app.on('window-all-closed',()=>app.quit())
