import type {Device} from './contracts'
import {validPipBox, type PipBox} from './pip-position'
import {cameraHeights, defaultVideoSettings, frameRates, shareHeights} from './quality'

export const preferencesKey = 'roomtone.preferences.v1'
const limit = 8
export const layouts = ['Auto', 'Grid', 'Sidebar', 'Spotlight'] as const
export type Layout = typeof layouts[number]
type Choice = 'mic' | 'camera' | 'output' | 'app' | 'screen'
const choices: Choice[] = ['mic', 'camera', 'output', 'app', 'screen']

export function remember(history: string[], id: string) {
  return [id, ...history.filter(value => value !== id)].slice(0, limit)
}

// A fallback is temporary. Only explicit choices change the order of the history.
export function availableChoice(history: string[], ids: string[], fallback: string) {
  return history.find(id => id === fallback || ids.includes(id)) ?? fallback
}

export function recentApp(history: string[], apps: Device[]) {
  // Process IDs change on restart. Never guess between two identically named apps.
  for (const label of history) {
    if (!label) return ''
    const matches = apps.filter(app => app.label === label)
    if (matches.length === 1) return matches[0].id
  }
  return ''
}

export class Preferences {
  name = ''
  layout: Layout = 'Auto'
  speakersMuted = false
  shareSound = true
  speakerPip?: PipBox
  videoSettings = {...defaultVideoSettings}
  readonly history: Record<Choice, string[]> = {
    mic: [], camera: [], output: [], app: [], screen: [],
  }
  private gains = new Map<string, number>()

  constructor(private storage: Storage = localStorage) {
    try {
      const saved = JSON.parse(storage.getItem(preferencesKey) ?? '{}')
      if (typeof saved.name === 'string') this.name = saved.name.slice(0, 64)
      if (layouts.includes(saved.layout)) this.layout = saved.layout
      this.speakersMuted = saved.speakersMuted === true
      this.shareSound = saved.shareSound !== false
      if (validPipBox(saved.speakerPip)) this.speakerPip = saved.speakerPip
      const video = saved.videoSettings
      if (cameraHeights.includes(video?.camera)) this.videoSettings.camera = video.camera
      if (shareHeights.includes(video?.share)) this.videoSettings.share = video.share
      if (frameRates.includes(video?.fps)) this.videoSettings.fps = video.fps
      if (typeof video?.adaptive === 'boolean') this.videoSettings.adaptive = video.adaptive
      for (const key of choices) {
        const values = saved.history?.[key]
        if (Array.isArray(values)) {
          this.history[key] = [...new Set<string>(values.filter(value =>
            typeof value === 'string' && value.length <= 512))].slice(0, limit)
        }
      }
      if (Array.isArray(saved.gains)) {
        for (const entry of saved.gains.slice(0, 32)) {
          if (Array.isArray(entry) && typeof entry[0] === 'string' && entry[0].length <= 512 &&
              Number.isFinite(entry[1]) && entry[1] >= 0 && entry[1] <= 1) {
            this.gains.set(entry[0], entry[1])
          }
        }
      }
    } catch {
      // A damaged or unavailable storage area must not prevent joining a call.
    }
  }

  choose(kind: Choice, id: string) {
    this.history[kind] = remember(this.history[kind], id)
    this.save()
  }

  gain(key: string) {
    return this.gains.get(key) ?? 1
  }

  setGain(key: string, value: number) {
    this.gains.delete(key)
    this.gains.set(key, value)
    if (this.gains.size > 32) this.gains.delete(this.gains.keys().next().value!)
    this.save()
  }

  save() {
    try {
      this.storage.setItem(preferencesKey, JSON.stringify({
        name: this.name, layout: this.layout, speakersMuted: this.speakersMuted, history: this.history, gains: [...this.gains],
        videoSettings: this.videoSettings, shareSound: this.shareSound, speakerPip: this.speakerPip,
      }))
    } catch {
      // Keep using the in-memory preferences when storage is disabled or full.
    }
  }
}
