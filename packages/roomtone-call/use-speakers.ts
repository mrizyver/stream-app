import {useEffect, useState} from 'react'
import {level} from './playback'
import {initialSpeaker, selectSpeaker, speakerInterval} from './speaker'

type SpeakerSources = {
  participants: ReadonlyMap<string, unknown>
  incoming: ReadonlyMap<string, {
    key: string
    source: {kind: string}
    muted: boolean
    playback?: {meter: AnalyserNode}
  }>
}

export function useSpeakers(call: SpeakerSources, enabled = true) {
  const [active, setActive] = useState<string[]>([])
  const [last, setLast] = useState('')
  useEffect(() => {
    if (!enabled) return
    let speaker = initialSpeaker
    const timer = setInterval(() => {
      const levels = new Map<string, number>()
      for (const item of call.incoming.values()) {
        if (item.source.kind !== 'mic' || item.muted || !item.playback) continue
        const id = item.key.split('/')[0]
        const volume = level(item.playback.meter)
        if (volume > 0.02) levels.set(id, Math.max(levels.get(id) ?? 0, volume))
      }
      const ids = [...levels.keys()]
      setActive(previous => previous.join('/') === ids.join('/') ? previous : ids)
      speaker = selectSpeaker(speaker, levels, call.participants)
      setLast(speaker.current)
    }, speakerInterval)
    return () => clearInterval(timer)
  }, [call, enabled])
  return {active, last}
}
