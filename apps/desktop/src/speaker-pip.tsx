import {useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode} from 'react'
import {MoveDiagonal2} from 'lucide-react'
import {IconButton} from './controls'
import './speaker-pip.css'

const ratio = 16 / 9
const margin = 16
type Box = {left: number; top: number; width: number}

function fit(stage: HTMLElement, box: Box) {
  const maxWidth = Math.min(480, stage.clientWidth - 2 * margin, (stage.clientHeight - 2 * margin) * ratio)
  const width = Math.min(maxWidth, Math.max(144, box.width))
  return {
    width,
    left: Math.max(margin, Math.min(box.left, stage.clientWidth - width - margin)),
    top: Math.max(margin, Math.min(box.top, stage.clientHeight - width / ratio - margin)),
  }
}

// Keep the opposite corner fixed when the upper-left grip moves.
function resize(box: Box, delta: number) {
  const width = Math.max(144, Math.min(480, box.width + delta))
  return {width, left: box.left + box.width - width, top: box.top + (box.width - width) / ratio}
}

export function SpeakerPip({name, children}: {name: string; children: ReactNode}) {
  const overlay = useRef<HTMLDivElement>(null)
  const [box, setBox] = useState<Box>()
  const drag = useRef<{id: number; x: number; y: number; box: Box; resizing: boolean} | null>(null)

  useLayoutEffect(() => {
    const stage = overlay.current!.parentElement!
    const observer = new ResizeObserver(() => setBox(previous => previous && fit(stage, previous)))
    observer.observe(stage)
    return () => observer.disconnect()
  }, [])

  // Anchor to the corner until the first interaction, including during native fullscreen animation.
  function position() {
    const stage = overlay.current!.parentElement!
    return box ?? fit(stage, {left: stage.clientWidth, top: stage.clientHeight, width: 240})
  }

  function start(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || drag.current) return
    if ((event.target as Element).closest('.tile-audio, .audio-menu, .pip-actions')) return
    const resizing = !!(event.target as Element).closest('.speaker-resize')
    drag.current = {id: event.pointerId, x: event.clientX, y: event.clientY, box: position(), resizing}
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  function move(event: PointerEvent<HTMLDivElement>) {
    const start = drag.current
    if (!start || start.id !== event.pointerId) return
    const dx = event.clientX - start.x
    const dy = event.clientY - start.y
    const next = start.resizing
      ? resize(start.box, Math.abs(dx) > Math.abs(dy * ratio) ? -dx : -dy * ratio)
      : {...start.box, left: start.box.left + dx, top: start.box.top + dy}
    setBox(fit(event.currentTarget.parentElement!, next))
  }

  function keyDown(event: KeyboardEvent<HTMLDivElement>) {
    if ((event.target as Element).closest('.audio-menu')) return
    const box = position()
    const movement: Record<string, [number, number]> = {
      ArrowLeft: [-16, 0], ArrowRight: [16, 0], ArrowUp: [0, -16], ArrowDown: [0, 16],
    }
    const direction = movement[event.key]
    let next: Box
    if (event.key === '+' || event.key === '=') next = resize(box, 24)
    else if (event.key === '-') next = resize(box, -24)
    else if (direction) next = {...box, left: box.left + direction[0], top: box.top + direction[1]}
    else return
    event.preventDefault()
    setBox(fit(event.currentTarget.parentElement!, next))
  }

  return <div ref={overlay} className="speaker-pip" style={box ?? {right: margin, bottom: margin, width: 240}} role="group" tabIndex={0}
    aria-label={'Speaker: ' + name} aria-description="Move with arrow keys. Resize with plus or minus."
    onPointerDown={start} onPointerMove={move} onLostPointerCapture={event => {
      if (drag.current?.id === event.pointerId) drag.current = null
    }} onKeyDown={keyDown}>
    {children}
    <IconButton className="speaker-resize" icon={MoveDiagonal2} label="Resize speaker" tip="Resize"
      aria-description="Drag the corner or use plus and minus."
      onClick={event => {
        const box = position()
        if (event.detail === 0) setBox(fit(overlay.current!.parentElement!, resize(box, box.width >= 480 ? 144 - box.width : 24)))
      }}/>
  </div>
}
