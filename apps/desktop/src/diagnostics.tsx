import {useEffect, useRef, useState} from 'react'
import {Check, Copy, FileDown} from 'lucide-react'
import {IconButton} from './controls'

export function Diagnostics({report}: {report: (error: unknown) => void}) {
  const [status, setStatus] = useState('')
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])

  async function save(action: 'copy' | 'export') {
    clearTimeout(timer.current)
    setStatus('')
    try {
      if (action === 'copy') await window.desktop.copyLogs()
      else await window.desktop.exportLogs()
      setStatus(action === 'copy' ? 'Logs copied' : 'Saved to Downloads')
      timer.current = setTimeout(() => setStatus(''), 3000)
    } catch (error) {
      report(error)
    }
  }

  return <section className="row">
    <h3>Diagnostics</h3>
    <small role="status">{status}</small>
    <IconButton icon={status === 'Logs copied' ? Check : Copy} label="Copy logs" onClick={() => save('copy')}/>
    <IconButton icon={status === 'Saved to Downloads' ? Check : FileDown} label="Export logs" onClick={() => save('export')}/>
  </section>
}
