import {roomPort, webOrigin} from './ports'
import {expect, test} from '@playwright/test'
import {createRoomService} from '../../../services/rooms/index'
import {button, join, readings, copyInvitation, installSyntheticMedia} from './fixtures'
import {openRealFilm} from './real-film'

test('Chrome captures the selected synthetic tab with audio and releases it on stop', async () => {
  const server = createRoomService({dbPath: ':memory:'})
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(roomPort, '127.0.0.1', resolve)
  })
  let browser
  try {
    const real = await openRealFilm(webOrigin)
    browser = real.browser
    const context = real.context
    await context.addInitScript(installSyntheticMedia, true)
    const presenter = await context.newPage()
    const guest = await context.newPage()
    await join(presenter, 'Presenter')
    const link = await copyInvitation(presenter)
    await join(guest, 'Guest', link)
    await presenter.bringToFront()
    await button(presenter, 'Share film').click()
    await expect(button(presenter, 'Mute stream sound')).toBeVisible({timeout: 15000})
    const video = guest.locator('figure[data-kind=share] video')
    await expect.poll(() => video.evaluate(element => (element as HTMLVideoElement).videoWidth), {timeout: 15000}).toBeGreaterThan(0)
    await expect.poll(async () => (await readings(guest)).some(source => source.kind === 'system' && source.film > 0.02),
      {timeout: 15000}).toBe(true)
    const tracks = await presenter.evaluate(() => {
      const call = (window as unknown as {roomtoneTest: {call: {outgoing: Map<string, {
        track: MediaStreamTrack; audio?: {capture: MediaStreamTrack}
      }>}}}).roomtoneTest.call
      const active = [...call.outgoing.values()].map(item => item.audio?.capture ?? item.track)
      Object.assign(window, {testTracks: active})
      return active.map(track => track.kind)
    })
    expect(tracks.sort()).toEqual(['audio', 'video'])
    const captureIsLive = () => presenter.evaluate(() => (window as unknown as {testTracks: MediaStreamTrack[]}).testTracks
      .every(track => track.readyState === 'live'))
    await button(presenter, 'Mute stream sound').click()
    await expect.poll(async () => (await readings(guest)).every(source => source.film < 0.005)).toBe(true)
    expect(await captureIsLive()).toBe(true)
    await button(presenter, 'Unmute stream sound').click()
    await expect.poll(async () => (await readings(guest)).some(source => source.film > 0.02)).toBe(true)
    await button(presenter, 'Stop sharing').click()
    await expect(video).toHaveCount(0)
    expect(await presenter.evaluate(() => (window as unknown as {testTracks: MediaStreamTrack[]}).testTracks
      .every(track => track.readyState === 'ended'))).toBe(true)
    await button(presenter, 'Call settings').click()
    await button(presenter, 'End room').click()
    await button(presenter, 'Confirm end room').click()
    await expect(button(guest, 'Create a room')).toBeVisible()
    console.log('Chrome', browser.version(), 'real tab selection, decoded video, 880 Hz, mute, unmute and cleanup passed')
  } finally {
    await browser?.close()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})
