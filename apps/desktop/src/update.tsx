import {useEffect, useState} from 'react'
import {UpdateNotice} from '../../../packages/roomtone-call/lobby-update'
import type {UpdateOffer} from '../../../packages/roomtone-call/versions'

const desktop = window.desktop

export function DesktopUpdate({offer, busy, setBusy, dismiss}: {
  offer: UpdateOffer; busy: boolean; setBusy: (busy: boolean) => void; dismiss: () => void
}) {
  const [progress, setProgress] = useState<number>()
  const [ready, setReady] = useState(false)
  const [error, setError] = useState('')
  const [opening, setOpening] = useState(false)
  const direct = desktop.updateTarget === 'mac' || desktop.updateTarget === 'win'
  const store = desktop.updateTarget === 'store'
  useEffect(() => desktop.onUpdateProgress(setProgress), [])
  useEffect(() => () => { void desktop.cancelUpdate().catch(() => {}) }, [])

  async function act() {
    setError('')
    setBusy(true)
    try {
      if (!direct) await desktop.openUpdate()
      else if (ready) {
        setOpening(true)
        await desktop.installUpdate()
      } else {
        setProgress(0)
        await desktop.downloadUpdate()
        setReady(true)
      }
    } catch (reason) {
      if (!(reason instanceof Error && reason.message === 'Update canceled.')) {
        setError(reason instanceof Error ? reason.message : 'Could not update Roomtone. Try again.')
      }
      if (ready) {
        setReady(false)
        await desktop.cancelUpdate().catch(() => {})
      }
    } finally {
      setOpening(false)
      setProgress(undefined)
      setBusy(false)
    }
  }

  async function later() {
    if (ready || progress !== undefined) await desktop.cancelUpdate().catch(() => {})
    setReady(false)
    setError('')
    if (!offer.required) dismiss()
  }

  const action = store ? 'Open Microsoft Store' : !direct ? 'Get Roomtone v' + offer.version + ' or later'
    : !ready ? 'Download update' : desktop.updateTarget === 'mac' ? 'Quit and open DMG' : 'Quit and run installer'
  const instructions = store ? 'Select Update in Microsoft Store, approve the update and reopen Roomtone.'
    : desktop.platform === 'darwin'
      ? 'Open the DMG, drag Roomtone into Applications and choose Replace. Reopen Roomtone. If macOS can’t verify the developer, use Open Anyway in Privacy & Security for a trusted copy.'
      : desktop.platform === 'win32'
        ? 'Run the EXE, follow the setup prompts and reopen Roomtone. Windows may warn you about the unsigned installer.'
        : 'Download the package for your distribution, install it and reopen Roomtone.'
  return <UpdateNotice offer={offer}>
    {(offer.required || ready || store) && <small>{ready && 'Download verified. '}{instructions}</small>}
    {progress !== undefined && <progress aria-label="Downloading update" value={progress} max={100}/>}
    {error && <span role="alert">{error}</span>}
    <div className="row">
      {progress === undefined && <button type="button" className="primary" disabled={busy} onClick={() => void act()}>
        {action}
      </button>}
      {progress !== undefined && <button type="button" onClick={() => void later()}>Cancel download</button>}
      {progress === undefined && !opening && (!offer.required || ready) &&
        <button type="button" disabled={busy} onClick={() => void later()}>{offer.required ? 'Discard download' : 'Later'}</button>}
    </div>
  </UpdateNotice>
}
