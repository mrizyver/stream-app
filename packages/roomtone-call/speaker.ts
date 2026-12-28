export const speakerInterval = 200
const minimumHold = 1600
export const initialSpeaker = {current: '', candidate: '', streak: 0, hold: 0}
type Speaker = typeof initialSpeaker

export function selectSpeaker(previous: Speaker, levels: Map<string, number>,
                              participants: ReadonlyMap<string, unknown>): Speaker {
  let loudest = ''
  let peak = 0
  for (const [id, volume] of levels) {
    if (volume > peak) {
      peak = volume
      loudest = id
    }
  }

  const {current} = previous
  if (!participants.has(current)) return loudest ? {...initialSpeaker, current: loudest, hold: minimumHold} : initialSpeaker
  const hold = Math.max(0, previous.hold - speakerInterval)
  const volume = levels.get(current) ?? 0
  if (!loudest || loudest === current || peak < volume * 1.3) {
    return {...initialSpeaker, current, hold}
  }

  // Keep the new speaker on screen through brief pauses in overlapping conversation.
  const streak = previous.candidate === loudest ? previous.streak + 1 : 1
  if (!hold && streak >= (volume ? 3 : 2)) return {...initialSpeaker, current: loudest, hold: minimumHold}
  return {current, candidate: loudest, streak, hold}
}
