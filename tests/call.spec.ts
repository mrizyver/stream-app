import {test, expect, _electron as electron, type ElectronApplication, type Locator, type Page} from '@playwright/test'
import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {execFile, spawn} from 'node:child_process'
import {promisify} from 'node:util'
import {once} from 'node:events'

type Reading = {label: string; rms: number; tones: number[]; sink: string; playing: boolean}
declare global {
  interface Window {
    probe: (tapered?: boolean) => Reading[]
    testInvite: string
    testBandwidthState: (name: string) => {camera: number; share: number; fps: number}
    reconnect: () => Promise<void>
    measureMovie: () => {flashes: number[]; pulses: number[]; stop: () => void}
    movieTimestamps: number[]
    finishPreview: () => void
    previewTrack: MediaStreamTrack
    capturedTracks: MediaStreamTrack[]
  }
}

async function openClient(profile: string, invite?: string, windows = process.env.ROOMTONE_TEST_WINDOWS) {
  const env: Record<string, string> = {...process.env, ROOMTONE_TEST: '1', ROOMTONE_SERVER: 'http://127.0.0.1:9787'}
  if (windows) env.ROOMTONE_TEST_WINDOWS = windows
  if ('NO_COLOR' in env) delete env.FORCE_COLOR
  const client = await electron.launch({
    args: ['.', '--user-data-dir=' + profile, '--mute-audio', '--use-fake-device-for-media-stream',
      // Each synthetic participant stays active even if the runner has one display.
      '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding',
      '--disable-background-timer-throttling', ...(invite ? [invite] : [])],
    env,
  })
  try {
    await client.firstWindow({timeout: 10000})
    expect(await client.evaluate(({BrowserWindow}) =>
      BrowserWindow.getAllWindows()[0].webContents.isAudioMuted())).toBe(true)
    return client
  } catch (error) {
    await client.close()
    throw error
  }
}

async function watchCaptures(page: Page) {
  await page.evaluate(() => {
    window.capturedTracks = []
    const devices = navigator.mediaDevices
    const capture = devices.getUserMedia.bind(devices)
    Object.defineProperty(devices, 'getUserMedia', {value: async (constraints: MediaStreamConstraints) => {
      const stream = await capture(constraints)
      window.capturedTracks.push(...stream.getTracks())
      return stream
    }})
  })
}

test('preferences survive restart and fall back without overwriting a disconnected choice', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'roomtone-settings-'))
  let client: ElectronApplication | undefined
  try {
    client = await openClient(profile)
    const first = await client.firstWindow()
    await first.getByLabel('Your name').fill('Alex')
    if (!process.env.ROOMTONE_TEST_WINDOWS && process.env.ROOMTONE_BROWSER_TEST !== '1') {
      expect(await client.evaluate(({BrowserWindow}) => {
        const win = BrowserWindow.getAllWindows()[0]
        return {visible: win.isVisible(), focused: win.isFocused(), throttled: win.webContents.getBackgroundThrottling()}
      })).toEqual({visible: false, focused: false, throttled: false})
    }
    await first.getByLabel('Your name').blur()
    await expect(first.locator('.preview-frame .initial')).toHaveText('A')
    const output = first.getByLabel('Output', {exact: true})
    const button = first.getByRole('button', {name: 'Preview camera', exact: true})
    await first.getByLabel('Preview camera device').press('Tab')
    await expect(button).toBeFocused()
    expect(await button.evaluate(el => getComputedStyle(el, '::after').content)).toBe('"Preview camera"')
    expect((await first.locator('button').allTextContents()).filter(Boolean)).toEqual(['Join room', 'Create a room'])
    // Let the initial enumeration finish before replacing the list with simulated outputs.
    await expect(first.getByLabel('Preview camera device').locator('option').first()).not.toHaveText('Default camera')
    await first.evaluate(() => {
      const devices = navigator.mediaDevices
      const list = ['speakers', 'headphones'].map(deviceId => ({deviceId, kind: 'audiooutput', label: deviceId}))
      Object.defineProperty(devices, 'enumerateDevices', {value: async () => list})
      devices.dispatchEvent(new Event('devicechange'))
    })
    await expect(output.locator('option[value="speakers"]')).toHaveCount(1)
    await output.selectOption({value: 'speakers'})
    await expect(output).toHaveValue('speakers')
    await output.selectOption({value: 'headphones'})
    await expect(output).toHaveValue('headphones')
    expect(await first.evaluate(() => JSON.parse(localStorage.getItem('roomtone.preferences.v1')!).history.output))
      .toEqual(['headphones', 'speakers'])
    await client.close()
    client = await openClient(profile)
    const next = await client.firstWindow()
    await expect(next.getByLabel('Your name')).toHaveValue('Alex')
    await expect(next.getByLabel('Invitation')).toHaveValue('')
    await expect(next.locator('video')).toHaveCount(0)
    const restored = next.getByLabel('Output', {exact: true})
    await expect(next.getByLabel('Preview camera device').locator('option').first()).not.toHaveText('Default camera')
    expect(await next.evaluate(() => JSON.parse(localStorage.getItem('roomtone.preferences.v1')!).history.output))
      .toEqual(['headphones', 'speakers'])
    await expect(restored).toHaveValue('')
    await next.evaluate(() => {
      const devices = navigator.mediaDevices
      const list = [{deviceId: 'speakers', kind: 'audiooutput', label: 'Speakers'}]
      Object.defineProperty(devices, 'enumerateDevices', {value: async () => [...list], configurable: true})
      Object.assign(window, {testOutputs: list})
      devices.dispatchEvent(new Event('devicechange'))
    })
    await expect(restored.locator('option[value="speakers"]')).toHaveCount(1)
    await expect(restored).toHaveValue('speakers')
    await next.evaluate(() => {
      const list = (window as Window & {testOutputs?: object[]}).testOutputs!
      list.push({deviceId: 'headphones', kind: 'audiooutput', label: 'Headphones'})
      navigator.mediaDevices.dispatchEvent(new Event('devicechange'))
    })
    await expect(restored.locator('option[value="headphones"]')).toHaveCount(1)
    await expect(restored).toHaveValue('headphones')
  } finally {
    await client?.close()
    await rm(profile, {recursive: true, force: true, maxRetries: 3})
  }
})

