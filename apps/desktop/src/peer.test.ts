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

it('adopts the offered device slots after a simultaneous offer rolls back', async () => {
  vi.useFakeTimers()
  const slots = ['video', 'audio'].map((kind, index) => ({
    mid: String(index),
    direction: 'recvonly',
    receiver: {track: {kind}},
    sender: {
      replaceTrack: vi.fn().mockResolvedValue(undefined),
      getParameters: () => ({encodings: [{}]}),
      setParameters: vi.fn().mockResolvedValue(undefined),
    },
  }))
  const rollback = vi.fn()
  const answer = vi.fn()
  vi.stubGlobal('RTCPeerConnection', class {
    signalingState = 'have-local-offer'
    setLocalDescription(description: RTCSessionDescriptionInit) {
      if (description.type === 'rollback') rollback()
      if (description.type === 'answer') answer(slots.map(slot => slot.direction))
    }
    setRemoteDescription() {}
    getTransceivers() { return slots }
    createAnswer() { return {type: 'answer', sdp: 'v=0'} }
    close() {}
  })
  const fail = vi.fn()
  const peer = new Peer({identity: 'one', name: 'Alex'}, true, true, () => defaultVideoSettings,
    vi.fn(), vi.fn(), fail)
  try {
    peer.signal({description: {type: 'offer', sdp: 'v=0'}})
    await peer.refresh()
    expect(rollback).toHaveBeenCalledOnce()
    expect(answer).toHaveBeenCalledWith(['sendrecv', 'sendrecv'])
    for (const [index, kind] of ['camera', 'mic'].entries()) {
      const track = {kind: slots[index].receiver.track.kind, getSettings: () => ({}), enabled: true} as MediaStreamTrack
      await peer.publish({source: {id: kind, label: kind, kind: kind as 'camera' | 'mic'}, track, muted: false})
      expect(slots[index].sender.replaceTrack).toHaveBeenCalledExactlyOnceWith(track)
    }
    expect(fail).not.toHaveBeenCalled()
  } finally {
    peer.close()
  }
})
