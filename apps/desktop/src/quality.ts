export type VideoSettings = {
  camera: 480 | 720
  share: 480 | 720 | 1080
  fps: 15 | 24 | 30 | 60
  adaptive: boolean
}

export const defaultVideoSettings: VideoSettings = {camera: 720, share: 1080, fps: 30, adaptive: true}

export const cameraHeights = [480, 720] as const
export const shareHeights = [480, 720, 1080] as const
export const frameRates = [15, 24, 30, 60] as const

export type VideoPlan = {camera: number; share: number; fps: number}

export function screenConstraints({share, fps}: VideoSettings): MediaTrackConstraints {
  const width = Math.round(share * 16 / 9)
  return {
    width: {ideal: width, max: width}, height: {ideal: share, max: share},
    frameRate: {ideal: fps, max: fps},
  }
}

export function bitrate(height: number, fps: number, screen: boolean) {
  const baseline = screen
    ? height === 1080 ? 5_000_000 : height === 720 ? 2_000_000 : 900_000
    : height === 720 ? 1_700_000 : 500_000
  return Math.round(baseline * fps / 30)
}

// Allocate independently for each viewer. Protect audio first, then the
// presentation. A slow viewer must never reduce another viewer's resolution.
export function planVideo(settings: VideoSettings, sharing: boolean, cameras: boolean,
                          audioTracks: number, available: number): VideoPlan {
  const {fps} = settings
  const full = {camera: cameras ? settings.camera : 0, share: sharing ? settings.share : 0, fps}
  if (!settings.adaptive || !Number.isFinite(available)) return full
  const budget = available - Math.max(300_000, audioTracks * 160_000)
  if (budget < 400_000) return {camera: 0, share: 0, fps: 0}
  let share = full.share
  let rate: number = fps
  if (sharing && bitrate(share, rate, true) > budget) {
    if (share === 1080) share = 720
    rate = Math.min(fps, 24)
    if (bitrate(share, rate, true) > budget) {
      share = 480
      rate = 15
    }
  }
  const remaining = budget - (share ? bitrate(share, rate, true) : 0)
  let camera = share && (share < settings.share || rate < fps) ? 0 : full.camera
  if (camera && bitrate(camera, rate, false) > remaining) camera = 480
  if (camera && bitrate(camera, rate, false) > remaining) camera = 0
  return {camera, share, fps: camera || share ? rate : 0}
}
