import {webOrigin} from './ports'
import type {WebCall} from '../src/call'
import type {Page, WebSocketRoute} from '@playwright/test'
import {button, captureState, copyInvitation, expect, join, measureTiming, readings, test, type TestWindow} from './fixtures'

const people = (page: Page) => page.locator('figure[data-kind=person]')
const film = (page: Page) => page.locator('figure[data-kind=share]')

async function endRoom(page: Page) {
  if (!await button(page, 'End room').isVisible()) await button(page, 'Call settings').click()
  await button(page, 'End room').click()
  await button(page, 'Confirm end room').click()
  await expect(button(page, 'Create a room')).toBeVisible({timeout: 15000})
}

async function setFilm(page: Page, mode: TestWindow['synthetic']['film']) {
  await page.evaluate(mode => { (window as unknown as TestWindow).synthetic.film = mode }, mode)
}

async function levels(page: Page) {
  const sources = await readings(page)
  const voice = sources.find(item => item.kind === 'mic' && item.owner === 'Host')
  const film = sources.find(item => item.kind === 'system')
  return {
    voice: voice?.voice ?? 0, film: film?.film ?? 0,
    crosstalk: Math.max(voice?.film ?? 0, film?.voice ?? 0, film?.returned ?? 0),
    volume: film?.volume, muted: voice?.muted,
  }
}

test('link-only entry, join retry, rotation, five seats, leave and host closure', async ({client}) => {
  const host = await client()
  await join(host, 'Host')
  const original = await copyInvitation(host)
  const guest = await client()
  let attempts = 0
  await guest.route('**/api/join', async route => {
    attempts++
    const headers = await route.request().allHeaders()
    expect(headers.origin).toBe(webOrigin)
    expect(headers.referer?.includes(original.slice(-32))).toBeFalsy()
    if (attempts === 1) {
      // The coordinator accepted the request but the client never received its reply.
      await route.fetch()
      await route.abort()
    } else await route.continue()
  })
  await join(guest, 'Guest', original)
  expect(attempts).toEqual(2)
  expect((await captureState(guest)).requests).toEqual([])
  await expect(people(host)).toHaveCount(2)
  await button(host, 'Call settings').click()
  await button(host, 'Replace invite').click()
  await expect.poll(async () => {
    if (!await button(host, 'Copy invite').isVisible()) return false
    return await copyInvitation(host) !== original
  }).toBe(true)
  const rotated = await host.evaluate(() => (window as unknown as TestWindow).synthetic.copied)
  await expect(people(guest)).toHaveCount(2)
  const next = await client()
  await next.goto(original)
  await expect(next.getByRole('link', {name: 'Open desktop app'}))
    .toHaveAttribute('href', 'roomtone://join/' + original.slice(-32))
  await next.getByRole('link', {name: 'Open in browser'}).click()
  await next.getByLabel('Your name').fill('Next')
  await button(next, 'Join room').click()
  await expect(next.getByRole('alert')).toContainText(/expired|replaced/i)
  await join(next, 'Next', rotated)
  const fourth = await client()
  const fifth = await client()
  await join(fourth, 'Fourth', rotated)
  await join(fifth, 'Fifth', rotated)
  await expect(people(host)).toHaveCount(5)
  const extra = await client()
  await extra.goto(rotated)
  await extra.getByRole('link', {name: 'Open in browser'}).click()
  await extra.getByLabel('Your name').fill('Extra')
  await button(extra, 'Join room').click()
  await expect(extra.getByRole('alert')).toContainText(/full|five/i)
  await button(guest, 'Leave').click()
  await expect(button(guest, 'Confirm leave')).toBeVisible()
  await guest.keyboard.press('Escape')
  await expect(button(guest, 'Leave')).toBeVisible()
  await button(guest, 'Leave').click()
  await button(guest, 'Confirm leave').click()
  await expect(people(host)).toHaveCount(4)
  await join(extra, 'Extra', rotated)
  await expect(people(host)).toHaveCount(5)
  const members = [next, fourth, fifth, extra]
  for (const member of members) expect((await captureState(member)).requests).toEqual([])

  // Exercise an active five-person mesh, including the late arrival that
  // replaced the departing guest. Check decoded pictures, not just tile count.
  await button(host, 'Call settings').click()
  await button(host, 'Share film').click()
  await button(host, 'Microphone on').click()
  for (const member of [host, ...members]) {
    await button(member, 'Camera on').click()
    await expect(button(member, 'Camera off')).toBeVisible()
  }
  for (const member of members) {
    await expect.poll(() => member.locator('video').evaluateAll(elements =>
      elements.filter(element => (element as HTMLVideoElement).videoWidth > 0).length),
    {timeout: 20000}).toBe(6)
    await expect.poll(async () => {
      const reading = await levels(member)
      return reading.voice > 0.06 && reading.film > 0.06
    }).toBe(true)
  }
  await endRoom(host)
  for (const member of [host, ...members]) {
    await expect(button(member, 'Create a room')).toBeVisible({timeout: 15000})
    expect((await captureState(member)).live).toEqual([])
  }
})

