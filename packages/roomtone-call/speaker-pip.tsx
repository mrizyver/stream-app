import {useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode} from 'react'
import {PipButtons, usePipDrag} from './pip-controls'
import {fitPip, resizePip, type PipBox} from './pip-position'
import type {Preferences} from './preferences'
import './speaker-pip.css'

const margin = 16

function fit(stage: HTMLElement, box: PipBox) {
  return fitPip(box, {x: 0, y: 0, width: stage.clientWidth, height: stage.clientHeight}, margin)
}

export function SpeakerPip({name, children, preferences, close}: {
  name: string; children: ReactNode; preferences: Preferences; close: () => void
}) {
  const overlay = useRef<HTMLDivElement>(null)
  const [box, setBox] = useState(preferences.speakerPip)
  const changed = useRef(false)
  const stage = () => overlay.current!.parentElement!

  useLayoutEffect(() => {
    const parent = stage()
    // Fit the saved position to the current viewport, including the final
    // size after a fullscreen transition. Never persist an intermediate fit.
    const observer = new ResizeObserver(() => {
      if (preferences.speakerPip && parent.clientWidth && parent.clientHeight) {
        setBox(fit(parent, preferences.speakerPip))
      }
    })
    observer.observe(parent)
    return () => observer.disconnect()
  }, [preferences])

  function position() {
    const parent = stage()
    return box ?? fit(parent, {left: parent.clientWidth, top: parent.clientHeight, width: 240})
  }

  function save() {
    if (!changed.current) return
    preferences.save()
    changed.current = false
  }
  function update(next: PipBox) {
    const fitted = fit(stage(), next)
    preferences.speakerPip = fitted
    setBox(fitted)
    changed.current = true
  }
  const drag = usePipDrag(position, update, save)

  function keyDown(event: KeyboardEvent<HTMLDivElement>) {
    if ((event.target as Element).closest('.audio-menu')) return
    const box = position()
    const movement: Record<string, [number, number]> = {
      ArrowLeft: [-16, 0], ArrowRight: [16, 0], ArrowUp: [0, -16], ArrowDown: [0, 16],
    }
    const direction = movement[event.key]
    if (event.key === '+' || event.key === '=') update(resizePip(box, 24))
    else if (event.key === '-') update(resizePip(box, -24))
    else if (direction) update({...box, left: box.left + direction[0], top: box.top + direction[1]})
    else return
    event.preventDefault()
    save()
  }

  return <div ref={overlay} className="speaker-pip" style={box ?? {right: margin, bottom: margin, width: 240}}
    role="group" tabIndex={0} aria-label={'Speaker: ' + name} aria-description="Move with arrow keys. Resize with plus or minus."
    {...drag} onKeyDown={keyDown}>
    {children}
    <PipButtons close={close} resize={() => { update(resizePip(position())); save() }}/>
  </div>
}
