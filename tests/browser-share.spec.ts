import {test, expect, chromium, _electron as electron, type Page, type ElectronApplication} from '@playwright/test'
import {randomUUID} from 'node:crypto'
import {appendFile, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import remote from '../deploy/cloudflare/remote.json' with {type: 'json'}
import type {RoomReply} from '../apps/desktop/src/contracts'

const role = process.env.ROOMTONE_SHARE_ROLE
const file = process.env.ROOMTONE_SHARE_FILE
const native = process.env.ROOMTONE_BROWSER_TEST === '1'
const testDisplay = process.env.ROOMTONE_TEST_DISPLAY === '1'
const sender = process.env.ROOMTONE_SHARE_SENDER
const surface = process.env.ROOMTONE_SHARE_SURFACE
const crossVM = process.env.ROOMTONE_CROSS_VM === '1' && process.env.GITHUB_ACTIONS === 'true' &&
  process.env.RUNNER_ENVIRONMENT === 'github-hosted'
const evidence = process.env.ROOMTONE_MONITOR_EVIDENCE === '1' && process.env.RUNNER_ENVIRONMENT === 'github-hosted'
const shot = (page: Page, name: string) => page.screenshot({path: 'evidence/' + name + '.png', scale: 'css', timeout: 5000})
// Two independently positioned windows prove that a display capture includes
// more than the active window. The separate fullscreen-window case uses F11.
const monitor = evidence || (surface === 'display' && !crossVM)
const windowFullscreen = surface === 'window' && process.env.ROOMTONE_FULLSCREEN_WINDOW === '1'
const button = (page: Page, name: string) => page.getByRole('button', {name, exact: true})
const share = (page: Page) => page.locator('figure[data-kind=share] video')
const timeout = 45000
const micOn = (page: Page) => page.getByRole('button', {name: /^(Turn microphone on|Unmute microphones)$/}).click()

async function report(message: string) {
  if (crossVM && process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, message + '\n\n')
}

async function open(profile: string, name: string) {
  const title = 'RoomtoneProbe' + randomUUID().replaceAll('-', '')
  const client = await electron.launch({
    args: ['.', '--user-data-dir=' + profile,
      ...(crossVM && role === 'host' ? [] : ['--mute-audio']),
      ...(surface ? [] : ['--use-fake-device-for-media-stream'])],
    env: {...process.env, ROOMTONE_TEST: '1', ROOMTONE_TEST_WINDOW: title,
      ROOMTONE_SERVER: role ? remote.roomServer : 'http://127.0.0.1:9787'},
  })
  try {
    const page = await client.firstWindow({timeout})
    page.setDefaultTimeout(timeout)
    page.on('pageerror', error => console.error(name, error.message))
    page.on('console', message => {
      if (message.type() === 'error') console.error(name, message.text().replace(/[A-Za-z0-9_-]{32,}/g, '[redacted]'))
    })
    expect(await client.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows()[0].webContents.isAudioMuted())).toBe(true)
    if (crossVM) {
      await page.evaluate(() => {
        const Original = window.RTCPeerConnection
        window.RTCPeerConnection = class extends Original {
          constructor(config?: RTCConfiguration) {
            super(config)
            Object.assign(window, {testConnection: this})
            this.addEventListener('connectionstatechange', () => console.log('Media connection', this.connectionState))
          }
        }
      })
      page.on('console', message => {
        if (message.text().startsWith('Media connection ')) console.log(message.text())
      })
    }
    // Generate a distinct input at the microphone boundary, without opening a physical device.
    await page.evaluate(() => {
      const devices = navigator.mediaDevices
      const original = devices.getUserMedia.bind(devices)
      devices.getUserMedia = async constraints => {
        if (!constraints?.audio) return original(constraints)
        const context = new AudioContext()
        const tone = context.createOscillator()
        const gain = context.createGain()
        const output = context.createMediaStreamDestination()
        tone.frequency.value = 440
        gain.gain.value = 0.15
        tone.connect(gain).connect(output)
        tone.start()
        await context.resume()
        return output.stream
      }
    })
    await page.getByLabel('Your name').fill(name)
    return {client, page, title}
  } catch (error) {
    await client.close()
    throw error
  }
}

