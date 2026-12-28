import {expect, it} from 'vitest'
import {defaultVideoSettings, encoderLoad, planVideo, screenConstraints, screenLoad, updateBandwidth, type ScreenLoad} from './quality'

it('reduces video under sustained encoder load and waits for recovery before restoring it', () => {
  let load = encoderLoad({reduced: false, samples: 0}, true)
  expect(load.reduced).toBe(false)
  load = encoderLoad(load, true)
  const plan = () => planVideo(defaultVideoSettings, true, true, 2, Infinity, load.reduced)
  expect(plan()).toEqual({camera: 480, share: 720, fps: 15})
  for (let i = 0; i < 5; i++) load = encoderLoad(load, false)
  expect(plan().fps).toBe(15)
  load = encoderLoad(load, false)
  expect(plan()).toEqual({camera: 720, share: 1080, fps: 30})
  expect(planVideo({...defaultVideoSettings, adaptive: false}, true, true, 2, Infinity, true)).toEqual(plan())
})

it('keeps the camera at reduced quality until the minimum pair no longer fits', () => {
  const plan = (bps: number) => planVideo(defaultVideoSettings, true, true, 3, bps)
  expect(plan(12_000_000)).toEqual({camera: 720, share: 1080, fps: 30})
  expect(plan(6_000_000)).toEqual({camera: 480, share: 1080, fps: 30})
  expect(plan(5_320_000)).toEqual({camera: 480, share: 1080, fps: 24})
  expect(plan(4_800_000)).toEqual({camera: 480, share: 720, fps: 24})
  expect(plan(3_000_000)).toEqual({camera: 480, share: 720, fps: 24})
  expect(plan(1_500_000)).toEqual({camera: 480, share: 480, fps: 15})
  expect(plan(1_180_000)).toEqual({camera: 480, share: 480, fps: 15})
  expect(plan(1_179_999)).toEqual({camera: 0, share: 480, fps: 15})
  expect(plan(929_999)).toEqual({camera: 180, share: 240, fps: 15})
  expect(plan(200_000)).toEqual({camera: 0, share: 0, fps: 0})
})

it('keeps a camera-only call active down to its own minimum', () => {
  const plan = (bps: number) => planVideo(defaultVideoSettings, false, true, 1, bps)
  expect(plan(550_000)).toEqual({camera: 480, share: 0, fps: 15})
  expect(plan(549_999)).toEqual({camera: 180, share: 0, fps: 5})
  expect(planVideo(defaultVideoSettings, true, false, 1, 750_000)).toEqual({camera: 0, share: 480, fps: 15})
})

it('keeps a low-rate probe on a marginal path and restores video only with sustained headroom', () => {
  const plan = (bps: number) => planVideo(defaultVideoSettings, true, true, 2, bps)
  expect(plan(300_000)).toEqual({camera: 0, share: 240, fps: 15})
  expect(plan(360_000)).toEqual({camera: 180, share: 240, fps: 15})
  expect(plan(200_000)).toEqual({camera: 0, share: 0, fps: 0})
  let state = {estimate: 200_000, constrained: 0, recovery: 0}
  for (let i = 0; i < 3; i++) {
    state = updateBandwidth(state, defaultVideoSettings, true, true, 2, 360_000, false, false)
  }
  expect(plan(state.estimate)).toEqual({camera: 180, share: 240, fps: 15})
})

it('keeps a moving tab on a short undershoot of its smallest film tier', () => {
  let state = {estimate: 309_436, constrained: 0, recovery: 0}
  const sample = (available: number, filmTab = true) => {
    state = updateBandwidth(state, defaultVideoSettings, true, true, 2, available, true, false, filmTab)
    return planVideo(defaultVideoSettings, true, true, 2, state.estimate)
  }
  for (const available of [266_000, 280_025, 289_000, 311_000]) {
    expect(sample(available)).toEqual({camera: 0, share: 240, fps: 15})
  }
  expect(sample(200_000).share).toBe(0)
  expect(sample(280_025).share).toBe(0)
  state = {estimate: 309_436, constrained: 0, recovery: 0}
  expect(sample(280_025, false).share).toBe(0)
})

it('retries paused video on a missing estimate or a low but usable link', () => {
  let state = {estimate: 200_000, constrained: 0, recovery: 0}
  const sample = (available: number, limited: boolean) => {
    state = updateBandwidth(state, defaultVideoSettings, true, true, 2, available, limited, false)
    return planVideo(defaultVideoSettings, true, true, 2, state.estimate)
  }
  for (let i = 0; i < 9; i++) expect(sample(NaN, false).share).toBe(0)
  expect(sample(NaN, false).share).toBe(240)
  expect(sample(200_000, true).share).toBe(0)
  for (let i = 0; i < 2; i++) expect(sample(320_000, true).share).toBe(0)
  expect(sample(320_000, true)).toEqual({camera: 180, share: 240, fps: 15})
})

