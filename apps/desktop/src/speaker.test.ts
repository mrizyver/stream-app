import {expect, it} from 'vitest'
import {initialSpeaker, selectSpeaker} from './speaker'

function room() {
  const participants = new Map(['alex', 'bea', 'chris', 'drew', 'eli'].map(id => [id, {}]))
  let state = initialSpeaker
  const sample = (levels: Record<string, number>) => {
    state = selectSpeaker(state, new Map(Object.entries(levels)), participants)
    return state.current
  }
  const settle = () => {
    for (let i = 0; i < 9; i++) expect(sample({alex: 0.1})).toBe('alex')
  }
  return {participants, sample, settle}
}

it('selects the first loudest speaker immediately and retains them through silence', () => {
  const {sample} = room()
  expect(sample({})).toBe('')
  expect(sample({alex: 0.1, bea: 0.2})).toBe('bea')
  expect(sample({})).toBe('bea')
  expect(sample({})).toBe('bea')
})

it('holds the speaker while five voices alternate in level', () => {
  const {sample} = room()
  expect(sample({alex: 0.2})).toBe('alex')
  for (let round = 0; round < 5; round++) {
    for (const louder of ['bea', 'chris', 'drew', 'eli', 'alex']) {
      expect(sample({alex: 0.1, bea: 0.09, chris: 0.08, drew: 0.09, eli: 0.1, [louder]: 0.15})).toBe('alex')
    }
  }
})

it('requires three consecutive samples at least 30% louder while the speaker is active', () => {
  const {sample, settle} = room()
  settle()
  for (let i = 0; i < 4; i++) expect(sample({alex: 0.1, bea: 0.129})).toBe('alex')
  expect(sample({alex: 0.1, bea: 0.13})).toBe('alex')
  expect(sample({alex: 0.1, bea: 0.13})).toBe('alex')
  expect(sample({alex: 0.1, bea: 0.13})).toBe('bea')
})

it('requires two consecutive samples when the current speaker is silent', () => {
  const {sample, settle} = room()
  settle()
  expect(sample({bea: 0.1})).toBe('alex')
  expect(sample({})).toBe('alex')
  expect(sample({bea: 0.1})).toBe('alex')
  expect(sample({bea: 0.1})).toBe('bea')
})

it('holds a new speaker for 1.6 seconds even if another voice takes over', () => {
  const {sample} = room()
  expect(sample({bea: 0.1})).toBe('bea')
  for (let i = 0; i < 7; i++) expect(sample({chris: 0.2})).toBe('bea')
  expect(sample({chris: 0.2})).toBe('chris')
})

it('immediately picks the loudest remaining speaker when the current one leaves', () => {
  const {sample, participants} = room()
  expect(sample({bea: 0.1})).toBe('bea')
  participants.delete('bea')
  participants.delete('alex')
  expect(sample({drew: 0.1, chris: 0.2})).toBe('chris')
  participants.delete('chris')
  expect(sample({})).toBe('')
})
