import {useCallback, useEffect, useRef, useState} from 'react'
import {Check, RefreshCw, X} from 'lucide-react'
import {supportsStreamAudio, type Screen} from './contracts'
import {IconButton} from './controls'
import {usePermissions} from './permissions-context'
import type {Problem} from './errors'
import {availableChoice} from './preferences'
import type {Call} from './session'
import './share-picker.css'

export function SharePicker({call, onClose, report}: {
  call: Call
  onClose: () => void
  report: (error: unknown, permission?: Problem['permission']) => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const {ask} = usePermissions()
  const request = useRef(0)
  const [screens, setScreens] = useState<Screen[]>([])
  const [screenId, setScreenId] = useState('')
  const [loading, setLoading] = useState(true)
  const [starting, setStarting] = useState(false)
  const [allowPlayback, setAllowPlayback] = useState(true)
  const {preferences} = call
  const supportsSound = supportsStreamAudio(window.desktop)
  const [shareSound, setShareSound] = useState(supportsSound && preferences.shareSound)
  const selected = screens.find(screen => screen.id === screenId)

  const refresh = useCallback(async () => {
    const current = ++request.current
    setLoading(true)
    try {
      const sources = await window.desktop.screens()
      if (current !== request.current) return
      const ids = sources.map(screen => screen.id)
      setScreens(sources)
      setScreenId(previous => ids.includes(previous) ? previous : availableChoice(preferences.history.screen, ids, ''))
      setLoading(false)
    } catch (error) {
      if (current !== request.current) return
      report(error, 'screen')
      onClose()
    }
  }, [onClose, preferences, report])

  useEffect(() => {
    const element = dialog.current!
    element.showModal()
    void refresh()
    return () => {
      ++request.current
      element.close()
      void window.desktop.cancelScreen().catch(report)
    }
  }, [refresh, report])

  async function start() {
    if (!selected || loading || starting) return
    const current = request.current
    setStarting(true)
    try {
      const withSound = shareSound && await ask('audio')
      if (current !== request.current) return
      await call.add('share', selected, undefined, allowPlayback, withSound)
      if (current !== request.current) return
      if (supportsSound) {
        preferences.shareSound = shareSound
        preferences.save()
      }
      if (selected.id.startsWith('screen:')) preferences.choose('screen', selected.id)
    } catch (error) {
      if (current !== request.current) return
      report(error, 'screen')
    }
    onClose()
  }

  return <dialog className="share-picker" ref={dialog} aria-labelledby="share-title" onCancel={event => {
    event.preventDefault()
    if (!starting) onClose()
  }}>
    <div className="share-heading">
      <h2 id="share-title">Share screen</h2>
      <IconButton icon={RefreshCw} label="Refresh sources" tip="Refresh" disabled={loading || starting} onClick={refresh}/>
      <IconButton icon={X} label="Cancel" disabled={starting} onClick={onClose}/>
    </div>
    <div className="share-grid" role="radiogroup" aria-label="Screen or window" aria-busy={loading}>
      {screens.map(screen => <label key={screen.id} title={screen.label}>
        <input type="radio" name="screen" checked={screen.id === screenId} disabled={loading || starting}
          onChange={() => setScreenId(screen.id)}/>
        <img src={screen.thumbnail} alt=""/>
        <span>{screen.label}</span>
        {screen.id === screenId && <Check size={18} aria-hidden="true"/>}
      </label>)}
      {!screens.length && <p role="status">{loading ? 'Finding screens and windows…' : 'No screens or windows found.'}</p>}
    </div>
    <div className="share-footer">
      <div className="share-options">
        <label className="playback-consent">
          <input type="checkbox" aria-label="Share sound" checked={shareSound} disabled={starting || !supportsSound}
            onChange={event => setShareSound(event.target.checked)}/>
          <span>Share sound
            {window.desktop.tabAudio && <small>Choose the playing tab in Chrome or Edge after sharing starts.</small>}
            {window.desktop.platform === 'win32' && !window.desktop.tabAudio &&
              <small>Shares all system sound except this call.</small>}
            {!supportsSound && <small>Unavailable on this computer</small>}
          </span>
        </label>
        {call.supportsPlayback && <label className="playback-consent">
          <input type="checkbox" checked={allowPlayback} disabled={starting} onChange={event => setAllowPlayback(event.target.checked)}/>
          <span>Allow viewers to play or pause{call.supportsSeeking && selected?.id.startsWith('window:') && ' and seek'}
            <small>{window.desktop.platform === 'darwin' ? 'macOS' : 'Your system'} may control another active player.
              {call.supportsSeeking && selected?.id.startsWith('window:') && ' Seeking needs a focused Chrome video.'}</small>
          </span>
        </label>}
      </div>
      <button type="button" className="primary" disabled={!selected || loading || starting} onClick={start}>
        {starting ? 'Starting…' : 'Start sharing'}
      </button>
    </div>
  </dialog>
}