it.each([0, 1])('keeps a camera moving through low estimates with %i audio tracks', audio => {
  let state = {estimate: 120_000, constrained: 0, recovery: 0}
  function sample(available: number, limited = false) {
    state = updateBandwidth(state, defaultVideoSettings, false, true, audio, available, limited, false)
    return planVideo(defaultVideoSettings, false, true, audio, state.estimate)
  }
  for (let i = 0; i < 20; i++) expect(sample(120_000)).toEqual({camera: 180, share: 0, fps: 5})
  expect(sample(120_000, true).camera).toBe(0)
  for (let i = 0; i < 20; i++) expect(sample(80_000).camera).toBe(0)
  for (let i = 0; i < 10; i++) sample(120_000)
  for (let i = 0; i < 3; i++) sample(1_000_000)
  expect(sample(1_000_000)).toEqual({camera: 480, share: 0, fps: 15})
})

it('distinguishes intermittent screen stalls from static content and waits for stable recovery', () => {
  let state: ScreenLoad = {reduced: false, samples: []}
  for (const fraction of [0, 0, 0, 1, 0, 0, 0, 0]) state = screenLoad(state, fraction)
  expect(state.reduced).toBe(false)
  for (const fraction of [1, 1, 1, .5, 1, .6, 1, .4]) state = screenLoad(state, fraction)
  expect(state.reduced).toBe(true)
  for (let i = 0; i < 29; i++) state = screenLoad(state, 1)
  expect(state.reduced).toBe(true)
  expect(screenLoad(state, 1).reduced).toBe(false)
})

it('responds to persistent packet queueing even at full frame rate', () => {
  let state: ScreenLoad = {reduced: false, samples: []}
  for (const delay of [100, 25, 115, 10]) state = screenLoad(state, 1, delay)
  expect(state.reduced).toBe(false)
  expect(screenLoad(state, 1, 90).reduced).toBe(true)
})

it('restores a paused presenter camera despite a stale limit on the remaining share', () => {
  let state = {estimate: 850_000, constrained: 0, recovery: 0}
  const sample = (available: number) => {
    state = updateBandwidth(state, defaultVideoSettings, true, true, 2, available, true, false)
    return planVideo(defaultVideoSettings, true, true, 2, state.estimate)
  }
  for (let i = 0; i < 10; i++) expect(sample(1_000_000).camera).toBe(0)
  for (let i = 0; i < 5; i++) expect(sample(1_350_000).camera).toBe(0)
  expect(sample(1_350_000)).toEqual({camera: 480, share: 480, fps: 15})
  expect(sample(1_350_000).camera).toBe(480)
})

it('requires sustained spare capacity for each upgrade, even after a long hold', () => {
  let state = {estimate: Infinity, constrained: 0, recovery: 0}
  const sample = (available: number, limited = false) => {
    state = updateBandwidth(state, defaultVideoSettings, true, true, 2, available, limited, false)
    return planVideo(defaultVideoSettings, true, true, 2, state.estimate)
  }
  const full = {camera: 720, share: 1080, fps: 30}
  const low = {camera: 480, share: 480, fps: 15}
  expect(sample(1_500_000)).toEqual(full)
  expect(sample(1_500_000)).toEqual(low)
  for (let i = 0; i < 10; i++) expect(sample(1_600_000)).toEqual(low)
  expect(sample(2_460_000)).toEqual(low)
  expect(sample(2_460_000)).toEqual(low)
  expect(sample(2_460_000, true)).toEqual(low)
  expect(sample(2_460_000)).toEqual(low)
  expect(sample(2_460_000)).toEqual(low)
  expect(sample(2_460_000)).toEqual({camera: 480, share: 720, fps: 15})
  for (let i = 0; i < 20; i++) expect(sample(2_460_000)).toEqual({camera: 480, share: 720, fps: 15})
  for (let i = 0; i < 12; i++) sample(9_000_000)
  expect(sample(9_000_000)).toEqual(full)
  expect(sample(1_500_000, true)).toEqual(low)
})

it('probes one film tier after a sustained bandwidth flag with spare capacity', () => {
  let state = {estimate: 1_500_000, constrained: 0, recovery: 0}
  const sample = (available: number) => {
    state = updateBandwidth(state, defaultVideoSettings, true, true, 2, available, true, false, true)
    return planVideo(defaultVideoSettings, true, true, 2, state.estimate)
  }
  for (let i = 0; i < 5; i++) expect(sample(1_900_000).share).toBe(480)
  expect(sample(1_500_000).share).toBe(480)
  for (let i = 0; i < 5; i++) expect(sample(1_900_000).share).toBe(480)
  expect(sample(1_900_000)).toEqual({camera: 480, share: 720, fps: 15})
  expect(sample(1_500_000).share).toBe(480)
})

it('respects manual limits, including a lower frame rate and disabled adaptation', () => {
  const settings = {...defaultVideoSettings, camera: 480, share: 720, fps: 15, adaptive: false} as const
  expect(planVideo(settings, true, true, 1, 200_000)).toEqual({camera: 480, share: 720, fps: 15})
  expect(screenConstraints(settings)).toEqual({
    width: {ideal: 1280, max: 1280}, height: {ideal: 720, max: 720}, frameRate: {ideal: 15, max: 15},
  })
})