test('a failed first host connection closes the unused room and allows a fresh retry', async ({client}) => {
  const host = await client()
  const guest = await client()
  let failedInvite = ''
  let rejectFirst = true
  await host.route('**/api/join', async route => {
    if (rejectFirst) failedInvite = route.request().postDataJSON().invite
    await route.continue()
  })
  await host.routeWebSocket('**/signal', socket => {
    if (!rejectFirst) {
      socket.connectToServer()
      return
    }
    socket.onMessage(() => {
      rejectFirst = false
      void socket.close({code: 4003})
    })
  })
  await host.goto('/')
  await host.getByLabel('Your name').fill('Host')
  await button(host, 'Create a room').click()
  await expect(host.getByRole('alert')).toContainText('Unable to connect')
  expect(failedInvite).toHaveLength(32)
  await guest.goto('/join#' + failedInvite)
  await guest.getByRole('link', {name: 'Open in browser'}).click()
  await guest.getByLabel('Your name').fill('Guest')
  await button(guest, 'Join room').click()
  await expect(guest.getByRole('alert')).toContainText(/expired|ended/)
  await button(host, 'Create a room').click()
  await expect(button(host, 'Leave')).toBeVisible()
  const invitation = await copyInvitation(host)
  expect(invitation.endsWith(failedInvite)).toBe(false)
  await join(guest, 'Guest', invitation)
  await endRoom(host)
  await expect(button(guest, 'Create a room')).toBeVisible()
})

