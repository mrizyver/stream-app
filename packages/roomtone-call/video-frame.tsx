import {useEffect, useRef} from 'react'

type Video = {
  track: MediaStreamTrack
  video?: {attach(element: HTMLVideoElement): unknown; detach(element: HTMLVideoElement): unknown}
}

export function VideoFrame({track, video}: Video) {
  const ref = useRef<HTMLVideoElement>(null)
  useEffect(() => {
    const element = ref.current!
    if (video) {
      video.attach(element)
      return () => { video.detach(element) }
    }
    element.srcObject = new MediaStream([track])
    return () => { element.srcObject = null }
  }, [track, video])
  return <video ref={ref} autoPlay muted playsInline/>
}
