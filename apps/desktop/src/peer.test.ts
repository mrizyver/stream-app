import {afterEach, expect, it, vi} from 'vitest'
import {Peer, type Publication} from './peer'
import {defaultVideoSettings} from './quality'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('keeps negotiated device senders independent and reserves separate slots for screen media', async () => {
  vi.useFakeTimers()
  const slots: {sender: {replaceTrack: ReturnType<typeof vi.fn>}; mid: string}[] = []
  const removeTrack = vi.fn()
  vi.stubGlobal('RTCPeerConnection', class {
    addTransceiver() {
      const sender = {
        replaceTrack: vi.fn().mockResolvedValue(undefined),
        getParameters: () => ({encodings: [{}]}),
        setParameters: vi.fn().mockResolvedValue(undefined),
      }
      const slot = {sender, mid: String(slots.length)}
      slots.push(slot)
      return slot
    }
    getTransceivers() { return slots }
    removeTrack = removeTrack
    close() {}
  })
  vi.stubGlobal('MediaStream', class {
    addTrack() {}
    removeTrack() {}
    getTracks() { return [] }
  })
  const fail = vi.fn()
  const peer = new Peer({identity: 'one', name: 'Alex'}, false, true, () => defaultVideoSettings,
    vi.fn(), vi.fn(), fail)
  const publication = (kind: 'camera' | 'mic' | 'system' | 'share'): Publication => ({
    source: {kind, id: kind, label: kind},
    track: {kind: kind === 'mic' || kind === 'system' ? 'audio' : 'video',
      getSettings: () => ({}), enabled: true} as MediaStreamTrack,
    muted: false,
  })
  try {
    const mic = publication('mic')
    const camera = publication('camera')
    await peer.publish(publication('share'))
    await peer.publish(publication('system'))
    await peer.publish(mic)
    await peer.publish(camera)
    peer.remove(camera)
    const replacement = publication('camera')
    await peer.publish(replacement)
    mic.track.enabled = false
    await peer.refresh()
    mic.track.enabled = true
    await peer.refresh()
    expect(slots).toHaveLength(4)
    expect(slots[0].sender.replaceTrack.mock.calls).toEqual([[camera.track], [null], [replacement.track]])
    expect(slots[1].sender.replaceTrack).toHaveBeenCalledExactlyOnceWith(mic.track)
    expect(removeTrack).not.toHaveBeenCalled()
    expect(fail).not.toHaveBeenCalled()
  } finally {
    peer.close()
  }
})