for (const engine of ['webkit', 'firefox'] as const) {
  test(engine + ' host can watch a Chrome presentation and explain viewer limitations without capture', async ({client}) => {
    const host = await client(engine)
    // Playwright's Windows WebKit port ships without Web Audio. Report that
    // missing runtime capability explicitly instead of timing out on Join.
    if (engine === 'webkit' && process.platform === 'win32') {
      test.skip(!await host.evaluate(() => typeof AudioContext === 'function'),
        'Windows WebKit lacks AudioContext. The same test runs on macOS and Linux.')
    }
    const presenter = await client()
    await join(host, 'Viewer')
    await join(presenter, 'Presenter', await copyInvitation(host))
    const share = button(host, 'Share film')
    await share.focus()
    await host.keyboard.press('Enter')
    const dialog = host.getByRole('dialog', {name: 'Share film'})
    await expect(dialog).toContainText('Chrome')
    await expect(dialog.getByRole('button', {name: 'Copy invitation'})).toBeVisible()
    await host.keyboard.press('Escape')
    await expect(dialog).toBeHidden()
    await expect(share).toBeFocused()
    expect((await captureState(host)).requests).toEqual([])
    await button(presenter, 'Share film').click()
    await expect(film(host)).toHaveCount(1)
    await film(host).focus()
    await host.keyboard.press('Space')
    expect((await captureState(host)).playbackMessages).toBe(0)
    await expect.poll(() => film(host).locator('video').evaluate(video => (video as HTMLVideoElement).videoWidth), {timeout: 15000})
      .toBeGreaterThan(0)
    const retry = button(host, 'Start audio')
    if (await retry.isVisible()) await retry.click()
    await expect.poll(async () => (await levels(host)).film, {timeout: 15000}).toBeGreaterThan(0.06)
      .catch(async error => {
        console.log(engine, 'audio state', await host.evaluate(() => {
          const app = (window as unknown as TestWindow).roomtoneTest
          const row = app.probe().find(item => item.kind === 'system')
          return {context: row?.meter.context.state, rate: row?.meter.context.sampleRate,
            clock: row?.meter.context.currentTime, volume: row?.volume, muted: row?.muted,
            tracks: app.probe().map(item => item.kind)}
        }))
        throw error
      })
    await button(host, 'Stream audio for Presenter').click()
    await host.getByLabel('Stream sound volume').fill('30')
    await expect.poll(async () => (await levels(host)).volume).toBe(0.3)
    expect((await captureState(host)).requests).toEqual([])

    // Viewer-only sharing still allows the host to speak and join on camera.
    expect(await host.evaluate(() => Object.hasOwn(navigator.mediaDevices, 'getUserMedia'))).toBe(true)
    await button(host, 'Microphone on').click()
    await expect(button(host, 'Mute microphone')).toBeVisible()
    await button(host, 'Camera on').click()
    await expect(button(host, 'Camera off')).toBeVisible()
    await expect.poll(async () => (await readings(presenter)).find(item =>
      item.owner === 'Viewer' && item.kind === 'mic')?.voice ?? 0, {timeout: 15000}).toBeGreaterThan(0.06)
    const camera = presenter.getByRole('figure', {name: 'Viewer', exact: true}).locator('video')
    await expect.poll(() => camera.evaluate(video => (video as HTMLVideoElement).videoWidth),
      {timeout: 15000}).toBeGreaterThan(0)
    expect((await captureState(host)).requests.sort()).toEqual(['camera', 'mic'])
    await expect.poll(async () => (await levels(host)).volume).toBe(0.3)
    await endRoom(host)
    await expect.poll(async () => (await captureState(host)).live).toEqual([])
    await expect.poll(async () => (await captureState(presenter)).live).toEqual([])
  })
}

test('web shares explain disabled controls without sending commands or stealing slider keys', async ({client}) => {
  const host = await client()
  const viewer = await client()
  await join(host, 'Presenter')
  await join(viewer, 'Viewer', await copyInvitation(host))
  await button(host, 'Share film').click()
  const share = film(viewer)
  await expect(share).toHaveCount(1)
  const controls = share.locator('[data-playback-button][aria-disabled="true"]')
  await expect(controls).toHaveCount(3)
  await controls.first().hover()
  const explanation = share.locator('.playback-explanation[role="tooltip"]')
  await expect(explanation).toBeVisible()
  await expect(explanation).toContainText('Presenter is sharing from the web')
  await expect(explanation).toContainText('desktop app')
  await share.focus()
  await viewer.keyboard.press('Space')
  await viewer.keyboard.press('ArrowRight')
  await viewer.keyboard.press('ArrowLeft')
  await button(viewer, 'Stream audio for Presenter').click()
  const volume = viewer.getByLabel('Stream sound volume')
  await volume.fill('30')
  await volume.press('ArrowRight')
  await expect(volume).toHaveValue('31')
  await viewer.keyboard.press('Escape')
  expect((await captureState(viewer)).playbackMessages).toBe(0)
  await endRoom(host)
})