test('permission retry and canceled preview allow both active devices to carry into a new room', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'roomtone-preview-'))
  let client: ElectronApplication | undefined
  let guest: ElectronApplication | undefined
  try {
    client = await openClient(profile, 'roomtone://join/' + 'a'.repeat(32))
    const page = await client.firstWindow()
    const button = (name: string) => page.getByRole('button', {name, exact: true})
    await expect(page.getByLabel('Invitation')).toHaveValue('a'.repeat(32))
    await expect(page.locator('video, meter')).toHaveCount(0)
    await client.evaluate(({ipcMain}) => {
      ipcMain.removeHandler('request-access')
      let denied = true
      ipcMain.handle('request-access', () => {
        if (!denied) return {ok: true}
        denied = false
        return {ok: false, error: 'Camera permission denied'}
      })
    })
    await button('Preview camera').click()
    await expect(page.getByRole('alert')).toHaveText('Camera permission denied')
    await expect(page.locator('video')).toHaveCount(0)
    if (process.platform !== 'linux') {
      await button('Open Settings').click()
      const dialog = page.getByRole('dialog', {name: 'Camera'})
      await expect(dialog).toBeVisible()
      await button('Close').click()
      await expect(dialog).toHaveCount(0)
    }
    await button('Dismiss').click()
    await page.evaluate(() => {
      const devices = navigator.mediaDevices
      const capture = devices.getUserMedia.bind(devices)
      Object.defineProperty(devices, 'getUserMedia', {configurable: true, value: async (options: MediaStreamConstraints) => {
        const stream = await capture(options)
        const track = stream.getTracks()[0]
        window.previewTrack = track
        await new Promise<void>(resolve => { window.finishPreview = resolve })
        return stream
      }})
    })
    await button('Preview camera').click()
    await page.waitForFunction(() => 'finishPreview' in window)
    await button('Stop camera').click()
    await page.evaluate(() => window.finishPreview())
    await page.waitForFunction(() => window.previewTrack.readyState === 'ended')
    await expect(page.locator('video')).toHaveCount(0)
    await expect(page.getByRole('alert')).toHaveCount(0)
    await page.evaluate(() => Reflect.deleteProperty(navigator.mediaDevices, 'getUserMedia'))
    await watchCaptures(page)
    await button('Preview camera').click()
    await expect(page.locator('video')).toHaveJSProperty('videoWidth', 1280)
    const mirrored = 'matrix(-1, 0, 0, 1, 0, 0)'
    await expect(page.locator('video')).toHaveCSS('transform', mirrored)
    await button('Preview microphone').click()
    await page.waitForFunction(() => window.capturedTracks.length === 2)
    await page.getByLabel('Your name').fill('Alex')
    await button('Join room').click()
    await expect(page.getByRole('alert')).toContainText('Invalid or expired invite')
    await expect(page.locator('video')).toHaveJSProperty('videoWidth', 1280)
    await expect(button('Stop microphone')).toBeVisible()
    await button('Dismiss').click()
    await button('Create a room').click()
    await expect(button('Copy invite')).toBeVisible()
    await expect(button('Turn camera off')).toBeVisible()
    await expect(button('Mute microphones')).toBeVisible()
    await expect(page.locator('video')).toHaveJSProperty('videoWidth', 1280)
    await expect(page.locator('video')).toHaveCSS('transform', mirrored)
    expect(await page.evaluate(() =>
      (document.querySelector('video')!.srcObject as MediaStream).getVideoTracks()[0] === window.capturedTracks[0]))
      .toBe(true)
    expect(await page.evaluate(() => window.capturedTracks.map(track => [track.kind, track.readyState]))).toEqual([
      ['video', 'live'], ['audio', 'live'],
    ])
    await page.waitForFunction(() => window.testInvite)
    guest = await openClient(join(profile, 'guest'), await page.evaluate(() => window.testInvite))
    const listener = await guest.firstWindow()
    await listener.getByLabel('Your name').fill('Bea')
    await listener.getByRole('button', {name: 'Join room', exact: true}).click()
    // The encoder can adapt the received resolution independently of the local preview.
    await expectMovingVideo(listener.locator('video'))
    await expect(listener.locator('video')).toHaveCSS('transform', 'none')
    await openTileAudio(listener, 'Alex')
    await expect(listener.locator('[data-source]')).toHaveCount(1)
    await button('Leave').click()
    await button('Confirm leave').click()
    await expect(listener.locator('video, [data-source]')).toHaveCount(0)
    await expect(button('Preview camera')).toBeVisible()
    await expect(page.locator('video, meter')).toHaveCount(0)
    expect(await page.evaluate(() => window.capturedTracks.map(track => track.readyState))).toEqual(['ended', 'ended'])
  } finally {
    await guest?.close()
    await client?.close()
    await rm(profile, {recursive: true, force: true, maxRetries: 3})
  }
})

