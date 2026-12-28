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

// Require two CPU-limited samples to reduce encoding work and six healthy
// samples to restore it. A single slow frame shouldn't change the plan.
export function encoderLoad(previous: {reduced: boolean; samples: number}, limited: boolean) {
  if (previous.reduced === limited) return {reduced: limited, samples: 0}
  const samples = previous.samples + 1
  if (samples >= (limited ? 2 : 6)) return {reduced: limited, samples: 0}
  return {reduced: previous.reduced, samples}
}

export function screenConstraints({share, fps}: VideoSettings): MediaTrackConstraints {
  const width = Math.round(share * 16 / 9)
  return {
    width: {ideal: width, max: width}, height: {ideal: share, max: share},
    frameRate: {ideal: fps, max: fps},
  }
}

export function bitrate(height: number, fps: number, screen: boolean) {
  if (height < 480) return screen ? 96_000 : 64_000
  const baseline = screen
    ? height === 1080 ? 5_000_000 : height === 720 ? 2_000_000 : 900_000
    : height === 720 ? 1_700_000 : 500_000
  return Math.round(baseline * fps / 30)
}

export type BandwidthState = {estimate: number; constrained: number; recovery: number; limitedRecovery?: number}

// Keep both feeds moving down to their minimums. Only then sacrifice a
// camera to protect the screen. Respect user limits even during recovery.
function levels(settings: VideoSettings, sharing: boolean, cameras: boolean,
                audioTracks: number, cpuLimited: boolean) {
  const reduce = settings.adaptive && cpuLimited
  const fps = reduce ? 15 : settings.fps
  const camera = cameras ? (reduce ? 480 : settings.camera) : 0
  const share = sharing ? (reduce ? Math.min(720, settings.share) : settings.share) : 0
  const audio = Math.max(300_000, audioTracks * 160_000)
  const result: {plan: VideoPlan; required: number}[] = []
  function add(camera: number, share: number, fps: number, reserve = audio) {
    const required = reserve + (share ? bitrate(share, fps, true) : 0) +
      (camera ? bitrate(camera, fps, false) : 0)
    if (result.at(-1)?.required === required) return
    result.push({plan: {camera, share, fps: camera || share ? fps : 0}, required})
  }
  const small = cameras ? 480 : 0
  add(camera, share, fps)
  add(small, share, fps)
  add(small, share, Math.min(fps, 24))
  add(small, Math.min(share, 720), Math.min(fps, 24))
  add(small, Math.min(share, 720), 15)
  add(small, Math.min(share, 480), 15)
  if (sharing) add(0, Math.min(share, 480), 15)
  // An audio-only sender can leave the estimate stuck at the audio rate.
  // Keep a small moving picture on a marginal link to let WebRTC probe,
  // using the actual audio caps plus overhead instead of the normal reserve.
  const minimumAudio = Math.max(128_000, audioTracks * 96_000)
  // A 5 fps screen can miss an entire short visual cue. Keep the
  // presentation moving at 15 fps while holding the same bitrate cap.
  add(cameras ? 180 : 0, sharing ? 240 : 0, sharing ? 15 : 5, minimumAudio)
  if (sharing && cameras) add(0, 240, 15, minimumAudio)
  add(0, 0, 0)
  return result
}

// Allocate independently for each viewer. The last tier keeps audio alive.
export function planVideo(settings: VideoSettings, sharing: boolean, cameras: boolean,
                          audioTracks: number, available: number, cpuLimited = false): VideoPlan {
  const tiers = levels(settings, sharing, cameras, audioTracks, cpuLimited)
  if (!settings.adaptive || !Number.isFinite(available)) return tiers[0].plan
  return (tiers.find(tier => tier.required <= available) ?? tiers.at(-1)!).plan
}