test('playback keys target a selected film or the fullscreen film and never guess between two shares', async ({client}) => {
  const first = await client()
  const second = await client()
  const viewer = await client()
  await join(first, 'First')
  const invite = await copyInvitation(first)
  await join(second, 'Second', invite)
  await join(viewer, 'Viewer', invite)
  await button(first, 'Share film').click()
  await button(second, 'Share film').click()
  await expect(film(viewer)).toHaveCount(2)
  await viewer.keyboard.press('ArrowRight')
  await expect(viewer.locator('[data-playback-feedback="error"]')).toContainText('Select a stream first.')
  const target = viewer.getByRole('figure', {name: 'Second · Film', exact: true})
  await target.focus()
  await viewer.keyboard.press('Space')
  await expect(target.locator('[data-playback-feedback="error"]')).toContainText('Playback unavailable.')
  const other = viewer.getByRole('figure', {name: 'First · Film', exact: true})
  await other.hover()
  await other.getByRole('button', {name: 'Fullscreen', exact: true}).click()
  await expect(other.getByRole('button', {name: 'Exit fullscreen', exact: true})).toBeVisible()
  await viewer.keyboard.press('ArrowLeft')
  await expect(other.locator('[data-playback-feedback="error"]')).toContainText('Playback unavailable.')
  await viewer.keyboard.press('Escape')
  expect((await captureState(viewer)).playbackMessages).toBe(0)
  await endRoom(first)
})

test('Chrome film and voice remain independent through sender mute, reconnect and stop', async ({client}) => {
  const host = await client()
  const viewer = await client()
  const other = await client()
  let signal: WebSocketRoute | undefined
  await viewer.routeWebSocket('**/signal', socket => {
    signal = socket
    socket.connectToServer()
  })
  await join(host, 'Host')
  const link = await copyInvitation(host)
  await join(viewer, 'Viewer', link)
  await button(host, 'Share film').click()
  await expect(film(viewer)).toHaveCount(1)
  expect((await captureState(host)).requests).toEqual(['film'])
  await button(host, 'Microphone on').click()
  await expect(button(host, 'Mute microphone')).toBeVisible()
  await join(other, 'Other', link)
  await other.evaluate(() => { (window as unknown as TestWindow).synthetic.returnVoice = true })
  await button(other, 'Microphone on').click()
  await expect.poll(async () => (await readings(host)).some(item => item.returned > 0.06)).toBe(true)
  for (const page of [viewer, other]) {
    await expect.poll(async () => {
      const reading = await levels(page)
      return reading.voice > 0.06 && reading.film > 0.06 && reading.crosstalk < 0.025
    }, {timeout: 15000}).toBe(true)
  }
  await button(viewer, 'Stream audio for Host').click()
  await viewer.getByLabel('Stream sound volume').fill('30')
  await viewer.keyboard.press('Escape')
  await other.getByRole('figure', {name: 'Host', exact: true}).hover()
  await button(other, 'Audio for Host').click()
  await other.getByRole('group', {name: 'Audio for Host'}).getByRole('button', {name: 'Mute', exact: true}).click()
  await other.keyboard.press('Escape')
  await expect.poll(async () => {
    const a = await levels(viewer)
    const b = await levels(other)
    return a.volume === 0.3 && a.voice > 0.06 && a.film > 0.02 && a.film < 0.065 &&
      b.muted && b.voice < 0.005 && b.film > 0.06
  }).toBe(true)
  await button(host, 'Mute stream sound').click()
  await expect.poll(async () => (await levels(viewer)).film).toBeLessThan(0.005)
  expect((await captureState(host)).live.sort()).toEqual(['audio', 'audio', 'video'])
  await button(host, 'Unmute stream sound').click()
  await expect.poll(async () => (await levels(viewer)).film).toBeGreaterThan(0.02)
  expect((await captureState(host)).requests).toEqual(['film', 'mic'])
  // Chromium's offline switch leaves an already-open WebSocket connected.
  // Drop the transport itself, then allow the client to reconnect normally.
  await signal!.close({code: 1012})
  await expect(viewer.getByText(/reconnecting/)).toBeVisible({timeout: 15000})
  await expect(viewer.getByText(/^connected/)).toBeVisible({timeout: 15000})
  await expect.poll(async () => {
    const value = await levels(viewer)
    return value.volume === 0.3 && value.film > 0.02 && value.voice > 0.06
  }, {timeout: 15000}).toBe(true)
  await button(host, 'Stop sharing').click()
  await expect(film(viewer)).toHaveCount(0)
  await expect.poll(async () => (await captureState(host)).live).toEqual(['audio'])
  await expect.poll(async () => (await levels(viewer)).voice).toBeGreaterThan(0.06)
  for (const page of [host, viewer, other]) expect((await captureState(page)).playbackMessages).toBe(0)
  await endRoom(host)
  await expect.poll(async () => (await captureState(other)).live).toEqual([])
  expect((await captureState(host)).live).toEqual([])
})