test('repeated calls release live sources and reset host controls without losing local choices', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'roomtone-leave-'))
  let client: ElectronApplication | undefined
  try {
    client = await openClient(profile)
    const page = await client.firstWindow()
    const button = (name: string) => page.getByRole('button', {name, exact: true})
    await page.getByLabel('Your name').fill('Alex')
    await watchCaptures(page)
    for (let cycle = 0; cycle < 3; cycle++) {
      await button('Create a room').click()
      await expect(button('Copy invite')).toBeVisible()
      await expect(page.getByRole('complementary')).toHaveCount(0)
      await expect(page.locator('video, meter')).toHaveCount(0)
      if (cycle === 0) {
        await button('Change layout').click()
        await button('Spotlight').click()
      }
      await button('Audio devices').click()
      if (cycle === 0) {
        await button('Turn sound off').click()
      }
      await expect(page.locator('.stage')).toHaveAttribute('data-layout', 'spotlight')
      await expect(button('Turn sound on')).toBeVisible()
      await page.keyboard.press('Escape')
      await button('Turn camera on').click()
      await expect(page.locator('video')).toHaveJSProperty('videoWidth', 1280)
      await button('Turn microphone on').click()
      await expect(button('Turn camera off')).toBeVisible()
      await expect(button('Mute microphones')).toBeVisible()
      await button('Leave').click()
      await button('Confirm leave').click()
      await expect(button('Preview camera')).toBeVisible()
      await expect(page.locator('video, meter')).toHaveCount(0)
      expect(await page.evaluate(() => window.capturedTracks.map(track => track.readyState)))
        .toEqual(Array(2 * (cycle + 1)).fill('ended'))
    }
    await button('Preview camera').click()
    await expect(page.locator('video')).toHaveJSProperty('videoWidth', 1280)
    await button('Stop camera').click()
    await button('Preview microphone').click()
    await page.waitForFunction(() => window.capturedTracks.length === 8)
    await button('Join room').click()
    await expect(button('Mute microphones')).toBeVisible()
    await expect(button('Turn camera on')).toBeVisible()
    expect(await page.evaluate(() => window.capturedTracks.filter(track => track.readyState === 'live')
      .map(track => track.kind))).toEqual(['audio'])
    await button('Call settings').click()
    await expect(button('End room')).toHaveCount(0)
    await expect(button('Replace invite')).toHaveCount(0)
    await expect(page.locator('video, meter:visible')).toHaveCount(0)
    await expect(page.getByRole('alert')).toHaveCount(0)
    await button('Leave').click()
    await button('Confirm leave').click()
    await expect(button('Preview microphone')).toBeVisible()
    expect(await page.evaluate(() => window.capturedTracks.every(track => track.readyState === 'ended'))).toBe(true)
  } finally {
    await client?.close()
    await rm(profile, {recursive: true, force: true, maxRetries: 3})
  }
})

async function withPair(run: (host: Page, guest: Page, hostClient: ElectronApplication) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'roomtone-pair-'))
  const clients: ElectronApplication[] = []
  async function joinRoom(name: string, invite?: string) {
    const client = await openClient(join(root, name), invite)
    clients.push(client)
    const page = await client.firstWindow()
    page.setDefaultTimeout(10000)
    await page.getByLabel('Your name').fill(name)
    await page.getByRole('button', {name: invite ? 'Join room' : 'Create a room', exact: true}).click()
    await page.waitForFunction(() => window.testInvite && typeof window.probe === 'function')
    return page
  }
  try {
    const host = await joinRoom('Alex')
    const guest = await joinRoom('Bea', await host.evaluate(() => window.testInvite))
    await expect(host.getByText('connected · 2 people')).toBeVisible()
    await run(host, guest, clients[0])
  } finally {
    await Promise.allSettled(clients.map(client => client.close()))
    await rm(root, {recursive: true, force: true, maxRetries: 3})
  }
}

async function openTileAudio(page: Page, name: string, stream = false) {
  const label = (stream ? 'Stream audio for ' : 'Audio for ') + name
  const trigger = page.getByRole('button', {name: label, exact: true})
  if (await page.locator(':popover-open').count()) await page.keyboard.press('Escape')
  await page.locator('figure').filter({has: trigger}).hover()
  await trigger.click()
}

async function expectMovingVideo(video: Locator) {
  await expect(video).toHaveCount(1)
  const frames = () => video.evaluate(element => (element as HTMLVideoElement).getVideoPlaybackQuality().totalVideoFrames)
  const initial = await frames()
  await expect.poll(frames, {timeout: 15000}).toBeGreaterThan(initial + 2)
}

test('screen sound starts by default and a muted share waits for unmute before capture', async () => {
  await withPair(async (host, guest, hostClient) => {
    // Replace only the OS capture boundaries. The worklet, WebRTC and receiver mixer stay real.
    await hostClient.evaluate(({ipcMain}) => {
      for (const name of ['screens', 'select-screen', 'apps', 'start-capture', 'stop-capture']) {
        ipcMain.removeHandler(name)
      }
      ipcMain.handle('screens', () => ({ok: true, value: [{id: 'window:1:0', label: 'Presentation', thumbnail: ''}]}))
      ipcMain.handle('select-screen', () => ({ok: true}))
      const capture = {starts: 0, active: false}
      Object.assign(globalThis, {capture})
      ipcMain.handle('apps', () => ({ok: false, error: 'Unexpected app discovery'}))
      const samples = new Float32Array(960 * 2)
      for (let frame = 0; frame < 960; frame++) {
        samples[frame * 2] = samples[frame * 2 + 1] = 0.16 * Math.sin(2 * Math.PI * 1100 * frame / 48000)
      }
      let timer: ReturnType<typeof setInterval>
      ipcMain.handle('start-capture', ({sender}, id: string, target: string) => {
        if (target !== 'system') return {ok: false, error: 'Expected system audio'}
        if (capture.active) return {ok: false, error: 'Duplicate capture'}
        capture.starts++
        capture.active = true
        timer = setInterval(() => sender.send('samples', id, samples.buffer), 20)
        sender.once('destroyed', () => clearInterval(timer))
        return {ok: true}
      })
      ipcMain.handle('stop-capture', () => {
        clearInterval(timer)
        capture.active = false
        return {ok: true}
      })
    })
    await host.evaluate(() => {
      Object.defineProperty(navigator.mediaDevices, 'getDisplayMedia', {
        value: () => navigator.mediaDevices.getUserMedia({video: true}),
      })
    })
    const button = (name: string) => host.getByRole('button', {name, exact: true})
    const capture = () => hostClient.evaluate(() =>
      (globalThis as unknown as {capture: {starts: number; active: boolean}}).capture)
    const startScreen = async (withSound: boolean) => {
      await button('Share screen').click()
      await host.getByRole('radio', {name: 'Presentation'}).check()
      const sound = host.getByRole('checkbox', {name: /Share sound/})
      if (withSound) await expect(sound).toBeChecked()
      else await sound.uncheck()
      await button('Start sharing').click()
      await expectMovingVideo(guest.locator('video'))
      await expect(guest.locator('video')).toHaveCSS('transform', 'none')
    }
    const expectAudio = async () => {
      await expect.poll(() => guest.evaluate(() => {
        const rows = window.probe()
        return rows.length === 1 && rows[0].label === 'Stream sound' && rows[0].playing && rows[0].tones[3] > 0.06
      }), {timeout: 12000}).toBe(true)
    }
    const stopScreen = async () => {
      await button('Stop sharing').click()
      await expect(guest.locator('video')).toHaveCount(0)
      await expect.poll(() => guest.evaluate(() => window.probe().length)).toBe(0)
      await expect.poll(async () => (await capture()).active).toBe(false)
    }
    await startScreen(true)
    await expectAudio()
    await expect(host.locator('figure[data-kind=share] .tile-audio')).toHaveCount(0)
    const activity = button('Mute stream sound').locator('.audio-activity')
    await expect.poll(() => activity.evaluate(el => Number(getComputedStyle(el).opacity))).toBeGreaterThan(0.5)
    await button('Mute stream sound').click()
    await expect(activity).toHaveCount(0)
    await expect.poll(() => guest.evaluate(() => {
      const rows = window.probe()
      return rows.length === 1 && rows[0].rms < 0.0001
    })).toBe(true)
    await expectMovingVideo(guest.locator('video'))
    await button('Unmute stream sound').click()
    await expectAudio()
    await expect(activity).toHaveCount(1)
    await stopScreen()
    const starts = (await capture()).starts
    await startScreen(false)
    await expect(button('Unmute stream sound')).toBeVisible()
    await expect.poll(() => guest.evaluate(() => {
      const rows = window.probe()
      return rows.length === 1 && rows[0].label === 'Stream sound' && rows[0].rms === 0
    })).toBe(true)
    expect(await capture()).toEqual({starts, active: false})
    await button('Unmute stream sound').click()
    await expectAudio()
    await button('Turn microphone on').click()
    await button('Mute microphones').click()
    await expect.poll(() => guest.evaluate(() => {
      const rows = window.probe()
      return rows.length === 2 && rows.some(row => row.tones[3] > 0.06) && rows.some(row => row.rms < 0.0001)
    })).toBe(true)
    await button('Audio devices').click()
    await button('Turn microphones off').click()
    await host.keyboard.press('Escape')
    await expectAudio()
    await stopScreen()
    await button('Share screen').click()
    await expect(host.getByRole('checkbox', {name: /Share sound/})).not.toBeChecked()
    await button('Cancel').click()
    await expect(host.getByRole('alert')).toHaveCount(0)
  })
})

