import {useEffect, useRef, useState} from 'react'

export function useFullscreenControls(fullscreen: boolean) {
  const [controlsVisible, setControlsVisible] = useState(false)
  const idle = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  function showControls() {
    setControlsVisible(true)
    clearTimeout(idle.current)
    idle.current = setTimeout(() => setControlsVisible(false), 3000)
  }
  useEffect(() => {
    if (!fullscreen) setControlsVisible(false)
    return () => clearTimeout(idle.current)
  }, [fullscreen])
  return {controlsVisible, showControls}
}