test('desktop app audio moves between the person and film mixers without losing its gain', async ({client}) => {
  const host = await client()
  const viewer = await client()
  await join(host, 'Host')
  await join(viewer, 'Viewer', await copyInvitation(host))
  await button(host, 'Microphone on').click()
  await expect(button(host, 'Mute microphone')).toBeVisible()
  // Supply an unpaired desktop application source on an existing synthetic track.
  await host.evaluate(async () => {
    const {call} = (window as unknown as {roomtoneTest: {call: WebCall}}).roomtoneTest
    const input = call.source('mic')!
    input.source = {...input.source, kind: 'app', label: 'Player'}
    await Promise.all([...call.mesh!.peers.values()].map(peer => peer.refresh()))
  })
  await viewer.getByRole('figure', {name: 'Host', exact: true}).hover()
  await button(viewer, 'Audio for Host').click()
  await viewer.getByLabel('Player volume').fill('30')
  await viewer.keyboard.press('Escape')
  await setFilm(host, 'silent')
  await button(host, 'Share film').click()
  await button(host, 'Share without sound').click()
  await expect(film(viewer)).toHaveCount(1)
  await expect(button(viewer, 'Audio for Host')).toHaveCount(0)
  await film(viewer).hover()
  await button(viewer, 'Stream audio for Host').click()
  await expect(viewer.getByLabel('Player volume')).toHaveValue('30')
  await viewer.keyboard.press('Escape')
  await button(host, 'Stop sharing').click()
  await expect(film(viewer)).toHaveCount(0)
  await viewer.getByRole('figure', {name: 'Host', exact: true}).hover()
  await button(viewer, 'Audio for Host').click()
  await expect(viewer.getByLabel('Player volume')).toHaveValue('30')
  await endRoom(host)
})

test('failed publications release every capture and allow a fresh attempt', async ({client}) => {
  const host = await client()
  const viewer = await client()
  await join(host, 'Host')
  await join(viewer, 'Viewer', await copyInvitation(host))
  await expect(people(host)).toHaveCount(2)
  await host.waitForFunction(() => {
    const peer = (window as unknown as TestWindow).roomtoneTest.call.mesh.peers.values().next().value
    return peer?.connection.connectionState === 'connected'
  })
  for (const kind of ['video', 'audio', 'mic'] as const) {
    await host.evaluate(kind => {
      if (kind === 'mic') {
        const proto = RTCRtpSender.prototype
        const replace = proto.replaceTrack
        proto.replaceTrack = function (track) {
          if (track?.kind !== 'audio') return replace.call(this, track)
          proto.replaceTrack = replace
          return Promise.reject(new DOMException('Publication unavailable', 'InvalidStateError'))
        }
        return
      }
      const proto = RTCPeerConnection.prototype
      const add = proto.addTransceiver
      proto.addTransceiver = function (track, options) {
        if (typeof track !== 'string' && track.kind === kind) {
          proto.addTransceiver = add
          throw new DOMException('Publication unavailable', 'InvalidStateError')
        }
        return add.call(this, track, options)
      }
    }, kind)
    await button(host, kind === 'mic' ? 'Microphone on' : 'Share film').click()
    await expect(host.getByRole('alert')).toBeVisible()
    await expect.poll(async () => (await captureState(host)).live).toEqual([])
    await expect(film(host)).toHaveCount(0)
    await expect(film(viewer)).toHaveCount(0)
    await expect(button(host, 'Share film')).toBeVisible()
    await expect(button(host, 'Microphone on')).toBeVisible()
    await button(host, 'Dismiss error').click()
  }
  await button(host, 'Share film').click()
  await button(host, 'Microphone on').click()
  await expect.poll(async () => {
    const {film, voice} = await levels(viewer)
    return film > 0.06 && voice > 0.06
  }).toBe(true)
  await endRoom(host)
  expect((await captureState(host)).live).toEqual([])
})