test('simultaneous camera and microphone starts deliver a single live feed in each direction', async () => {
  await withPair(async (host, guest) => {
    const pages = [host, guest]
    const click = (page: Page, name: string) => page.getByRole('button', {name, exact: true}).click()
    const remoteCamera = (page: Page) => page.locator('figure[aria-label="' + (page === host ? 'Bea' : 'Alex') + '"] video')
    const expectMic = async (page: Page) => {
      await expect.poll(() => page.evaluate(() => {
        const rows = window.probe()
        return rows.length === 1 && rows[0].playing && rows[0].rms > 0.001
      }), {timeout: 12000, intervals: [100]}).toBe(true)
    }
    await Promise.all(pages.map(page => click(page, 'Turn camera on')))
    await Promise.all(pages.map(page => click(page, 'Turn microphone on')))
    await click(host, 'Camera devices')
    await expect(host.getByRole('combobox', {name: 'Camera', exact: true})).toBeEnabled()
    await click(host, 'Audio devices')
    await expect(host.getByRole('combobox', {name: 'Microphone', exact: true})).toBeEnabled()
    await expect(host.getByRole('combobox', {name: 'Output', exact: true})).toBeEnabled()
    await host.keyboard.press('Escape')
    await expect(host.getByRole('button', {name: /^(Sources|Audio)$/})).toHaveCount(0)
    await Promise.all(pages.map(async page => {
      await openTileAudio(page, page === host ? 'Bea' : 'Alex')
      await expect(page.locator('[data-source]')).toHaveCount(1)
      await expect(page.locator('figure[data-kind=person] video')).toHaveCount(2)
      await expectMovingVideo(remoteCamera(page))
      await expectMic(page)
    }))
    await click(host, 'Turn camera off')
    await expect(remoteCamera(guest)).toHaveCount(0)
    await Promise.all(pages.map(expectMic))
    await click(host, 'Turn camera on')
    await Promise.all(pages.map(async page => {
      await expect(page.locator('figure[data-kind=person] video')).toHaveCount(2)
      await expectMovingVideo(remoteCamera(page))
      await expectMic(page)
    }))
  })
})

test('camera and microphone toggles preserve the other live feed without renegotiation', async () => {
  await withPair(async (host, guest) => {
    const click = (name: string) => host.getByRole('button', {name, exact: true}).click()
    const camera = guest.locator('figure[aria-label="Alex"] video')
    // Chromium's fake microphone emits intermittent beeps. Feed the real call
    // a continuous signal with no connection to the system audio output.
    const tone = await host.evaluateHandle(async () => {
      const context = new AudioContext({sampleRate: 48000})
      const oscillator = context.createOscillator()
      oscillator.frequency.value = 440
      const output = context.createMediaStreamDestination()
      oscillator.connect(output)
      oscillator.start()
      await context.resume()
      const devices = navigator.mediaDevices
      const capture = devices.getUserMedia.bind(devices)
      Object.defineProperty(devices, 'getUserMedia', {value: (constraints: MediaStreamConstraints) =>
        constraints.audio ? Promise.resolve(output.stream) : capture(constraints)})
      return context
    })
    await click('Turn microphone on')
    await expect.poll(() => guest.evaluate(() => window.probe()[0]?.tones[0] ?? 0), {timeout: 15000}).toBeGreaterThan(0.05)
    const offers = await host.evaluateHandle(() => {
      const state = {count: 0}
      RTCPeerConnection.prototype.createOffer = new Proxy(RTCPeerConnection.prototype.createOffer, {
        apply(target, receiver, args) {
          state.count++
          return Reflect.apply(target, receiver, args)
        },
      })
      return state
    })
    const audio = await guest.evaluateHandle(() => {
      const state = {samples: 0, missing: 0, silent: 0}
      const timer = setInterval(() => {
        const [mic] = window.probe()
        state.samples++
        if (!mic?.playing) state.missing++
        else if (mic.rms < 0.001) state.silent++
      }, 20)
      return {state, timer}
    })
    await click('Turn camera on')
    await expectMovingVideo(camera)
    await click('Turn camera off')
    await expect(camera).toHaveCount(0)
    await click('Turn camera on')
    await expectMovingVideo(camera)
    const result = await audio.evaluate(({state, timer}) => {
      clearInterval(timer)
      return state
    })
    expect(result.samples).toBeGreaterThan(0)
    expect(result.missing).toBe(0)
    expect(result.silent).toBe(0)

    const video = await camera.elementHandle()
    await click('Mute microphones')
    await expect.poll(() => guest.evaluate(() => window.probe()[0]?.rms)).toBeLessThan(0.0001)
    await expectMovingVideo(camera)
    await click('Unmute microphones')
    await expect.poll(() => guest.evaluate(() => window.probe()[0]?.rms ?? 0)).toBeGreaterThan(0.001)
    await expectMovingVideo(camera)
    expect(await camera.evaluate((current, original) => current === original, video)).toBe(true)
    expect(await offers.evaluate(state => state.count)).toBe(0)
    await tone.evaluate(context => context.close())
  })
})

