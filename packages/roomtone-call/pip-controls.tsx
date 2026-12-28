import {useRef, type PointerEvent} from 'react'
import {MoveDiagonal2, X} from 'lucide-react'
import {IconButton} from './controls'
import {pipRatio, resizePip, type PipBox} from './pip-position'

// Screen coordinates keep the grip stable while the floating window itself moves.
export function usePipDrag(position: () => PipBox, update: (box: PipBox) => void, save?: () => void) {
  const drag = useRef<{id: number; x: number; y: number; start: PipBox; resize: boolean; moved: boolean} | null>(null)
  function onPointerDown(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || drag.current) return
    const target = event.target as Element
    const resize = !!target.closest('.speaker-resize')
    if (!resize && target.closest('button, .audio-menu')) return
    drag.current = {id: event.pointerId, x: event.screenX, y: event.screenY, start: position(), resize, moved: false}
    event.currentTarget.setPointerCapture(event.pointerId)
  }
  function onPointerMove(event: PointerEvent<HTMLDivElement>) {
    const active = drag.current
    if (!active || active.id !== event.pointerId) return
    const dx = event.screenX - active.x
    const dy = event.screenY - active.y
    if (!active.moved && Math.abs(dx) + Math.abs(dy) < 3) return
    active.moved = true
    const {start} = active
    update(active.resize ? resizePip(start, Math.abs(dx) > Math.abs(dy * pipRatio) ? -dx : -dy * pipRatio)
      : {...start, left: start.left + dx, top: start.top + dy})
  }
  function onPointerUp(event: PointerEvent<HTMLDivElement>) {
    const active = drag.current
    if (!active || active.id !== event.pointerId) return
    if (active.resize && !active.moved) update(resizePip(active.start))
  }
  function onLostPointerCapture(event: PointerEvent<HTMLDivElement>) {
    if (drag.current?.id !== event.pointerId) return
    drag.current = null
    save?.()
  }
  return {onPointerDown, onPointerMove, onPointerUp, onLostPointerCapture}
}

export function PipButtons({resize, close}: {resize: () => void; close: () => void}) {
  return <>
    <IconButton className="speaker-resize" icon={MoveDiagonal2} label="Resize speaker" tip="Resize"
      aria-description="Click to change size or drag the corner."
      onClick={event => { if (!event.detail) resize() }}/>
    <IconButton className="pip-close" icon={X} label="Close picture-in-picture" tip="Close" onClick={close}/>
  </>
}