export function updateBandwidth(previous: BandwidthState, settings: VideoSettings, sharing: boolean,
                                cameras: boolean, audioTracks: number, available: number,
                                limited: boolean, cpuLimited: boolean, filmTab = false): BandwidthState {
  const {estimate} = previous
  const hold = {estimate, constrained: 0, recovery: 0}
  if (!settings.adaptive) return hold
  const tiers = levels(settings, sharing, cameras, audioTracks, cpuLimited)
  const index = tiers.findIndex(tier => tier.required <= estimate)
  const current = index < 0 ? tiers.length - 1 : index
  // A browser can stop reporting an estimate after all video stops.
  // Retry the lowest tier after 20 seconds to generate fresh feedback.
  if (!Number.isFinite(available)) {
    if (current !== tiers.length - 1 || (!cameras && !sharing) || limited) return hold
    if (previous.recovery < 9) return {...hold, recovery: previous.recovery + 1}
    return {...hold, estimate: tiers[current - 1].required}
  }
  // A quiet camera can leave the estimate near the audio rate. Keep a
  // small moving picture on a healthy link so WebRTC can probe continuously.
  if (cameras && !sharing && audioTracks <= 1 && !limited && available >= 96_000) {
    const minimum = tiers.at(-2)!.required
    available = Math.max(available, minimum)
    if (current === tiers.length - 1) return {...hold, estimate: minimum}
  }
  // An abrupt drop often causes the estimated rate to undershoot for
  // several samples. Keep both feeds at their smallest tier while the
  // measured rate can still carry their actual audio and video caps.
  if (sharing && cameras && audioTracks <= 2 && available >= 320_000) {
    const minimumPair = tiers.find(tier => tier.plan.camera === 180)!
    available = Math.max(available, minimumPair.required)
    if (!tiers[current].plan.share) {
      if (previous.recovery < 2) return {...hold, recovery: previous.recovery + 1}
      return {...hold, estimate: minimumPair.required}
    }
  }
  // Keep the smallest moving film through a small undershoot. The audio
  // reserve already includes overhead, and pausing the last video track
  // can leave it waiting several seconds for enough samples to restart.
  if (filmTab && sharing && tiers[current].plan.share && audioTracks <= 2) {
    const minimumFilm = tiers.at(-2)!.required
    if (available >= minimumFilm * .9) available = Math.max(available, minimumFilm)
  }
  // Chromium may report "none" while throttling. A single dip is common,
  // but an explicit bandwidth limitation warrants an immediate downgrade.
  if (current < tiers.length - 1 && available < tiers[current].required) {
    if (limited || previous.constrained >= 1) return {...hold, estimate: available}
    return {...hold, constrained: 1}
  }
  const next = tiers[current - 1]
  if (!next) return hold
  const probing = sharing && tiers[current].plan.share === 240 && available >= next.required * .9
  if (!probing && available < next.required * 1.15) return hold
  // Low-rate feeds can leave the estimate flat even after a link
  // recovers. Try one higher tier after twelve seconds of headroom.
  if (probing || (sharing && cameras && !tiers[current].plan.camera && next.plan.camera)) {
    if (previous.recovery < 5) return {...hold, recovery: previous.recovery + 1}
    return {...hold, estimate: next.required}
  }
  if (limited) {
    // At a low film cap Chromium can keep reporting "bandwidth" even when
    // the path has recovered. Require twice the normal observation period
    // before probing the next tier, and reset on any loss of headroom.
    if (!filmTab || !sharing || next.plan.share <= tiers[current].plan.share) return hold
    const limitedRecovery = (previous.limitedRecovery ?? 0) + 1
    return limitedRecovery < 6 ? {...hold, limitedRecovery} : {...hold, estimate: next.required}
  }
  // Three consecutive samples with spare capacity buy exactly one tier.
  if (previous.recovery < 2) return {...hold, recovery: previous.recovery + 1}
  return {...hold, estimate: next.required}
}

// A static desktop may legitimately send no frames. Look for repeated
// shortfalls during motion and allow a full minute of smooth delivery
// before increasing the load again.
export type ScreenLoad = {reduced: boolean; samples: ('smooth' | 'slow' | 'queued' | 'normal')[]}

export function screenLoad(previous: ScreenLoad, fraction: number, queueMs = 0): ScreenLoad {
  const sample = queueMs >= 80 ? 'queued' : fraction >= .8 ? 'smooth' : fraction < .7 ? 'slow' : 'normal'
  const samples = previous.samples.concat(sample).slice(previous.reduced ? -30 : -10)
  const reduced = previous.reduced
    ? samples.length < 30 || samples.some(value => value !== 'smooth')
    : samples.filter(value => value === 'queued').length >= 3 ||
      (samples.filter(value => value === 'smooth').length >= 3 && samples.filter(value => value === 'slow').length >= 3)
  return {reduced, samples: reduced === previous.reduced ? samples : []}
}
