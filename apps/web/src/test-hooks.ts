import {level} from '../../../packages/roomtone-call/playback'
import {defaultMix} from '../../../packages/roomtone-call/contracts'
import type {WebCall} from './call'

export function attach(call: WebCall) {
  Object.assign(window, {roomtoneTest: {
    call,
    probe: () => [...call.incoming.values()].flatMap(({key, source, playback, muted}) => {
      if (!playback) return []
      const mix = call.mixes.get(key) ?? defaultMix
      return [{key, owner: call.participants.get(key.split('/')[0])?.name, kind: source.kind, label: source.label, volume: mix.volume,
        muted: muted || mix.muted || call.speakersMuted, level: level(playback.meter), meter: playback.meter}]
    }),
  }})
}
