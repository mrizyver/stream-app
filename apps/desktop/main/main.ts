import {app,BrowserWindow,clipboard,desktopCapturer,ipcMain,session,protocol,net,shell} from 'electron'
import {spawn,execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {freemem,release as kernelRelease} from 'node:os'
import {existsSync} from 'node:fs'
import {join,resolve,sep} from 'node:path'
import {pathToFileURL} from 'node:url'
import {version as sourceVersion} from '../../../package.json'
import {isVersion, updateOffer, versionHeader, type UpdateOffer} from '../../../packages/roomtone-call/versions'
import {downloadUrl} from '../../../packages/roomtone-call/invitations'
import {downloadInstaller, getInstaller, verifyInstaller} from './updates'
import {rm} from 'node:fs/promises'
import {parseInvite} from '../src/contracts'
import {captureError,getScreens,mediaPermissions,openSettings,requestAccess,requestScreenAccess,supportsWindowsLoopback} from './access'
import {floatingPip} from './pip'
import {startTabAudio} from './tab-audio'
import {createDiagnostics,logStartup} from './diagnostics'

const testMode=!app.isPackaged && process.env.ROOMTONE_TEST==='1'
const appVersion=app.isPackaged?app.getVersion():sourceVersion
const debugBuild=app.isPackaged && process.platform==='darwin' && process.execPath.endsWith('/Roomtone-debug')
// Keep ordinary test windows off the desktop. Native capture needs a real
// window, and OS-level tests can explicitly opt into the normal launch path.
const backgroundTest=testMode && process.env.ROOMTONE_BROWSER_TEST!=='1' &&
  process.env.ROOMTONE_TEST_WINDOWS!=='desktop'
const inactiveTest=backgroundTest && process.env.ROOMTONE_TEST_WINDOWS==='inactive' &&
  process.env.XDG_SESSION_TYPE!=='wayland'
// Opt in only for the isolated, uniquely named browser fixture.
const testWindow=testMode && process.env.ROOMTONE_BROWSER_TEST==='1' &&
  /^RoomtoneProbe[a-f0-9]{32}$/.test(process.env.ROOMTONE_TEST_WINDOW ?? '')
  ? process.env.ROOMTONE_TEST_WINDOW : undefined
// Keep Roomtone's own audio/video elements out of the system media-key path.
if(!testMode){
  const disabled=app.commandLine.getSwitchValue('disable-features')
  app.commandLine.appendSwitch('disable-features',[disabled,'HardwareMediaKeyHandling'].filter(Boolean).join(','))
}
const root=app.getAppPath()
declare const packagedRoomServer: string
declare const updatePublicKey: string
// Both source and packaged launches use the configured coordinator. The
// local development launcher explicitly supplies its own loopback address.
const base=new URL(process.env.ROOMTONE_SERVER || packagedRoomServer || 'http://127.0.0.1:8787')
const inviteOrigin=base.protocol==='https:' ? base.origin : ''
const testWebOrigin=testMode ? process.env.ROOMTONE_TEST_WEB_ORIGIN : undefined
const origin='roomtone-app://call'
const page=origin+'/index.html'
// Electron can serialize the same origin with a trailing slash in permission callbacks.
const trustedOrigin=(value:string)=>value===origin || value===origin+'/'
if(base.protocol!=='https:' && !(base.protocol==='http:' && ['localhost','127.0.0.1'].includes(base.hostname))) throw Error('Use HTTPS for remote rooms')
const platform={darwin:'macos',win32:'windows',linux:'linux'}[process.platform as 'darwin'|'win32'|'linux']
const updateTarget = process.windowsStore ? 'store' :
  app.isPackaged && !debugBuild && typeof updatePublicKey === 'string' && updatePublicKey
    ? platform === 'macos' && ['arm64','x64'].includes(process.arch) ? 'mac' :
      platform === 'windows' && process.arch === 'x64' ? 'win' : 'manual'
    : 'manual'
let offer: UpdateOffer | undefined
let policyRequest = 0
let download: AbortController | undefined
let installer: Awaited<ReturnType<typeof downloadInstaller>> | undefined
let installing = false
let inCall = false
const helper=join(app.isPackaged?process.resourcesPath:root,'native',platform,'audio-capture'+(process.platform==='win32'?'.exe':''))
const active=new Map<string,()=>void>()
const endpointTest=!!testWindow && platform==='windows' && process.env.ROOMTONE_TEST_ENDPOINT==='1'
const windowsSound=platform==='windows' && (!testMode || !!testWindow) && !endpointTest
const processLoopback=windowsSound && supportsWindowsLoopback(kernelRelease()) && existsSync(helper)
const tabSound=windowsSound && !processLoopback
const testDisplay=!!testWindow && process.env.ROOMTONE_TEST_DISPLAY==='1'
let win:BrowserWindow
let pip:ReturnType<typeof floatingPip> | undefined
let invite=''
let source:Electron.DesktopCapturerSource|undefined
let choices:Electron.DesktopCapturerSource[]=[]
let screenRequest=0
let streamCapture:string|undefined
let screenGranted=false
let playbackDenied=false
let audioAccess: 'granted' | 'denied' | 'unknown' = 'unknown'
let sharedWindow: {id:string; name:string; handle:string} | undefined
let diagnostics:ReturnType<typeof createDiagnostics>
function logLoad(){
  const metrics=app.getAppMetrics()
  const cpu=metrics.reduce((sum,item)=>sum+item.cpu.percentCPUUsage,0)
  const memory=metrics.reduce((sum,item)=>sum+item.memory.workingSetSize,0)
  diagnostics.log('load',`Roomtone CPU ${Math.round(cpu)}% memory ${Math.round(memory/1024)} MiB free ${Math.round(freemem()/1048576)} MiB`)
}
protocol.registerSchemesAsPrivileged([{scheme:'roomtone-app',privileges:{standard:true,secure:true,supportFetchAPI:true,stream:true}}])
function receive(args:string[]) {
  const prefix=debugBuild ? 'roomtone-debug://join/' : 'roomtone://join/'
  const raw=args.find(x=>x.startsWith(prefix))
  if(!raw)return
  try { invite=parseInvite(debugBuild ? raw.replace('roomtone-debug://', 'roomtone://') : raw) } catch {return}
  if(win&&!win.isDestroyed()){
    win.webContents.send('invite',invite)
    if(!backgroundTest)win.focus()
  }
}
app.on('open-url',(event,url)=>{event.preventDefault();receive([url])})
if(!testMode&&!app.requestSingleInstanceLock())app.exit()
app.on('second-instance',(_,args)=>receive(args))
receive(process.argv)
function forgetCapture(id:string){
  active.delete(id)
  if(streamCapture===id){
    streamCapture=undefined
    audioAccess='unknown'
  }
}
function stop(id:string){
  const close=active.get(id)
  if(!close)return
  forgetCapture(id)
  close()
  diagnostics.log('capture','stopped')
}
function cancelScreen(){
  ++screenRequest
  choices=[]
  source=undefined
}
function endScreen(){
  screenGranted=false
  sharedWindow=undefined
  if(streamCapture)stop(streamCapture)
}
function release(){
  download?.abort()
  inCall=false
  if(installer && !installing) {
    void rm(installer.folder,{recursive:true,force:true}).catch(()=>{})
    installer=undefined
  }
  endScreen()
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
      const message=error instanceof Error ? error.message : 'Request failed.'
      diagnostics.log(name+' failed',message)
      return {ok:false,error:message}
    }
  })
}
function copyInvite(link:string){
  if(typeof link!=='string') throw Error('Invalid invitation.')
  const code=parseInvite(link,inviteOrigin)
  if(link!==link.trim() || link===code || link.includes('?')) {
    throw Error('Invalid invitation.')
  }
  clipboard.writeText(link)
}
async function startCapture(id:string,target:string){
  const canShareSound=testMode ? !!testWindow && screenGranted :
    platform==='macos' || (platform==='windows' && screenGranted)
  if(target==='system' && !canShareSound) {
    throw Error('Stream sound is unavailable on this computer.')
  }
  if(typeof id!=='string'||typeof target!=='string'||!/^[a-z0-9-]{1,48}$/.test(id)||
     (target!=='system' && !/^[0-9]{1,20}$/.test(target))||active.has(id)) throw Error('Invalid capture request')
  if(target==='system' && streamCapture) throw Error('Stream sound is already active.')
  if(target==='system' && tabSound){
    diagnostics.log('capture','waiting for browser tab')
    let received=false
    const close=startTabAudio(bytes=>{
      if(!received){
        received=true
        diagnostics.log('capture','browser tab connected')
      }
      if(active.get(id)===close&&!win.isDestroyed())win.webContents.send('samples',id,bytes)
    },message=>{
      if(active.get(id)!==close)return
      forgetCapture(id)
      diagnostics.log('capture failed',message)
      if(!win.isDestroyed())win.webContents.send('failure',id,message)
    },url=>shell.openExternal(url),event=>diagnostics.log('capture',event))
    active.set(id,close)
    streamCapture=id
    return
  }
  const executable=endpointTest ? join(root,'.tools','test-capture.exe') : helper
  const systemSource=processLoopback ? 'Windows process loopback excluding Roomtone' : 'system audio'
  diagnostics.log('capture',target==='system' ? systemSource : 'application audio')
  const child=spawn(executable,['capture',target,String(process.pid)],{stdio:[process.platform==='win32'?'pipe':'ignore','pipe','pipe'],windowsHide:true})
  const close=()=>{
    if(process.platform==='win32')child.stdin?.end()
    else child.kill('SIGTERM')
    const timer=setTimeout(()=>child.kill('SIGKILL'),1500)
    child.once('exit',()=>clearTimeout(timer))
  }
  active.set(id,close)
  if(target==='system')streamCapture=id
  let detail=''
  child.stderr?.on('data',data=>{detail=(detail+data.toString()).slice(-400)})
  child.stdout?.on('data',(data:Buffer)=>{
    if(active.get(id)!==close || win.isDestroyed())return
    if(platform==='macos' && target==='system')audioAccess='granted'
    win.webContents.send('samples',id,Uint8Array.from(data).buffer)
  })
  child.once('error',error=>{detail=error.message})
  child.once('close',()=>{
    if(active.get(id)!==close)return
    forgetCapture(id)
    const message=captureError(detail.trim())
    if(platform==='macos' && target==='system' && message.includes('Privacy & Security → Screen & System Audio Recording'))audioAccess='denied'
    diagnostics.log('capture failed',message)
    if(!win.isDestroyed())win.webContents.send('failure',id,message)
  })
}
async function seek(...args:unknown[]){
  const [direction]=args
  if(args.length!==1 || (direction!=='backward' && direction!=='forward')) throw Error('Invalid seek direction.')
  if(platform!=='macos' && platform!=='windows')return 'unavailable'
  if(testMode)return 'sent'
  const target=sharedWindow
  if(!target || !target.name || win.isFocused())return 'unavailable'
  try {
    // A window can stay open while its active tab changes. Keep titles private.
    const windows=await desktopCapturer.getSources({types:['window'],thumbnailSize:{width:0,height:0}})
    if(target!==sharedWindow || win.isFocused() || !windows.some(item=>item.id===target.id && item.name===target.name)){
      return 'unavailable'
    }
    const {stdout}=await promisify(execFile)(helper,['seek',direction,target.handle],{timeout:3000,windowsHide:true})
    return stdout.trim()==='sent'?'sent':'unavailable'
  } catch {
    diagnostics.log('seek','helper unavailable')
    return 'unavailable'
  }
}
async function playbackCommand(command:'playback-access'|'play-pause', args:unknown[]){
  if(args.length)throw Error('Playback commands take no arguments.')
  const expected=command==='playback-access'?'ready':'toggle'
  if(testMode)return expected
  const started=performance.now()
  const log=(status:string)=>{
    diagnostics.log(command,status+' after '+Math.round(performance.now()-started)+' ms')
    console.info('[roomtone:playback]',process.platform,command,status)
  }
  const timeout=platform==='windows' && command==='playback-access'?12000:3000
  const target=sharedWindow
  const result=await promisify(execFile)(helper,[command],{timeout,windowsHide:true})
    .catch(error=>{
      const detail=String(error.stderr)
      if(process.platform==='darwin' && detail.includes('Accessibility')){
        playbackDenied=true
        log('accessibility-required')
        const name=app.isPackaged?app.name:'Electron.app'
        throw Error('Allow '+name+' in System Settings → Privacy & Security → Accessibility, then retry from the playback shield.')
      }
      if(detail.includes('No active player')){
        // Chrome may have a focused video without a Windows media session.
        // A seek-only grant must never authorize the global Play/Pause command.
        if(command==='playback-access' && platform==='windows' && target && target===sharedWindow &&
          target.name.endsWith(' - Google Chrome')){
          log('seek-only')
          return {stdout:'seek-only',stderr:''}
        }
        log('no-active-player')
        throw Error('Start a video in a supported player, then retry from the playback shield.')
      }
      if(error.killed){
        log('timeout')
        logLoad()
        throw Error('Playback control timed out. Use the shield on your share to retry.')
      }
      log(error.code==='ENOENT'?'missing-helper':'failed')
      throw Error('Unable to use playback control. Check the Roomtone helper and try again.')
    })
  if(result.stdout.trim()==='seek-only' && command==='playback-access')return 'seek-only'
  if(result.stdout.trim()!==expected){
    log('unexpected-response')
    throw Error('Playback control was not confirmed.')
  }
  if(command==='playback-access')playbackDenied=false
  log(command==='play-pause'?'sent; player state unknown':expected)
  return expected
}
app.whenReady().then(async()=>{
  diagnostics=createDiagnostics(app.getPath('userData'))
  // A development launcher can supply Electron's own version as the app version.
  void logStartup(diagnostics.log,appVersion)
  if(platform==='windows') app.getAppMetrics()
  if(app.isPackaged && !debugBuild) {
    const registered=app.setAsDefaultProtocolClient('roomtone')
    diagnostics.log('invitation protocol',registered?'registered':'registration failed')
  }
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
    screenGranted=true
    const handle=/^window:([1-9]\d*):\d+$/.exec(selected.id)?.[1]
    sharedWindow=handle ? {id:selected.id,name:selected.name,handle} : undefined
    diagnostics.log('share',selected.id.startsWith('screen:')?'display':'window')
    cb({video:selected})
  })
  handle('copy-invite',copyInvite)
  handle('copy-logs',()=>diagnostics.copy())
  handle('export-logs',(...args:unknown[])=>{
    if(args.length)throw Error('Export logs takes no arguments.')
    diagnostics.exportFile(app.getPath('downloads'))
  })
  handle('log-event',(event:string,detail:string)=>{
    if(!['error','connection','source'].includes(event) || typeof detail!=='string') throw Error('Invalid diagnostic event')
    diagnostics.log(event,detail)
    if(platform==='windows' && event==='source' && ['tab audio stalled','share track ended','mic track ended'].includes(detail)) logLoad()
  })
  handle('request-access',kind=>requestAccess(kind,testMode))
  handle('request-screen-access',()=>requestScreenAccess(testMode))
  handle('permission-status',async(...args:unknown[])=>{
    if(args.length)throw Error('Permission checks take no arguments.')
    const states=mediaPermissions(testMode)
    if(platform==='macos' && !testMode){
      states.audio=audioAccess
      // Check the process that actually sends keys, without triggering a prompt.
      const result=await promisify(execFile)(helper,['playback-status'],{timeout:3000}).catch(()=>undefined)
      const status=result?.stdout.trim()
      if(status==='granted')playbackDenied=false
      if(status==='granted' || status==='not-determined')states.accessibility=playbackDenied?'denied':status
    }
    return states
  })
  handle('open-settings',kind=>openSettings(kind,testMode))
  handle('initial-invite',()=>invite)
  handle('open-update',()=>{
    if(inCall || !offer || (updateTarget!=='store' && updateTarget!=='manual'))throw Error('Update unavailable.')
    return shell.openExternal(updateTarget==='store' ? 'ms-windows-store://pdp/?ProductId=9NM80ZZLF9TB' : downloadUrl)
  })
  handle('download-update',async()=>{
    if(inCall || download || installing || installer || !offer || (updateTarget!=='mac' && updateTarget!=='win')){
      throw Error('Update unavailable.')
    }
    const version=offer.version
    const controller=download=new AbortController()
    const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(600_000)])
    try {
      const selected=await getInstaller(version,appVersion,updateTarget,process.arch,updatePublicKey,signal)
      installer=await downloadInstaller(app.getPath('temp'),selected,signal,percent=>{
        if(!win.isDestroyed())win.webContents.send('update-progress',percent)
      })
      diagnostics.log('update','verified v'+version)
    } catch {
      if(controller.signal.aborted)throw Error('Update canceled.')
      throw Error('Could not download or verify the update. Try again.')
    } finally {download=undefined}
  })
  handle('cancel-update',()=>{
    download?.abort()
    if(installer && !installing){
      const folder=installer.folder
      installer=undefined
      return rm(folder,{recursive:true,force:true})
    }
  })
  handle('install-update',async()=>{
    if(!installer || installing || inCall)throw Error('Finish the call before installing an update.')
    installing=true
    try {
      await verifyInstaller(installer.path,installer.file)
      if(await shell.openPath(installer.path))throw Error('Unable to open the installer.')
      app.quit()
    } catch {
      installing=false
      throw Error('Could not verify or open the installer. Download it again.')
    }
  })
  handle('call-ended',()=>{inCall=false})
  handle('playback-access',(...args:unknown[])=>playbackCommand('playback-access',args))
  handle('play-pause',(...args:unknown[])=>playbackCommand('play-pause',args))
  handle('seek',seek)
  handle('rooms',async(route:string,data:Record<string,string>)=>{
    if(!['rooms','join','end','rotate','version'].includes(route))throw Error('Invalid request')
    const headers:Record<string,string>={'content-type':'application/json'}
    if(route==='rooms'||route==='join'||route==='version')headers[versionHeader]=appVersion
    if((route==='rooms'||route==='join') && (installing || download))throw Error('Finish or cancel the update first.')
    const requestId=route==='version'?++policyRequest:undefined
    const response=await fetch(new URL('/'+route,base),{method:'POST',headers,body:JSON.stringify(data),redirect:'error',signal:AbortSignal.timeout(12000)})
      .catch(()=>{
        throw Error(inviteOrigin
          ? 'Room service network error. Check your internet connection and try again.'
          : 'Local room service network error. Start the coordinator or use the hosted room service.')
      })
    const body=await response.json()
    if(response.status===409 && isVersion(body?.minimumVersion)){
      const required=updateOffer(appVersion,body)
      if(required?.required){
        ++policyRequest
        offer=required
        win?.webContents.send('update-required',required)
        throw Error(`Roomtone v${body.minimumVersion} or later is required to create or join a room.`)
      }
    }
    if(!response.ok)throw Error(body.error||'Room service unavailable')
    if(route==='version'){
      if(requestId===policyRequest)offer=updateOffer(appVersion,body)
      return offer
    }
    diagnostics.log('room',route+' succeeded')
    if(route==='join' && data.transport==='p2p'){
      if(body.transport!=='p2p')throw Error('This room service needs an update for direct calls.')
      const signal=new URL('/signal',base)
      signal.protocol=base.protocol==='https:'?'wss:':'ws:'
      inCall=true
      return {...body,url:signal.href}
    }
    return body
  })
  handle('screens',async()=>{
    cancelScreen()
    const request=screenRequest
    const sources=await getScreens(testMode && !testWindow)
    if(request!==screenRequest) return []
    choices=testWindow ? sources.filter(s=>testDisplay && s.id.startsWith('screen:') ||
      s.id.startsWith('window:') && s.name.includes(testWindow)) : sources
    return choices.map(s=>({id:s.id,label:testWindow && s.id.startsWith('window:') ? testWindow : s.name,
      thumbnail:s.thumbnail.toDataURL()}))
  })
  handle('select-screen',(id:string)=>{
    source=choices.find(c=>c.id===id)
    choices=[]
    if(!source)throw Error('Choose a screen again.')
  })
  handle('cancel-screen',cancelScreen)
  handle('end-screen',endScreen)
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
    show:!backgroundTest,
    webPreferences:{preload:join(dist,'preload.cjs'),contextIsolation:true,nodeIntegration:false,sandbox:true,
    backgroundThrottling:!backgroundTest,
    disableHtmlFullscreenWindowResize:process.platform==='darwin',
    additionalArguments:['--invite-origin='+inviteOrigin,'--roomtone-version='+appVersion,
      ...(testWebOrigin?['--test-web-origin='+testWebOrigin]:[]),
      ...(debugBuild?['--roomtone-debug']:[]),...(testMode?['--roomtone-test']:[]),
      '--roomtone-update-target='+updateTarget,
      ...(tabSound?['--roomtone-tab-audio']:[])]}})
  win.webContents.setWindowOpenHandler(()=>({action:'deny'}))
  win.webContents.on('console-message',event=>{
    if(event.level==='error')diagnostics.log('renderer error',event.message)
  })
  win.webContents.on('render-process-gone',(_,details)=>diagnostics.log('renderer stopped',details.reason))
  pip=floatingPip(win,dist,page,backgroundTest)
  handle('pip-enable',(enabled:boolean)=>pip!.setEnabled(enabled))
  handle('pip-update',snapshot=>pip!.update(snapshot))
  if(process.platform==='darwin'){
    // Keep the native Space transition independent of Chromium's fullscreen lifecycle.
    let managed=false
    let requested=false
    let transitioning=false
    const updateFullscreen=()=>{
      if(!managed || transitioning || win.isDestroyed())return
      if(win.isFullScreen()===requested){
        if(!requested)managed=false
        return
      }
      transitioning=true
      win.setFullScreen(requested)
    }
    const completed=()=>{
      transitioning=false
      updateFullscreen()
    }
    win.on('enter-full-screen',completed)
    win.on('leave-full-screen',completed)
    win.webContents.on('enter-html-full-screen',()=>{
      if(backgroundTest && !win.isVisible())win.showInactive()
      // Keep a window that was already fullscreen in its original Space.
      if(!managed && win.isFullScreen())return
      managed=true
      requested=true
      updateFullscreen()
    })
    win.webContents.on('leave-html-full-screen',()=>{
      requested=false
      updateFullscreen()
    })
  }
  if(testMode || app.commandLine.hasSwitch('mute-audio')) win.webContents.setAudioMuted(true)
  win.webContents.on('will-navigate',event=>event.preventDefault())
  win.webContents.on('render-process-gone',release)
  win.webContents.on('did-start-navigation',release)
  win.on('closed',release)
  await win.loadURL(page)
  if(inactiveTest)win.showInactive()
})
app.on('before-quit',release)
app.on('window-all-closed',()=>app.quit())
