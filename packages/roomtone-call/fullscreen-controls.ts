import {useCallback, useEffect, useRef, useState} from 'react'

export function useFullscreenControls(fullscreen: boolean) {
  const [controlsVisible, setControlsVisible] = useState(false)
  const idle = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const showControls = useCallback(() => {
    setControlsVisible(true)
    clearTimeout(idle.current)
    idle.current = setTimeout(() => setControlsVisible(false), 3000)
  }, [])
  useEffect(() => {
    if (fullscreen) showControls()
    else setControlsVisible(false)
    return () => clearTimeout(idle.current)
  }, [fullscreen, showControls])
  return {controlsVisible, showControls}
}