test('silent room with independent mixes, recovery and five participants', async () => {
  const soakSeconds = Number(process.env.ROOMTONE_SOAK_SECONDS ?? 0)
  if (!Number.isInteger(soakSeconds) || soakSeconds < 0 || soakSeconds > 7200) throw Error('Invalid soak time')
  // The five-client phase adds four camera encoders per local client.
  // Budget separately for setup and teardown around the optional soak.
  test.setTimeout(240000 + soakSeconds * 1000)
  const clients: ElectronApplication[] = []
  const profiles: string[] = []
  async function launch(name: string, invite?: string, preview = false) {
    const profile = await mkdtemp(join(tmpdir(), 'roomtone-'))
    profiles.push(profile)
    const client = await openClient(profile, invite, process.env.ROOMTONE_TEST_WINDOWS ?? 'inactive')
    clients.push(client)
    const page = await client.firstWindow({timeout: 10000})
    page.setDefaultTimeout(10000)
    page.on('pageerror', error => console.error(name, error.message))
    await page.getByLabel('Your name').fill(name)
    if (preview) {
      await page.getByLabel('Invitation').fill('bad link')
      await page.getByRole('button', {name: 'Join room', exact: true}).click()
      await expect(page.getByRole('alert')).toContainText('Enter a Roomtone invitation')
      await page.getByLabel('Invitation').fill('a'.repeat(32))
      await page.getByRole('button', {name: 'Join room', exact: true}).click()
      await expect(page.getByRole('alert')).toContainText('Invalid or expired invite')
      await expect(page.getByRole('alert')).toHaveCount(1)
      await page.getByRole('button', {name: 'Expand (2)', exact: true}).click()
      const history = page.getByRole('list', {name: 'Error history'})
      await expect(history.getByRole('listitem')).toHaveCount(2)
      expect(await history.evaluate(el => getComputedStyle(el).userSelect)).toBe('text')
      await page.getByRole('button', {name: 'Collapse', exact: true}).click()
      await page.getByRole('button', {name: 'Dismiss', exact: true}).click()
      await expect(page.getByRole('alert')).toHaveCount(0)
      await page.getByLabel('Invitation').clear()
      await page.getByRole('button', {name: 'Preview camera', exact: true}).click()
      await expect(page.locator('video')).toHaveJSProperty('videoWidth', 1280)
      await page.getByRole('button', {name: 'Preview microphone', exact: true}).click()
      await expect(page.getByLabel('Microphone level')).toBeVisible()
      await expect(page.locator('video')).toHaveJSProperty('videoWidth', 1280)
      await page.getByRole('button', {name: 'Stop microphone', exact: true}).click()
      await page.getByRole('button', {name: 'Stop camera', exact: true}).click()
      await page.getByRole('button', {name: 'Test speaker', exact: true}).click()
      await expect(page.getByRole('button', {name: 'Test speaker', exact: true})).toBeVisible()
    }
    await page.evaluate(() => {
      const configurations: RTCConfiguration[] = []
      const Original = window.RTCPeerConnection
      window.RTCPeerConnection = class extends Original {
        constructor(config?: RTCConfiguration) {
          super(config)
          configurations.push(this.getConfiguration())
        }
        setConfiguration(config?: RTCConfiguration) {
          super.setConfiguration(config)
          configurations.push(this.getConfiguration())
        }
      }
      Object.assign(window, {configurations})
    })
    await page.getByRole('button', {name: invite ? 'Join room' : 'Create a room'}).click()
    await expect(page.getByRole('button', {name: 'Copy invite', exact: true})).toBeVisible({timeout: 15000})
    await page.waitForFunction(() => window.testInvite && typeof window.probe === 'function')
    const configs = await page.evaluate(() => (window as Window & {configurations?: RTCConfiguration[]}).configurations!)
    if (invite) expect(configs.length).toBeGreaterThan(0)
    expect(configs.flatMap(config => config.iceServers ?? [])).toEqual([])
    return page
  }
  const channel = (page: Page, label: string) => page.locator('[data-source="' + label + '"]')
  const panel = (page: Page, name: string) => page.getByRole('button', {name, exact: true}).click()
  const sending = (page: Page, label: string) => page.locator('[data-sending="' + label + '"]')
  const readings = (page: Page) => page.evaluate(() => window.probe())
  const expectSources = (page: Page, count: number) =>
    expect.poll(async () => (await readings(page)).length, {timeout: 15000}).toBe(count)
  async function signal(page: Page, label: string, tone: number) {
    await expect.poll(async () => {
      const row = (await readings(page)).find(item => item.label === label)
      return row?.playing && row.tones[tone] > 0.06 && row.tones.every((v, i) => i === tone || v < 0.03)
    }, {timeout: 12000}).toBe(true)
  }
  try {
    const sender = await launch('Alex', undefined, true)
    const invite = await sender.evaluate(() => window.testInvite)
    expect(invite).toMatch(/^roomtone:\/\/join\//)
    await clients[0].evaluate(({clipboard}) => {
      clipboard.writeText = async text => { Object.assign(globalThis, {copiedLink: text}) }
    })
    await sender.getByRole('button', {name: 'Copy invite', exact: true}).click()
    await expect(sender.getByRole('button', {name: 'Copied', exact: true})).toBeVisible()
    expect(await clients[0].evaluate(() => (globalThis as {copiedLink?: string}).copiedLink)).toBe(invite)
    const first = await launch('Bea', invite)
    await sender.getByRole('button', {name: 'Test movie', exact: true}).click()
    await expect(sender.getByRole('button', {name: 'Stop sharing', exact: true})).toBeVisible({timeout: 15000})
    const second = await launch('Chris', invite)
    await panel(first, 'Audio devices')
    const output = first.getByLabel('Output', {exact: true})
    if (await output.locator('option').count() > 1) {
      const device = await output.locator('option').nth(1).getAttribute('value')
      await openTileAudio(first, 'Alex')
      await channel(first, 'Mic A').getByRole('combobox').selectOption({index: 1})
      await expect.poll(async () => (await readings(first)).find(item => item.label === 'Mic A')?.sink).toBe(device)
      expect((await readings(first)).find(item => item.label === 'Mic B')?.sink).toBe('')
      await first.evaluate(async id => {
        const devices = navigator.mediaDevices
        const original = devices.enumerateDevices.bind(devices)
        const list = await original()
        Object.defineProperty(devices, 'enumerateDevices', {value: async () => list.filter(item => item.deviceId !== id), configurable: true})
        devices.dispatchEvent(new Event('devicechange'))
      }, device)
      await expect.poll(async () => (await readings(first)).find(item => item.label === 'Mic A')?.sink).toBe('default')
      await first.evaluate(() => {
        Reflect.deleteProperty(navigator.mediaDevices, 'enumerateDevices')
        navigator.mediaDevices.dispatchEvent(new Event('devicechange'))
      })
      await expect.poll(async () => (await readings(first)).find(item => item.label === 'Mic A')?.sink).toBe(device)
    }
    await first.keyboard.press('Escape')
    for (const listener of [first, second]) {
      // The share can arrive before the first frame, or temporarily be
      // represented by the paused tile. Keep the entire wait in one poll.
      const share = listener.locator('figure[data-kind=share] video')
      await expect.poll(() => share.evaluateAll(elements =>
        (elements[0] as HTMLVideoElement | undefined)?.videoWidth ?? 0), {timeout: 15000})
        .toBeGreaterThan(0).catch(async error => {
          console.log('Initial presentation', await listener.evaluate(() => ({
            video: document.querySelector('figure[data-kind=share]')?.textContent,
            error: document.querySelector('[role=alert]')?.textContent,
            audio: window.probe().map(({label, rms, playing}) => ({label, rms, playing})),
          })), await sender.evaluate(() => ['Bea', 'Chris'].map(name => window.testBandwidthState(name))))
          throw error
        })
      for (const [index, label] of ['Mic A', 'Mic B', 'Movie audio'].entries()) await signal(listener, label, index)
    }
    await Promise.all(clients.map(client => client.evaluate(({app}) => { app.getAppMetrics() })))
    const timing = await first.evaluate(async () => {
      const sample = window.measureMovie()
      await new Promise(resolve => setTimeout(resolve, 4200))
      sample.stop()
      return {pulses: sample.pulses, flashes: sample.flashes}
    })
    const sent = await sender.evaluate(() => window.movieTimestamps)
    const nearest = (points: number[], origin: number) => points.reduce((best, point) =>
      Math.abs(point - origin) < Math.abs(best - origin) ? point : best, Infinity)
    const offsets = timing.flashes.map(flash => nearest(timing.pulses, flash) - flash)
    expect(offsets.length).toBeGreaterThanOrEqual(2)
    expect(timing.pulses.length).toBeGreaterThanOrEqual(2)
    console.log('Movie timings in ms', {
      videoDelay: timing.flashes.map(flash => Math.round(flash - nearest(sent, flash))),
      audioDelay: timing.pulses.map(pulse => Math.round(pulse - nearest(sent, pulse))),
      audioMinusVideo: offsets.map(Math.round),
    })
    for (const client of clients) {
      console.log('Electron usage', await client.evaluate(({app}) => {
        const metrics = app.getAppMetrics()
        return {
          cpuPercent: metrics.reduce((sum, item) => sum + item.cpu.percentCPUUsage, 0),
          workingSetMB: Math.round(metrics.reduce((sum, item) => sum + item.memory.workingSetSize, 0) / 1024),
        }
      }))
    }
    await first.getByRole('button', {name: 'Test return', exact: true}).click()
    await signal(sender, 'Call return', 3)
    await first.getByRole('button', {name: 'Audio devices', exact: true}).click()
    await first.getByRole('button', {name: 'Turn sound off', exact: true}).click()
    await expect.poll(async () => (await readings(first)).every(item => item.rms === 0)).toBe(true)
    await first.getByRole('button', {name: 'Turn sound on', exact: true}).click()
    await first.keyboard.press('Escape')
    await signal(first, 'Mic A', 0)
    await openTileAudio(first, 'Alex')
    await channel(first, 'Mic B').getByRole('button', {name: 'Mute', exact: true}).click()
    await openTileAudio(first, 'Alex', true)
    await channel(first, 'Movie audio').getByRole('slider').fill('30')
    await first.keyboard.press('Escape')
    await first.evaluate(() => window.reconnect())
    await expect(first.getByText('connected · 3 people', {exact: true})).toBeVisible({timeout: 15000})
    await openTileAudio(first, 'Alex')
    await expect(channel(first, 'Mic B')).toHaveCount(1)
    await expect(channel(first, 'Mic B').getByRole('button', {name: 'Unmute', exact: true})).toBeVisible()
    await openTileAudio(first, 'Alex', true)
    await expect(channel(first, 'Movie audio').getByRole('slider')).toHaveValue('30')
    await panel(sender, 'Mute stream sound')
    await openTileAudio(second, 'Alex', true)
    await expect(channel(second, 'Movie audio').getByText('Muted by sender')).toBeVisible()
    await panel(sender, 'Unmute stream sound')
    await expect(channel(first, 'Movie audio').getByText('Muted by sender')).toHaveCount(0)
    await expect.poll(async () => {
      const a = await readings(first)
      const b = await readings(second)
      const volume = (rows: Reading[], label: string) => rows.find(row => row.label === label)?.rms ?? NaN
      const ratio = volume(a, 'Movie audio') / volume(b, 'Movie audio')
      if (Number.isFinite(ratio)) console.log('Movie gain', ratio, 'Muted mic RMS', volume(a, 'Mic B'))
      return ratio > 0.25 && ratio < 0.35 && volume(a, 'Mic B') < 0.0001 &&
        volume(b, 'Mic B') > 0.06 && volume(a, 'Mic A') > 0.06
    }).toBe(true)
    await panel(sender, 'Stop sharing')
    await expectSources(first, 2)
    await expect(first.locator('video')).toHaveCount(0)
    await signal(first, 'Mic A', 0)
    await panel(sender, 'Audio devices')
    await sending(sender, 'Mic A').getByRole('slider').fill('50')
    await expect.poll(async () => (await readings(first)).find(item => item.label === 'Mic A')?.rms ?? 0)
      .toBeGreaterThan(0.04)
    await expect.poll(async () => (await readings(first)).find(item => item.label === 'Mic A')?.rms ?? 1)
      .toBeLessThan(0.07)
    await sending(sender, 'Mic B').getByRole('button', {name: 'Mute', exact: true}).click()
    await sender.keyboard.press('Escape')
    await openTileAudio(second, 'Alex')
    await sender.getByRole('button', {name: 'Mute microphones', exact: true}).click()
    await expect(channel(second, 'Mic A').getByText('Muted by sender')).toBeVisible()
    await sender.getByRole('button', {name: 'Unmute microphones', exact: true}).click()
    await expect(channel(second, 'Mic B').getByText('Muted by sender')).toBeVisible()
    await expect(channel(second, 'Mic A').getByText('Muted by sender')).toHaveCount(0)
    if (process.platform === 'darwin' && process.env.ROOMTONE_VIRTUAL_TEST === '1') {
      const player = spawn('native/macos/virtual-player', ['440'])
      try {
        const [ready] = await once(player.stdout, 'data', {signal: AbortSignal.timeout(5000)})
        expect(ready.toString().trim()).toBe('BlackHole 2ch')
        // Only the restricted helper can feed system audio into an automated call.
        await clients[0].evaluate(({app, ipcMain}, pid) => {
          for (const name of ['screens', 'select-screen', 'start-capture', 'stop-capture']) ipcMain.removeHandler(name)
          ipcMain.handle('screens', () => ({ok: true, value: [{id: 'window:1:0', label: 'Presentation', thumbnail: ''}]}))
          ipcMain.handle('select-screen', () => ({ok: true}))
          const {spawn} = process.getBuiltinModule('node:child_process')!
          let helper: ReturnType<typeof spawn> | undefined
          ipcMain.handle('start-capture', ({sender}, id: string, target: string) => {
            if (target !== 'system' || helper) return {ok: false, error: 'Unexpected capture'}
            helper = spawn(app.getAppPath() + '/native/macos/test-capture', ['capture', 'system', String(process.pid), pid])
            helper.stdout!.on('data', (data: Buffer) => sender.send('samples', id, Uint8Array.from(data).buffer))
            sender.once('destroyed', () => helper?.kill())
            return {ok: true}
          })
          ipcMain.handle('stop-capture', () => {
            helper?.kill()
            helper = undefined
            return {ok: true}
          })
        }, String(player.pid))
        await sender.evaluate(() => {
          Object.defineProperty(navigator.mediaDevices, 'getDisplayMedia', {
            value: () => navigator.mediaDevices.getUserMedia({video: true}),
          })
        })
        await panel(sender, 'Share screen')
        await sender.getByRole('radio', {name: 'Presentation'}).check()
        await panel(sender, 'Start sharing')
        await signal(second, 'Stream sound', 0)
        const callPlayer = await clients[0].evaluate(async ({app}) => {
          const child = process.getBuiltinModule('node:child_process')!.spawn(
            app.getAppPath() + '/native/macos/virtual-player', ['1100'])
          app.once('will-quit', () => child.stdin.end())
          const [ready] = await process.getBuiltinModule('node:events')!.once(child.stdout, 'data',
            {signal: AbortSignal.timeout(5000)})
          if (ready.toString().trim() !== 'BlackHole 2ch') throw Error('Virtual output unavailable')
          return child.pid
        })
        await signal(sender, 'Call return', 3)
        const {stdout} = await promisify(execFile)('python3', [
          'native/macos/check_call.py', String(clients[0].process().pid), String(player.pid), String(callPlayer),
          process.env.ROOMTONE_UNRESTRICTED_TEST === '1' ? 'unrestricted' : 'restricted',
        ], {timeout: 15000})
        console.log(stdout.trim())
        await panel(sender, 'Stop sharing')
        // Bea's return audio remains live alongside Alex's two microphones.
        await expect.poll(async () => (await readings(second)).map(item => item.label).sort())
          .toEqual(['Call return', 'Mic A', 'Mic B'])
      } finally {
        player.stdin.end()
      }
    }
    for (const page of [first, sender]) {
      await panel(page, 'Audio devices')
      await panel(page, 'Turn microphones off')
      await page.keyboard.press('Escape')
    }
    await expectSources(second, 0)
    await sender.getByRole('button', {name: 'Turn camera on', exact: true}).click()
    await expect.poll(() => second.locator('video').evaluate(video => (video as HTMLVideoElement).videoWidth), {timeout: 15000})
      .toBeGreaterThan(0)
    await sender.getByRole('button', {name: 'Turn microphone on', exact: true}).click()
    await expectSources(second, 1)
    await expect(sender.getByRole('button', {name: 'Mute microphones', exact: true})).toBeVisible()
    await sender.getByRole('button', {name: 'Turn camera off', exact: true}).click()
    await expect(second.locator('video')).toHaveCount(0)
    await expectSources(second, 1)
    await panel(sender, 'Audio devices')
    await sender.getByRole('button', {name: 'Turn microphones off', exact: true}).click()
    await sender.keyboard.press('Escape')
    await expectSources(second, 0)
    await expect(second.locator('video')).toHaveCount(0)
    await panel(sender, 'Call settings')
    await sender.getByRole('button', {name: 'Replace invite', exact: true}).click()
    await panel(sender, 'Call settings')
    await expect.poll(async () => sender.evaluate(() => window.testInvite)).not.toBe(invite)
    const replacement = await sender.evaluate(() => window.testInvite)
    const tryJoin = (code: string) => sender.evaluate(async link => {
      try {
        await window.desktop.request('join', {transport: 'p2p', invite: link.split('/').pop()!, name: 'Guest'})
        return 'Joined'
      } catch (error) {
        return String(error)
      }
    }, code)
    expect(await tryJoin(invite)).toContain('Invalid or expired invite')
    const fourth = await launch('Drew', replacement)
    const fifth = await launch('Eli', replacement)
    await expect(first.getByText('connected · 5 people', {exact: true})).toBeVisible()
    expect(await tryJoin(replacement)).toContain('five participants')
    const participants = [sender, first, second, fourth, fifth]
    for (const page of participants) {
      // Allow the local renderer to finish WebRTC negotiations while the
      // five clients are encoding and decoding 20 camera streams.
      page.setDefaultTimeout(30000)
      // Five local clients encode 20 camera streams. Use the low-bandwidth
      // profile here; the dedicated three-client test checks 720p and 1080p.
      await panel(page, 'Call settings')
      await page.getByLabel('Camera resolution').selectOption('480')
      await page.getByLabel('Frame rate').selectOption('15')
      await page.getByLabel('Adjust quality to connection').uncheck()
      await panel(page, 'Call settings')
      await page.getByRole('button', {name: 'Turn camera on', exact: true}).click()
      await expect(page.locator('figure[data-local=true] video')).toBeVisible()
      await expect(page.getByRole('button', {name: 'Turn camera off', exact: true})).toBeEnabled()
      await page.getByRole('button', {name: 'Test return', exact: true}).click()
    }
    await expect(sender.locator('figure[data-kind=person] video')).toHaveCount(5, {timeout: 30000})
    await expectSources(sender, 4)
    await sender.getByRole('button', {name: 'Test movie', exact: true}).click()
    for (const page of participants) {
      await expect(page.locator('video')).toHaveCount(6, {timeout: 15000})
      await expectSources(page, page === sender ? 4 : 7)
    }
    await signal(fifth, 'Movie audio', 2)
    if (soakSeconds) {
      const start = Date.now()
      const measurements: number[] = []
      // The final participant has five cameras. Measure the actual paired video.
      while (Date.now() - start < soakSeconds * 1000) {
        const remaining = soakSeconds * 1000 - (Date.now() - start)
        const sample = await fifth.evaluate(async duration => {
          const measurement = window.measureMovie()
          await new Promise(resolve => setTimeout(resolve, duration))
          measurement.stop()
          return {pulses: measurement.pulses, flashes: measurement.flashes}
        }, Math.min(60000, remaining))
        const offsets: number[] = []
        for (const pulse of sample.pulses) {
          const offset = nearest(sample.flashes, pulse) - pulse
          if (Math.abs(offset) < 500) offsets.push(offset)
        }
        measurements.push(...offsets)
        console.log('Audio and video samples', sample.pulses.length, sample.flashes.length,
          'matched', offsets.length, 'video minus audio (ms)', offsets.map(Math.round))
        await expect(fifth.locator('video')).toHaveCount(6)
        await expectSources(fifth, 7)
        await signal(fifth, 'Movie audio', 2)
        const memory = await Promise.all(clients.map(client => client.evaluate(({app}) =>
          Math.round(app.getAppMetrics().reduce((sum, item) => sum + item.memory.workingSetSize, 0) / 1024))))
        console.log('Elapsed seconds', Math.round((Date.now() - start) / 1000), 'working sets MB', memory)
      }
      console.log('Video minus audio offsets (ms)', measurements.slice(0, 20).map(Math.round))
      expect(measurements.length).toBeGreaterThanOrEqual(soakSeconds * 0.8)
      const p95 = measurements.map(Math.abs).sort((a, b) => a - b)[Math.ceil(measurements.length * 0.95) - 1]
      console.log('Absolute movie offset p95 (ms)', p95, 'samples', measurements.length)
      expect.soft(p95).toBeLessThanOrEqual(100)
    }
    await panel(sender, 'Stop sharing')
    await expect(sender.locator('figure[data-kind=share]')).toHaveCount(0)
    const camera = sender.getByRole('button', {name: 'Turn camera off', exact: true})
    await expect(camera).toBeEnabled().catch(async error => {
      // Only include source lifecycle events from this synthetic profile.
      const events = await clients[0].evaluate(({app}) => {
        const fs = process.getBuiltinModule('node:fs')!
        const file = process.getBuiltinModule('node:path')!.join(app.getPath('userData'), 'roomtone.log')
        return fs.readFileSync(file, 'utf8').split('\n').filter(line => / source (camera|share) /.test(line)).slice(-10)
      })
      console.log('Presenter after stopping share', events, await sender.evaluate(() => ({
        camera: !!document.querySelector('figure[data-local=true] video'),
        control: document.querySelector('.device-pair button')?.getAttribute('aria-label'),
        error: document.querySelector('[role=alert]')?.textContent,
      })))
      throw error
    })
    await camera.click()
    await panel(sender, 'Audio devices')
    await panel(sender, 'Turn microphones off')
    await sender.keyboard.press('Escape')
    await expect(fifth.locator('video')).toHaveCount(4)
    await expectSources(fifth, 3)
    await panel(sender, 'Call settings')
    await sender.getByRole('button', {name: 'End room', exact: true}).click()
    await expect(fourth.getByText('Join a call')).toBeVisible()
    await expect(fifth.getByText('Join a call')).toBeVisible()
    await expect(second.getByText('Join a call')).toBeVisible()
  } finally {
    await Promise.allSettled(clients.map(client => client.close()))
    await Promise.all(profiles.map(profile => rm(profile, {recursive: true, force: true})))
  }
})
