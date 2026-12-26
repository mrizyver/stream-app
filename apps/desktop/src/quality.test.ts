import {expect, it} from 'vitest'
import {defaultVideoSettings, encoderLoad, planVideo, screenConstraints} from './quality'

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

it('preserves the presentation before the camera and keeps audio when video cannot fit', () => {
  const plan = (bps: number) => planVideo(defaultVideoSettings, true, true, 3, bps)
  expect(plan(12_000_000)).toEqual({camera: 720, share: 1080, fps: 30})
  expect(plan(6_000_000)).toEqual({camera: 480, share: 1080, fps: 30})
  expect(plan(3_000_000)).toEqual({camera: 0, share: 720, fps: 24})
  expect(plan(1_500_000)).toEqual({camera: 0, share: 480, fps: 15})
  expect(plan(200_000)).toEqual({camera: 0, share: 0, fps: 0})
})

it('respects manual limits, including a lower frame rate and disabled adaptation', () => {
  const settings = {...defaultVideoSettings, camera: 480, share: 720, fps: 15, adaptive: false} as const
  expect(planVideo(settings, true, true, 1, 200_000)).toEqual({camera: 480, share: 720, fps: 15})
  expect(screenConstraints(settings)).toEqual({
    width: {ideal: 1280, max: 1280}, height: {ideal: 720, max: 720}, frameRate: {ideal: 15, max: 15},
  })
})
