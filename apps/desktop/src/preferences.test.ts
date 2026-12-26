import {describe, expect, it, vi} from 'vitest'
import {availableChoice, Preferences, preferencesKey, recentApp, remember} from './preferences'
import {cameraConstraints, selectedInput} from './devices'
import {defaultVideoSettings} from './quality'

function storage(initial = '{}') {
  let data = initial
  return {
    getItem: vi.fn(() => data),
    setItem: vi.fn((_key: string, value: string) => { data = value }),
  } as unknown as Storage
}

describe('local device history', () => {
  it('restores explicit choices and keeps disconnected devices in their original order', () => {
    const disk = storage()
    const prefs = new Preferences(disk)
    prefs.name = 'Alex'
    prefs.speakersMuted = true
    prefs.shareSound = false
    prefs.layout = 'Sidebar'
    prefs.choose('output', 'speakers')
    prefs.choose('output', 'headphones')
    prefs.choose('mic', 'usb')
    prefs.choose('camera', 'webcam')
    prefs.setGain('mic:usb', 0.3)
    const next = new Preferences(disk)
    expect(next.name).toBe('Alex')
    expect(next.speakersMuted).toBe(true)
    expect(next.shareSound).toBe(false)
    expect(next.layout).toBe('Sidebar')
    expect(next.gain('mic:usb')).toBe(0.3)
    expect(next.history.mic).toEqual(['usb'])
    expect(next.history.camera).toEqual(['webcam'])
    expect(availableChoice(next.history.output, ['speakers'], '')).toBe('speakers')
    expect(availableChoice(next.history.output, [], '')).toBe('')
    expect(availableChoice(next.history.output, ['headphones', 'speakers'], '')).toBe('headphones')
    expect(Object.keys(JSON.parse(disk.getItem(preferencesKey)!)).sort()).toEqual(['gains', 'history', 'layout', 'name', 'shareSound', 'speakersMuted', 'videoSettings'])
  })

  it('honors an explicit default and deduplicates history', () => {
    const choices = remember(remember(['headphones', 'speakers'], 'speakers'), '')
    expect(choices).toEqual(['', 'speakers', 'headphones'])
    expect(availableChoice(choices, ['headphones', 'speakers'], '')).toBe('')
  })

  it('selects only a device of the requested kind and falls back when unplugged', () => {
    const devices = [
      {kind: 'videoinput', deviceId: 'camera', label: 'Camera'},
      {kind: 'audioinput', deviceId: 'mic', label: 'Microphone'},
    ] as MediaDeviceInfo[]
    expect(selectedInput(devices, 'mic', ['camera', 'mic']).id).toBe('mic')
    expect(selectedInput(devices, 'mic', ['camera']).id).toBe('default')
  })

  it('matches apps by unique label rather than a reused process ID', () => {
    const apps = [{id: '12', label: 'Player'}, {id: '34', label: 'Player'}, {id: '55', label: 'Browser'}]
    expect(recentApp(['Player', 'Browser'], apps)).toBe('55')
    expect(recentApp(['', 'Browser'], apps)).toBe('')
  })

  it('handles damaged storage and rejects invalid gain values', () => {
    expect(new Preferences(storage('invalid')).history.output).toEqual([])
    const next = new Preferences(storage('{"gains":[["mic:usb",10]],"history":{"camera":[null,42,"cam"]}}'))
    expect(next.gain('mic:usb')).toBe(1)
    expect(next.history.camera).toEqual(['cam'])
  })

  it('bounds histories and gains, keeping recently used devices when an old choice is reused', () => {
    const disk = storage()
    const prefs = new Preferences(disk)
    for (let i = 0; i < 32; i++) {
      prefs.choose('mic', String(i))
      prefs.setGain('mic:' + i, 0.2)
    }
    prefs.choose('mic', '24')
    prefs.setGain('mic:0', 0.5)
    prefs.setGain('mic:32', 0.8)
    const restored = new Preferences(disk)
    expect(restored.history.mic).toEqual(['24', '31', '30', '29', '28', '27', '26', '25'])
    expect(restored.gain('mic:0')).toBe(0.5)
    expect(restored.gain('mic:1')).toBe(1)
    expect(restored.gain('mic:32')).toBe(0.8)
  })

  it('keeps in-memory settings when storage is disabled and ignores unknown saved layouts', () => {
    const disk = storage('{"layout":"broken","speakersMuted":"true","history":{"mic":["usb","usb","backup"]}}')
    const prefs = new Preferences(disk)
    expect(prefs.layout).toBe('Auto')
    expect(prefs.speakersMuted).toBe(false)
    expect(prefs.history.mic).toEqual(['usb', 'backup'])
    vi.mocked(disk.setItem).mockImplementation(() => { throw Error('Storage disabled') })
    prefs.choose('mic', 'new')
    expect(prefs.history.mic).toEqual(['new', 'usb', 'backup'])
  })
})

describe('video preferences', () => {
  it('restores camera and screen targets, frame rate and adaptive choice', () => {
    const disk = storage()
    const prefs = new Preferences(disk)
    prefs.videoSettings = {camera: 480, share: 720, fps: 24, adaptive: false}
    prefs.save()
    const restored = new Preferences(disk)
    expect(restored.videoSettings).toEqual(prefs.videoSettings)
    expect(cameraConstraints(restored.videoSettings)).toEqual({
      width: {ideal: 854}, height: {ideal: 480}, frameRate: {ideal: 24, max: 24},
    })
  })

  it('defaults legacy settings and ignores invalid values independently', () => {
    expect(new Preferences(storage()).videoSettings).toEqual(defaultVideoSettings)
    const disk = storage('{"videoSettings":{"camera":1080,"share":480,"fps":"60","adaptive":0}}')
    expect(new Preferences(disk).videoSettings).toEqual({...defaultVideoSettings, share: 480})
  })
})