async function joinRoom(page: Page, invite: string) {
  // Keep the private link out of command arguments and Playwright action logs.
  await page.getByLabel('Invitation').evaluate((input: HTMLInputElement, code) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, code)
    input.dispatchEvent(new Event('input', {bubbles: true}))
  }, invite)
  await button(page, 'Join room').click()
  await page.waitForFunction(() => typeof window.probe === 'function')
}

async function present({page, title, client}: Awaited<ReturnType<typeof open>>, display = false) {
  const endpoint = process.platform === 'win32' && process.env.ROOMTONE_TEST_ENDPOINT === '1'
  const tabAudio = await page.evaluate(() => window.desktop.tabAudio)
  console.log('Presenter', process.platform, display ? 'display' : 'window',
    tabAudio ? 'browser tab audio' : endpoint ? 'test endpoint loopback' : 'native system capture')
  if (surface) {
    const expected = process.env.ROOMTONE_EXPECT_AUDIO ?? 'tab'
    expect(['tab', 'system']).toContain(expected)
    expect(tabAudio, 'Unexpected Windows capture path').toBe(expected === 'tab')
    expect(endpoint).toBe(false)
  }
  const channel = process.env.ROOMTONE_BROWSER || 'chrome'
  const args = ['--disable-background-timer-throttling']
  if (tabAudio) args.push('--auto-select-tab-capture-source-by-title=' + title)
  if (display && !monitor) args.push('--start-fullscreen')
  if (display && surface) args.push('--disable-gpu', '--disable-direct-composition', '--window-position=0,0')
  if (surface && process.platform === 'win32') {
    // Muting Chrome also mutes its captured tab. Only a verified virtual
    // output on a disposable runner may render this synthetic signal.
    const {execFileSync} = await import('node:child_process')
    execFileSync(process.execPath, ['tests/windows-loopback.mjs', 'verify-output'], {
      env: {...process.env, ROOMTONE_WINDOWS_LOOPBACK_TEST: '1'}, stdio: 'inherit',
    })
  }
  const browser = await chromium.launch({channel, headless: false, args})
  try {
    const context = await browser.newContext({viewport: display ? null : {width: 800, height: 450}})
    const source = await context.newPage()
    await source.goto(pathToFileURL(resolve('tests/fixtures/share.html')).href + '#' + title)
    await expect(source).toHaveTitle(title)
    let side: Page | undefined
    if (monitor) {
      const session = await context.newCDPSession(source)
      const {windowId} = await session.send('Browser.getWindowForTarget')
      const screen = await source.evaluate(() => ({width: window.screen.width, height: window.screen.height}))
      const half = Math.floor(screen.width / 2)
      const size = {top: 0, width: half, height: screen.height}
      await session.send('Browser.setWindowBounds', {windowId, bounds: {...size, left: 0}})
      side = await (await browser.newContext({viewport: null})).newPage()
      await side.setContent('<body style="background:#1564e8;color:white;font:36px sans-serif"><h2>Second window</h2></body>')
      const second = await side.context().newCDPSession(side)
      const other = await second.send('Browser.getWindowForTarget')
      expect(other.windowId).not.toBe(windowId)
      await second.send('Browser.setWindowBounds', {windowId: other.windowId, bounds: {...size, left: half}})
      await source.evaluate(() => {
        document.body.insertAdjacentHTML('afterbegin','<h2 style="font:36px sans-serif">First window</h2>')
      })
      console.log('Expected monitor layout', screen)
      if (evidence) {
        await shot(source, '03-first-window')
        await shot(side, '04-second-window')
      }
    }
    if ((display && surface && !monitor) || windowFullscreen) {
      await source.evaluate(() => {
        document.querySelector('button')!.addEventListener('click', () => {
          void document.documentElement.requestFullscreen()
        }, {once: true})
      })
    }
    console.log('Browser ready')
    if (tabAudio || surface) {
      // Keep any companion page inside the isolated test profile.
      await client.evaluate(({shell}) => {
        shell.openExternal = async url => { Object.assign(globalThis, {tabPage: url}) }
      })
    }
    if (display && surface && process.env.RUNNER_ENVIRONMENT === 'github-hosted') {
      // The first WebRTC connection can open a Windows network prompt. The
      // test runner dismisses it before sharing.
      const {execFileSync} = await import('node:child_process')
      execFileSync('pwsh', ['-NoProfile', '-File', 'tests/windows-display.ps1', '-Dismiss'])
    }
    await micOn(page)
    // The test picker exposes only the uniquely named browser and the
    // display. Use the actual picker result: a second enumeration can cancel
    // a pending request, and the OS can rename the screen between requests.
    await button(page, 'Share screen').click()
    const picker = page.getByRole('dialog', {name: 'Share screen'})
    await expect(picker).toBeVisible({timeout})
    const radio = display
      ? picker.locator('label').filter({hasNotText: title}).getByRole('radio')
      : picker.getByRole('radio', {name: title, exact: true})
    await expect(radio).toHaveCount(1, {timeout})
    await expect(radio).toBeVisible()
    console.log('Picker ready', display ? 'display' : 'window')
    if (evidence) await shot(page, '01-picker')
    await radio.check()
    if (evidence) {
      await page.mouse.move(0, 0)
      await shot(page, '02-selected-display')
    }
    console.log('Selected capture source')
    const sound = page.getByRole('checkbox', {name: 'Share sound', exact: true})
    await expect(sound).toBeChecked()
    if (tabAudio && display) await sound.uncheck()
    // Prime the browser's audio session before opening the native loopback.
    await source.bringToFront()
    if (!tabAudio && !windowFullscreen) await button(source, 'Play test signal').click()
    await button(page, 'Start sharing').click()
    if (tabAudio && display) await button(page, 'Unmute stream sound').click()
    await expect(button(page, 'Mute stream sound')).toBeVisible({timeout})
    if (crossVM) await page.evaluate(() => window.desktop.setFloatingPip(false))
    const readUrl = () => client.evaluate(() => (globalThis as {tabPage?: string}).tabPage)
    if (tabAudio) {
      await expect.poll(async () => !!await readUrl(), {timeout}).toBe(true)
      const companion = await source.context().newPage()
      await companion.goto((await readUrl())!)
      await button(companion, 'Share tab audio').click()
      await expect(companion.getByRole('status')).toHaveText('Tab audio is sharing', {timeout})
      console.log('Browser confirmed tab audio')
    }
    if (tabAudio || windowFullscreen || (display && surface)) {
      await source.bringToFront()
      if (display && surface) {
        // Keep the receiver and presenter out of the shared desktop, even when
        // Windows refuses to raise a browser started by a background process.
        await client.evaluate(({BrowserWindow}) => {
          const win = BrowserWindow.getAllWindows()[0]
          win.webContents.setBackgroundThrottling(false)
          win.hide()
        })
        if (side) {
          // Reassert both positions after the system dialog has been dismissed.
          // Chrome can restore the previous window bounds when raised.
          for (const [index, panel] of [side, source].entries()) {
            const session = await panel.context().newCDPSession(panel)
            const {windowId} = await session.send('Browser.getWindowForTarget')
            const {width, height} = await panel.evaluate(() => ({width: screen.width, height: screen.height}))
            const half = Math.floor(width / 2)
            await session.send('Browser.setWindowBounds', {windowId, bounds: {top: 0, left: index ? 0 : half, width: half, height}})
            await panel.bringToFront()
          }
        } else {
          const session = await source.context().newCDPSession(source)
          const {windowId} = await session.send('Browser.getWindowForTarget')
          await session.send('Browser.setWindowBounds', {windowId, bounds: {windowState: 'normal'}})
          await session.send('Browser.setWindowBounds', {windowId, bounds: {windowState: 'fullscreen'}})
        }
        await source.bringToFront()
      }
      if (tabAudio || windowFullscreen) await button(source, 'Play test signal').click()
      if (windowFullscreen) {
        await expect.poll(() => source.evaluate(() => !!document.fullscreenElement)).toBe(true)
      }
    }
    await expect(button(source, 'Playing')).toBeVisible()
    if (display && surface) {
      console.log('Desktop preview', await client.evaluate(async ({desktopCapturer}) => {
        const samples = []
        for (let frame = 0; frame < 5; frame++) {
          await new Promise(resolve => setTimeout(resolve, 300))
          const sources = await desktopCapturer.getSources({types: ['screen'], thumbnailSize: {width: 64, height: 48}})
          samples.push(sources.map(({thumbnail}) => {
            const {width, height} = thumbnail.getSize()
            const offset = (Math.floor(height / 2) * width + Math.floor(width / 2)) * 4
            return {width, height, center: [...thumbnail.toBitmap().subarray(offset, offset + 3)]}
          }))
        }
        return JSON.stringify(samples)
      }))
    }
    if (surface) console.log('Browser surface', await source.evaluate(() => ({
      fullscreen: !!document.fullscreenElement, width: innerWidth, height: innerHeight, screen: [screen.width, screen.height], focus: document.hasFocus(),
    })))
    if (crossVM) {
      await expect.poll(() => page.evaluate(() => window.probe().some(row =>
        row.label === 'Call return' && row.playing && row.tones[3] > 0.06)), {timeout}).toBe(true)
      await report('Windows received the 1100 Hz return')
      const {execFileSync} = await import('node:child_process')
      execFileSync(process.execPath, ['tests/windows-loopback.mjs', 'verify-output'], {
        env: {...process.env, ROOMTONE_WINDOWS_LOOPBACK_TEST: '1'}, stdio: 'inherit', timeout: 15000,
      })
      const presenter = await client.browserWindow(page)
      const pid = await client.evaluate(() => process.pid)
      await presenter.evaluate(win => {
        win.setContentProtection(true)
        win.showInactive()
        win.webContents.setAudioMuted(false)
      })
      try {
        await page.waitForTimeout(500)
        const status = await presenter.evaluate(win => ({
          audible: win.webContents.isCurrentlyAudible(), muted: win.webContents.isAudioMuted()
        }))
        await report('Presenter playback state ' + JSON.stringify(status))
        expect(status.muted).toBe(false)
        execFileSync(process.execPath, ['tests/windows-loopback.mjs', String(pid)], {
          env: {...process.env, ROOMTONE_WINDOWS_LOOPBACK_TEST: '1'}, stdio: 'inherit', timeout: 15000,
        })
      } finally {
        await presenter.evaluate(win => {
          win.webContents.setAudioMuted(true)
          win.hide()
        })
        await source.bringToFront()
      }
      // Signal that the positive control has completed before the viewer reconnects.
      await button(page, 'Mute microphones').click()
      await expect(button(page, 'Unmute microphones')).toBeVisible()
      await page.waitForTimeout(1500)
      await micOn(page)
    }
    // The viewer acknowledges the checks by muting the existing return track
    // or, in the single-machine test, by opening its microphone.
    await expect.poll(() => page.evaluate(cross => window.probe().some(row =>
      cross ? row.label === 'Call return' && row.rms < 0.0001 : row.tones[0] > 0.05), crossVM),
      {timeout: timeout + 10000}).toBe(true)
    if (surface && !tabAudio) expect(await readUrl(), 'System capture opened a browser companion').toBeUndefined()
    await button(page, 'Stop sharing').click()
    await expect(share(page)).toHaveCount(0)
    await button(page, 'Mute microphones').click()
    await expect(button(page, 'Unmute microphones')).toBeVisible()
  } finally {
    await browser.close()
  }
}

