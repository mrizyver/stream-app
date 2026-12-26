import {useState} from 'react'
import {ChevronDown, ChevronUp, Settings, X} from 'lucide-react'
import {IconButton} from './controls'
import {DevicePermissionError} from './devices'

type Permission = 'camera' | 'microphone' | 'screen' | 'audio' | 'accessibility'
export type Problem = {message: string; permission?: Permission}

export function describeError(error: unknown, permission?: Permission): Problem {
  const message = (error instanceof Error ? error.message : String(error))
    .replace(/^Error invoking remote method '[^']+':\s*/, '')
    .replace(/^Error:\s*/, '')
  if (message.includes('Privacy & Security → Accessibility')) return {message, permission: 'accessibility'}
  return {message, permission: error instanceof DevicePermissionError ? error.permission : permission}
}

export function ErrorBar({errors, report}: {errors: Problem[]; report: (error: unknown) => void}) {
  const [expanded, setExpanded] = useState(false)
  const [hidden, setHidden] = useState(0)
  if (errors.length === hidden) return null
  const latest = errors[errors.length - 1]
  return <div className="errors">
    <div className="error-header">
      <span role="alert">{expanded ? 'Error history' : latest.message}</span>
      {latest.permission && (window.desktop.platform === 'darwin' || (window.desktop.platform === 'win32' &&
        ['camera', 'microphone'].includes(latest.permission))) &&
        <IconButton icon={Settings} label="Open Settings" onClick={() => window.desktop.openSettings(latest.permission!).catch(report)}/>}
      <IconButton icon={X} label="Dismiss" onClick={() => {setExpanded(false); setHidden(errors.length)}}/>
      <IconButton icon={expanded ? ChevronUp : ChevronDown} label={expanded ? 'Collapse' : 'Expand (' + errors.length + ')'}
        aria-expanded={expanded} aria-controls="error-history" onClick={() => setExpanded(!expanded)}/>
    </div>
    {expanded && <ol id="error-history" aria-label="Error history">
      {errors.map(({message}, index) => <li key={index}>{message}</li>)}
    </ol>}
  </div>
}