test('capture cancellation, permission denial, missing sound and browser stop release tracks', async ({client}) => {
  const host = await client()
  await join(host, 'Host')
  for (const mode of ['cancel', 'denied', 'window'] as const) {
    await setFilm(host, mode)
    await button(host, 'Share film').click()
    await expect(host.getByRole('alert')).toBeVisible()
    await button(host, 'Dismiss error').click()
    expect((await captureState(host)).live).toEqual([])
    await expect(film(host)).toHaveCount(0)
  }
  await setFilm(host, 'silent')
  await button(host, 'Share film').click()
  await expect(button(host, 'Share without sound')).toBeVisible()
  await setFilm(host, 'normal')
  await button(host, 'Try again').click()
  await expect(button(host, 'Mute stream sound')).toBeVisible()
  expect((await captureState(host)).live.sort()).toEqual(['audio', 'video'])
  await host.evaluate(() => {
    const video = (window as unknown as TestWindow).synthetic.tracks.find(track => track.kind === 'video' && track.readyState === 'live')!
    video.stop()
    video.dispatchEvent(new Event('ended'))
  })
  await expect(film(host)).toHaveCount(0)
  await expect.poll(async () => (await captureState(host)).live).toEqual([])
  await setFilm(host, 'silent')
  await button(host, 'Share film').click()
  await button(host, 'Share without sound').click()
  await expect(film(host)).toHaveCount(1)
  expect((await captureState(host)).live).toEqual(['video'])
  await endRoom(host)
  expect((await captureState(host)).live).toEqual([])
})

test('adaptive quality protects film sound for a constrained viewer and recovers', async ({client}) => {
  const host = await client()
  const viewer = await client()
  const unaffected = await client()
  await join(host, 'Host')
  const link = await copyInvitation(host)
  await join(viewer, 'Viewer', link)
  await join(unaffected, 'Other', link)
  await button(host, 'Share film').click()
  await expect.poll(async () => (await levels(viewer)).film).toBeGreaterThan(0.06)
  const throttle = (value: number | null) => host.evaluate(value => {
    const peers = (window as unknown as TestWindow).roomtoneTest.call.mesh.peers
    return [...peers.values()].find(peer => peer.person.name === 'Viewer')!.setBandwidth(value)
  }, value)
  await throttle(100000)
  await expect(film(viewer)).toContainText(/paused/i)
  await expect(film(unaffected).locator('video')).toBeVisible()
  await expect.poll(async () => (await levels(viewer)).film).toBeGreaterThan(0.06)
  await throttle(null)
  await expect(film(viewer).locator('video')).toBeVisible()
  await expect.poll(() => film(viewer).locator('video').evaluate(video => (video as HTMLVideoElement).videoWidth))
    .toBeGreaterThan(0)
  await endRoom(host)
})

test('measure decoded film timing against the post-gain soundtrack', async ({client}) => {
  const host = await client()
  const viewer = await client()
  await join(host, 'Host')
  await join(viewer, 'Viewer', await copyInvitation(host))
  await button(host, 'Share film').click()
  await expect.poll(async () => (await levels(viewer)).film).toBeGreaterThan(0.06)
  await expect.poll(() => film(viewer).locator('video').evaluate(video => (video as HTMLVideoElement).videoWidth))
    .toBeGreaterThan(0)
  const duration = 12000
  const result = await measureTiming(viewer, duration)
  console.log('Chrome synthetic film timing (ms)', {duration, ...result})
  expect(result.matches).toBeGreaterThanOrEqual(8)
  expect(result.p95).toBeLessThanOrEqual(100)
  await endRoom(host)
})