async function checkMedia(page: Page) {
  const video = share(page)
  await expect(video).toBeVisible({timeout: 75000})
  const markers = new Set<string>()
  const samples = new Set<string>()
  const videoCheck = expect.poll(async () => {
    const marker = await video.evaluate((element: HTMLVideoElement, evidence) => {
      if (!element.videoWidth) return ''
      const ctx = document.createElement('canvas').getContext('2d')!
      ctx.drawImage(element, element.videoWidth * (evidence ? 0.15 : 0.5), element.videoHeight / 2, 1, 1, 0, 0, 1, 1)
      const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data
      if (evidence) {
        ctx.drawImage(element, element.videoWidth * 0.85, element.videoHeight / 2, 1, 1, 0, 0, 1, 1)
        const [rightR, rightG, rightB] = ctx.getImageData(0, 0, 1, 1).data
        // Compare channels so Windows dimming cannot turn a blue test window
        // into a false failure. Still require both independent regions.
        if (rightB < 90 || rightB < 1.8 * rightG || rightB < 3 * rightR) return [r,g,b,rightR,rightG,rightB].join(',')
        if (g > 90 && g > 2 * r && g > 2 * b) return 'green'
        if (r > 90 && b > 65 && r > 2 * g && b > 2 * g) return 'magenta'
        return [r,g,b,rightR,rightG,rightB].join(',')
      }
      return g > 150 && r < 80 ? 'green' : r > 150 && b > 100 && g < 80 ? 'magenta' : [r,g,b].join(',')
    }, monitor || crossVM)
    if (marker === 'green' || marker === 'magenta') markers.add(marker)
    else if (marker && samples.size < 5) samples.add(marker)
    return markers.size
  }, {timeout, message: 'Expected both changing browser colors in decoded video'}).toBe(2)
    .finally(() => { if (surface) console.log('::notice::Viewer colors ' + [...markers].join(',') + ' other pixels ' + [...samples].join(' / ')) })
    .then(() => console.log('Decoded both browser colors'))
  const peaks = {microphone: 0, browser: 0, leakage: 0}
  let matches = 0
  const audioCheck = expect.poll(async () => {
    const rows = await page.evaluate(() => window.probe())
    const stream = rows.find(row => row.label === 'Stream sound')
    const mic = rows.find(row => row.label !== 'Stream sound')
    peaks.microphone = Math.max(peaks.microphone, mic?.tones[0] ?? 0)
    peaks.browser = Math.max(peaks.browser, stream?.tones[2] ?? 0)
    peaks.leakage = Math.max(peaks.leakage, stream?.tones[0] ?? 0)
    // Browser capture can follow the OS volume. Require a sustained, distinct
    // 880 Hz tone, rather than mistaking a transient or microphone bleed for it.
    const microphone = !!mic && mic.tones[0] > 0.05 && mic.tones[2] < 0.01
    const browser = !!stream && stream.tones[2] > 0.003 && stream.tones[2] > 5 * stream.tones[0] &&
      stream.tones[2] > stream.rms
    matches = microphone && browser && (!crossVM || rows.length === 2) ? matches + 1 : 0
    return matches
  }, {timeout, message: 'Expected independent 440 Hz mic and 880 Hz browser audio at the receiver'})
    .toBeGreaterThanOrEqual(3).finally(() => console.log('Receiver peaks', peaks))
    .then(() => console.log('Received 440 Hz microphone and 880 Hz stream sound'))
  const results = await Promise.allSettled([videoCheck, audioCheck])
  await report('Screen ' + results[0].status + ' • Audio ' + results[1].status +
    ' • Colors ' + [...markers].join(', ') + ' • Peaks ' + JSON.stringify(peaks))
  for (const result of results) {
    if (result.status === 'rejected') throw result.reason
  }
}

async function receive(page: Page, client?: ElectronApplication) {
  const video = share(page)
  await checkMedia(page)
  if (crossVM) {
    await button(page, 'Test return').click()
    const leakage = await page.evaluate(async () => {
      let peak = 0
      let missed = 0
      for (let n = 0; n < 80; n++) {
        const stream = window.probe(true).find(row => row.label === 'Stream sound')
        if (!stream) throw Error('Lost the system audio track')
        // Measure leakage on every sample, even during a missing reference.
        peak = Math.max(peak, stream.tones[3])
        if (stream.tones[2] < 0.003) missed++
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      return {peak, missed}
    })
    console.log('1100 Hz return in the received system track', leakage)
    await report('1100 Hz return in the received system track ' + JSON.stringify(leakage))
    expect(leakage.peak).toBeLessThan(0.001)
    expect(leakage.missed, 'Missing 100 ms reference samples').toBe(0)
    await expect.poll(() => page.evaluate(() => window.probe().some(row =>
      row.label !== 'Stream sound' && row.rms < 0.0001)), {timeout: 18000}).toBe(true)
    await expect.poll(() => page.evaluate(() => window.probe().some(row =>
      row.label !== 'Stream sound' && row.tones[0] > 0.05)), {timeout: 18000}).toBe(true)
    const previous = await page.evaluateHandle(() => (window as unknown as {testConnection: RTCPeerConnection}).testConnection)
    await page.evaluate(() => window.reconnect())
    await expect(page.getByText('connected · 2 people')).toBeVisible({timeout})
    await expect.poll(() => previous.evaluate(pc => pc.connectionState)).toBe('connected')
    expect(await previous.evaluate(pc => pc === (window as unknown as {testConnection: RTCPeerConnection}).testConnection)).toBe(true)
    await checkMedia(page)
    await expect(video).toHaveCount(1)
    console.log('Reconnected with one live screen and two independent audio tracks')
    await report('Reconnected with one live screen and two independent audio tracks')
  }
  if (evidence) {
    await page.evaluate(() => window.desktop.setFloatingPip(false))
    await page.waitForTimeout(3500)
    const png = await video.evaluate((element: HTMLVideoElement) => {
      const canvas = document.createElement('canvas')
      canvas.width = element.videoWidth
      canvas.height = element.videoHeight
      canvas.getContext('2d')!.drawImage(element, 0, 0)
      return canvas.toDataURL().split(',')[1]
    })
    if (png) await writeFile('evidence/05-received-frame.png', Buffer.from(png, 'base64'))
    const viewer = await client!.evaluate(async ({BrowserWindow}) => {
      const image = await BrowserWindow.getAllWindows()[0].webContents.capturePage(undefined, {stayHidden: true, stayAwake: true})
      return image.toPNG().toString('base64')
    })
    await writeFile('evidence/06-viewer.png', Buffer.from(viewer, 'base64'))
  }
  if (evidence) {
    // Both clients use the same test monitor. Exclude only the viewer's own
    // window from capture so that maximizing it cannot hide the source.
    await client!.evaluate(({BrowserWindow}) => {
      const viewer = BrowserWindow.getAllWindows()[0]
      viewer.setContentProtection(true)
      viewer.show()
    })
    await button(page, 'Fullscreen').focus()
    await page.keyboard.press('Enter')
    await page.waitForFunction(() => document.fullscreenElement?.matches('figure[data-kind=share]'), undefined, {timeout: 8000})
    console.log('Viewer entered fullscreen')
    await page.waitForTimeout(1200)
    await shot(page, '07-viewer-fullscreen')
    await page.evaluate(() => document.exitFullscreen())
    await expect(button(page, 'Fullscreen')).toBeAttached({timeout: 8000})
    console.log('Viewer exited fullscreen')
  }
  if (crossVM) {
    await button(page, 'Mute microphones').click()
    await expect(button(page, 'Unmute microphones')).toBeVisible()
  } else await micOn(page)
  await expect(video).toHaveCount(0)
  // Wait for the presenter to stop the share and mute its mic before handing
  // over the call or closing the room. A removed video alone is too early.
  await expect.poll(() => page.evaluate(() => {
    const rows = window.probe()
    return rows.length === 1 && rows[0].label !== 'Stream sound' && rows[0].rms < 0.0001
  }), {timeout, message: 'Expected the stream to be gone and the presenter microphone muted'}).toBe(true)
  if (!crossVM) await button(page, 'Mute microphones').click()
  await expect(button(page, 'Unmute microphones')).toBeVisible()
}

test('real browser video, stream sound and microphone reach the viewer', async () => {
  test.setTimeout(180000)
  test.skip(!native, 'Set ROOMTONE_BROWSER_TEST=1 to allow browser audio and native capture')
  if (crossVM && (!role || sender !== 'host' || !testDisplay || (role === 'host' && (process.platform !== 'win32' || !evidence)))) throw Error('Expected the hosted Windows presenter and Linux viewer')
  if (surface && ((!crossVM && sender !== 'guest') || !['window', 'display'].includes(surface) ||
    testDisplay !== (surface === 'display'))) throw Error('Invalid capture surface configuration')
  if (role && (!file || !['host', 'guest'].includes(role))) throw Error('Set a host or guest role and private invite file')
  const root = await mkdtemp(join(tmpdir(), 'roomtone-browser-'))
  const clients: ElectronApplication[] = []
  let room: RoomReply | undefined
  let host: Awaited<ReturnType<typeof open>> | undefined
  let createdFile = false
  try {
    if (role !== 'guest') {
      host = await open(join(root, 'host'), sender === 'guest' ? 'Viewer' : 'Presenter')
      clients.push(host.client)
      room = crossVM ? JSON.parse(await readFile(file!, 'utf8')) as RoomReply : await host.page.evaluate(() => window.desktop.request<RoomReply>('rooms', {transport: 'p2p'}))
      await joinRoom(host.page, room.invite)
      if (role && !crossVM) {
        await writeFile(file!, room.invite, {mode: 0o600, flag: 'wx'})
        createdFile = true
      }
    }
    const invite = room?.invite ?? (await readFile(file!, 'utf8')).trim()
    const guest = role === 'host' ? undefined : await open(join(root, 'guest'), sender === 'guest' ? 'Presenter' : 'Viewer')
    if (guest) {
      clients.push(guest.client)
      await joinRoom(guest.page, invite)
    }
    const online = clients.map(async client => {
      const page = await client.firstWindow()
      await expect(page.getByText('connected · 2 people')).toBeVisible({timeout: 60000})
    })
    await Promise.all(online)
    if (sender !== 'guest') await Promise.all([host && present(host, crossVM), guest && receive(guest.page)])
    if (sender !== 'host' && surface !== 'display') await Promise.all([host && receive(host.page), guest && present(guest)])
    if (testDisplay && sender === 'guest') {
      if (surface && host) await host.client.evaluate(({BrowserWindow}) => {
        const win = BrowserWindow.getAllWindows()[0]
        win.webContents.setBackgroundThrottling(false)
        win.hide()
      })
      await Promise.all([host && receive(host.page, host.client), guest && present(guest, true)])
    }
    if (role === 'guest') await expect(button(guest!.page, 'Join room')).toBeVisible({timeout})
  } catch (error) {
    for (const client of clients) {
      const page = await client.firstWindow()
      const status = await page.evaluate(() => ({
        picker: !!document.querySelector('.share-picker[open]'),
        loading: document.querySelector('.share-grid')?.getAttribute('aria-busy'),
        choices: document.querySelectorAll('.share-grid input').length,
        share: !!document.querySelector('figure[data-kind=share] video'),
        errors: document.querySelectorAll('[role=alert]').length,
      }))
      console.error('Capture state', status)
    }
    throw error
  } finally {
    const closed = room && host && !crossVM ? await host.page.evaluate(key => window.desktop.request('end', {hostKey: key}), room.hostKey)
      .then(() => true, () => false) : true
    await Promise.allSettled(clients.map(client => client.close()))
    await rm(root, {recursive: true, force: true, maxRetries: 3})
    if (createdFile) await rm(file!, {force: true})
    expect(closed, 'Room cleanup failed').toBe(true)
  }
})
