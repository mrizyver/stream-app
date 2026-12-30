import {test as base, expect, _electron as electron, type ElectronApplication, type Page, type Locator} from '@playwright/test'
import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {once} from 'node:events'
import {createRoomService} from '../services/rooms/index'
import {startTabAudio} from '../apps/desktop/main/tab-audio'
import pkg from '../package.json' with {type: 'json'}

// Hosted macOS uses different native select metrics, scrollbars and glyph
// rasterization. Compare both environments strictly against their own images.
const nativeSnapshot = (name: string) =>
  name + (process.env.GITHUB_ACTIONS === 'true' ? '-hosted' : '') + '.png'

const button = (page: Page | Locator, name: string) => page.getByRole('button', {name, exact: true})
type OpenClient = (name: string, invite?: string, preview?: boolean, server?: string) => Promise<{client: ElectronApplication; page: Page}>

const test = base.extend<{openClient: OpenClient}>({
  openClient: async ({}, use) => {
    const root = await mkdtemp(join(tmpdir(), 'roomtone-layout-'))
    const clients: ElectronApplication[] = []
    try {
      await use(async (name, invite, preview, server = 'http://127.0.0.1:9787') => {
        const client = await electron.launch({
          args: ['.', '--user-data-dir=' + join(root, name), '--mute-audio', '--use-fake-device-for-media-stream',
            ...(invite ? [invite] : [])],
          env: {...process.env, ROOMTONE_TEST: '1', ROOMTONE_SERVER: server},
        })
        clients.push(client)
        const page = await client.firstWindow({timeout: 10000})
        page.setDefaultTimeout(10000)
        expect(await client.evaluate(({BrowserWindow}) =>
          BrowserWindow.getAllWindows()[0].webContents.isAudioMuted())).toBe(true)
        await page.getByLabel('Your name').fill(name)
        await page.getByLabel('Your name').blur()
        if (preview) return {client, page}
        await button(page, invite ? 'Join room' : 'Create a room').click()
        await page.waitForFunction(() => window.testInvite)
        return {client, page}
      })
    } finally {
      await Promise.all(clients.map(client => client.close()))
      await rm(root, {recursive: true, force: true, maxRetries: 3})
    }
  },
})

test('permission walkthrough is optional, sequential and available again in settings', {tag: '@golden'}, async ({openClient}) => {
  test.skip(process.platform !== 'darwin' && process.platform !== 'win32', 'Desktop permission walkthrough')
  const {page, client} = await openClient('Alex', undefined, true)
  await page.setViewportSize({width: 850, height: 580})
  await client.evaluate(({ipcMain}) => {
    ipcMain.removeHandler('permission-status')
    const mac = process.platform === 'darwin'
    let camera = 'denied'
    ipcMain.handle('permission-status', () => ({ok: true, value: {
      microphone: 'not-determined', camera, screen: mac ? 'not-determined' : 'not-required',
      audio: mac ? 'unknown' : 'per-share', accessibility: mac ? 'not-determined' : 'not-required',
    }}))
    ipcMain.removeHandler('open-settings')
    ipcMain.handle('open-settings', (_, kind) => {
      if (kind === 'camera') camera = 'granted'
      return {ok: true}
    })
  })
  await page.evaluate(() => localStorage.setItem('roomtone:show-first-permissions', '1'))
  await page.reload()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toHaveAccessibleName('Microphone')
  await page.mouse.move(0, 0)
  if (process.platform === 'darwin') {
    await expect(dialog).toHaveScreenshot(nativeSnapshot('permissions'), {scale: 'css', animations: 'disabled'})
  }
  await expect(dialog).not.toContainText('All permissions are optional')
  await expect(button(dialog, 'Open settings')).toHaveCount(1)
  await button(dialog, 'Open settings').click()
  await expect(dialog).toHaveAccessibleName('Microphone')
  await button(dialog, 'Grant').click()
  await expect(dialog).toHaveAccessibleName('Camera')
  await expect(button(dialog, 'Open settings')).toBeVisible()
  await expect(button(dialog, 'Open settings')).toHaveCount(1)
  await expect(button(dialog, 'Grant')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveAccessibleName('Screen sharing')
  await button(dialog, process.platform === 'darwin' ? 'Grant' : 'Continue').click()
  await expect(dialog).toHaveAccessibleName('Shared audio')
  await button(dialog, 'Skip').click()
  await expect(dialog).toHaveAccessibleName('Playback control')
  await button(dialog, 'Skip all').click()
  await expect(dialog).toHaveCount(0)
  await page.reload()
  await button(page, 'Preview camera').click()
  await expect(dialog).toHaveAccessibleName('Camera')
  await button(dialog, 'Close').click()
  await expect(page.locator('.preview-video')).toHaveCount(0)
  await button(page, 'Preview settings').click()
  await expect(button(page, 'Camera permission')).toHaveAccessibleDescription('Blocked')
  await expect(button(page, 'Microphone permission')).toHaveAccessibleDescription('Not granted')
  await expect(button(page, 'Shared audio permission')).toHaveAccessibleDescription(process.platform === 'darwin' ? 'Check settings' : 'Per share')
  await button(page, 'Camera permission').click()
  await expect(dialog).toHaveAccessibleName('Camera')
  await button(dialog, 'Open settings').click()
  await button(dialog, 'Done').click()
  await expect(dialog).toHaveCount(0)
  await expect(page.locator('.preview-video')).toHaveCount(0)
  await expect(page.getByRole('meter')).toHaveCount(0)
  await button(page, 'Preview microphone').click()
  await expect(page.getByRole('meter')).toBeVisible()
  await button(page, 'Stop microphone').click()
  await button(page, 'Create a room').click()
  await button(page, 'Turn camera on').click()
  await expect(button(page, 'Turn camera off')).toBeVisible()
  await button(page, 'Turn camera off').click()
  await button(page, 'Share screen').click()
  const picker = page.getByRole('dialog', {name: 'Share screen'})
  await expect(picker).toBeVisible()
  await button(picker, 'Cancel').click()
  await button(page, 'Call settings').click()
  await expect(button(page, 'Camera permission')).toHaveAccessibleDescription('Granted')
  await button(page, 'Playback control permission').click()
  await expect(dialog).toHaveAccessibleName('Playback control')
  await button(dialog, 'Close').click()
  await expect(dialog).toHaveCount(0)
})

test('a required update offers the desktop download before room creation', {tag: '@golden'}, async ({openClient}) => {
  const service = createRoomService({dbPath: ':memory:', minimumVersion: '99.0.0'})
  service.listen(0, '127.0.0.1')
  await once(service, 'listening')
  try {
    const address = service.address()
    if (!address || typeof address === 'string') throw Error('Expected a local room service')
    const {page} = await openClient('Alex', undefined, true, 'http://127.0.0.1:' + address.port)
    const update = page.getByRole('region', {name: 'Roomtone update'})
    await expect(update).toContainText('Update required · v99.0.0')
    await expect(button(page, 'Create a room')).toBeDisabled()
    await expect(button(page, 'Get Roomtone v99.0.0 or later')).toBeVisible()
    if (process.platform === 'darwin') await expect(update).toContainText('choose Replace')
    if (process.platform === 'win32') await expect(update).toContainText('Run the EXE')
    if (process.platform === 'darwin' && process.env.GITHUB_ACTIONS !== 'true') {
      await expect(update).toHaveScreenshot('required-update.png', {scale: 'css', animations: 'disabled'})
    }
  } finally {
    await new Promise<void>(resolve => service.close(() => resolve()))
  }
})

test('golden: desktop preview at minimum window size', {tag: '@golden'}, async ({openClient}) => {
  test.skip(process.platform !== 'darwin', 'These Electron baselines use macOS system fonts and controls.')
  const {page} = await openClient('Alex', undefined, true)
  await page.setViewportSize({width: 850, height: 580})
  await expect(page).toHaveScreenshot(nativeSnapshot('desktop-preview'), {scale: 'css', animations: 'disabled'})
  await expect(page.locator('.preview-version')).toHaveText('v' + pkg.version)
})

test('golden: camera orientation and Windows tab audio guide', {tag: '@golden'}, async ({openClient}) => {
  test.skip(process.platform !== 'darwin', 'These Electron baselines use macOS system fonts and controls.')
  const {page: host} = await openClient('Alex')
  const {page, client} = await openClient('Bea', await host.evaluate(() => window.testInvite))
  await page.setViewportSize({width: 850, height: 580})
  await button(host, 'Turn camera on').click()
  await button(page, 'Turn camera on').click()
  await page.addStyleTag({content: 'button[aria-label^="Test "], .audio-activity {display: none !important}'})
  await expect(page.locator('video')).toHaveCount(2)
  await page.evaluate(() => {
    const canvas = document.createElement('canvas')
    canvas.width = 640
    canvas.height = 360
    const ctx = canvas.getContext('2d')!
    ctx.fillStyle = '#192e43'
    ctx.fillRect(0, 0, 640, 360)
    ctx.fillStyle = '#ff9258'
    ctx.font = 'bold 34px monospace'
    ctx.textAlign = 'center'
    ctx.fillText('ROOMTONE →', 320, 198)
    for (const video of document.querySelectorAll('video')) {
      video.srcObject = null
      video.poster = canvas.toDataURL()
    }
  })
  await page.mouse.move(0, 0)
  await expect(page).toHaveScreenshot(nativeSnapshot('camera-orientation'), {scale: 'css', animations: 'disabled'})

  // Open the real companion page in a muted window without prompting for capture.
  let stop: () => void
  const url = await new Promise<string>((resolve, reject) => {
    stop = startTabAudio(() => {}, reject, async address => resolve(address))
  })
  try {
    const next = client.waitForEvent('window')
    await client.evaluate(({BrowserWindow}, address) => {
      const browser = new BrowserWindow({width: 630, height: 460, show: false, webPreferences: {sandbox: true}})
      browser.webContents.setAudioMuted(true)
      void browser.loadURL(address)
    }, url)
    const tab = await next
    // The title bar consumes different space across macOS releases.
    await tab.setViewportSize({width: 630, height: 428})
    await expect(button(tab, 'Share tab audio')).toBeEnabled()
    await expect(tab).toHaveScreenshot('tab-audio-guide.png', {scale: 'css', animations: 'disabled'})
  } finally {
    stop!()
  }
})

// Use a single real call for the visual baselines. Only the time-varying media
// is frozen, so the app still lays out the actual tiles, controls and mixer.
test('golden: presentation, mixer, fullscreen and screen picker', {tag: '@golden'}, async ({openClient}) => {
  test.skip(process.platform !== 'darwin', 'These Electron baselines use macOS system fonts and controls.')
  const {page: host} = await openClient('Alex')
  const invite = await host.evaluate(() => window.testInvite)
  for (const name of ['Bea', 'Chris', 'Drew']) await openClient(name, invite)
  const {page, client} = await openClient('Eli', invite)
  await expect(page.getByText('connected · 5 people')).toBeVisible()
  await page.setViewportSize({width: 1230, height: 820})
  await button(host, 'Turn camera on').click()
  await button(host, 'Test movie').click()
  await host.locator('figure[data-kind=share]').hover()
  await button(host, 'Playback access').click()
  const access = host.getByRole('group', {name: 'Playback access'})
  await expect(access).toBeVisible()
  await button(host, 'Revoke playback control for Eli').click()
  await expect(button(host, 'Allow playback control for Eli')).toBeVisible()
  await host.mouse.move(0, 0)
  if (process.env.GITHUB_ACTIONS === 'true') {
    // At a fractional origin, locator screenshots can include an extra row.
    // Anchor the hosted capture to the nearest whole CSS pixel instead.
    const box = (await access.boundingBox())!
    expect(box.width).toBe(300)
    expect(Math.abs(box.height - 291)).toBeLessThan(1)
    const clip = {x: Math.round(box.x), y: Math.round(box.y), width: 300, height: 291}
    await expect(host).toHaveScreenshot(nativeSnapshot('playback-access'), {clip, scale: 'css', animations: 'disabled'})
  } else {
    await expect(access).toHaveScreenshot('playback-access.png', {scale: 'css', animations: 'disabled'})
  }
  await page.locator('figure[aria-label=Alex]').hover()
  await button(page, 'Audio for Alex').click()
  await page.locator('[data-source="Mic B"]').getByRole('button', {name: 'Mute', exact: true}).click()
  await page.keyboard.press('Escape')
  await page.locator('figure[data-kind=share]').hover()
  await button(page, 'Stream audio for Alex').click()
  await page.getByLabel('Movie audio volume').fill('30')
  await page.keyboard.press('Escape')
  await button(page, 'Audio devices').click()
  await page.evaluate(() => {
    const devices = navigator.mediaDevices
    Object.defineProperty(devices, 'enumerateDevices', {value: async () => [
      {kind: 'audiooutput', deviceId: 'default', label: 'Default - Studio Headphones • USB Audio Interface'},
    ]})
    devices.dispatchEvent(new Event('devicechange'))
  })
  await expect(page.getByLabel('Output', {exact: true}).locator('option').first()).toHaveText('Studio Headphones • USB Audio Interface')
  await page.keyboard.press('Escape')
  const share = page.locator('figure[data-kind=share]')
  await expect(button(page, 'Play or pause')).toBeVisible()
  await expect(page.locator('figure[data-kind=person]')).toHaveCount(5)
  await expect(page.locator('video')).toHaveCount(2, {timeout: 15000})
  await expect(page.locator('figure[data-speaking=true]')).toHaveAttribute('aria-label', 'Alex', {timeout: 15000})
  const freezeMedia = () => page.evaluate(() => {
    for (const video of document.querySelectorAll('video')) {
      if (video.poster) continue
      video.srcObject = null
      const canvas = document.createElement('canvas')
      canvas.width = 640
      canvas.height = 360
      const ctx = canvas.getContext('2d')!
      const camera = video.closest('figure')?.dataset.kind === 'person'
      ctx.fillStyle = camera ? '#334e53' : '#162d45'
      ctx.fillRect(0, 0, canvas.width, canvas.height)
      ctx.fillStyle = '#ff9258'
      if (camera) {
        ctx.beginPath()
        ctx.arc(320, 180, 90, 0, Math.PI * 1.5)
        ctx.fill()
      } else {
        ctx.font = 'bold 54px monospace'
        ctx.textAlign = 'center'
        ctx.fillText('000120', 320, 198)
      }
      video.poster = canvas.toDataURL()
    }
    for (const meter of document.querySelectorAll('meter')) {
      if (Object.hasOwn(meter, 'value')) continue
      meter.value = meter.closest('[data-source="Movie audio"]') ? 0.3 : meter.closest('[data-source="Mic B"]') ? 0 : 0.6
      Object.defineProperty(meter, 'value', {set() {}})
    }
  })
  await page.addStyleTag({content: 'button[aria-label^="Test "] { display: none }'})
  await freezeMedia()
  await page.mouse.move(0, 0)
  await share.focus()
  await expect(button(page, 'Play or pause')).toHaveCSS('opacity', '1')
  await button(page, 'Play or pause').hover()
  await expect(share.getByRole('tooltip')).toBeVisible()
  await expect(share).toHaveScreenshot('locked-playback.png', {scale: 'css', animations: 'disabled'})
  await button(host, 'Allow playback control for Eli').click()
  await host.keyboard.press('Escape')
  await expect(share.locator('[data-playback-control]')).toBeVisible()
  await share.hover()
  await expect(share).toHaveScreenshot('seek-controls.png', {scale: 'css', animations: 'disabled'})
  const screenshot = async (name: string) => {
    await page.mouse.move(0, 0)
    await freezeMedia()
    await expect(page).toHaveScreenshot(name, {
      scale: 'css', animations: 'disabled', maxDiffPixels: 40,
    })
  }
  await share.hover()
  await button(page, 'Stream audio for Alex').click()
  await screenshot('presentation-and-mixer.png')
  await page.keyboard.press('Escape')

  // Keep the OS display size and Space transition out of the screenshot.
  // The actual fullscreen transition is exercised in the layout test below.
  await client.evaluate(({BrowserWindow}) => {
    const contents = BrowserWindow.getAllWindows()[0].webContents
    contents.removeAllListeners('enter-html-full-screen')
    contents.removeAllListeners('leave-html-full-screen')
  })
  await share.hover()
  await button(page, 'Fullscreen').click()
  await expect(page.locator('.speaker-pip')).toBeVisible()
  await button(page, 'Resize speaker').press('Shift+Equal')
  await share.focus()
  await freezeMedia()
  await page.mouse.move(20, 200)
  await expect(page.locator('.fullscreen-devices')).toHaveCSS('opacity', '1')
  await expect(page).toHaveScreenshot('fullscreen-speaker.png', {scale: 'css', animations: 'disabled', maxDiffPixels: 40})
  await page.locator('.speaker-pip').hover()
  await expect(page.locator('.speaker-pip')).toHaveScreenshot('fullscreen-controls.png', {scale: 'css', animations: 'disabled'})
  await share.hover()
  await button(page, 'Exit fullscreen').click()
  await expect(page.locator('.speaker-pip')).toHaveCount(0)

  await page.setViewportSize({width: 850, height: 580})
  await button(page, 'Audio devices').click()
  await screenshot('audio-devices.png')
  await page.keyboard.press('Escape')
  const thumbnails = await page.evaluate(() => {
    const canvas = document.createElement('canvas')
    canvas.width = 240
    canvas.height = 135
    const ctx = canvas.getContext('2d')!
    return ['#273c50', '#645453', '#2b4642', '#334158', '#514566', '#3c4651'].map((color, i) => {
      ctx.fillStyle = color
      ctx.fillRect(0, 0, 240, 135)
      ctx.fillStyle = '#ffffff22'
      ctx.fillRect(0, 0, 240, 14)
      ctx.fillRect(12, 24, 48, 98)
      ctx.fillStyle = '#e5ecf2'
      for (let row = 0; row < 6; row++) ctx.fillRect(72, 28 + row * 16, 130 - (row * 17 + i * 7) % 70, 5)
      return canvas.toDataURL()
    })
  })
  await client.evaluate(({ipcMain}, images) => {
    ipcMain.removeHandler('screens')
    ipcMain.handle('screens', () => ({ok: true, value: Array.from({length: 12}, (_, i) => ({
      id: 'window:' + i + ':0',
      label: ['Entire screen', 'Presentation', 'Project notes — Quarterly update and planning', 'Browser', 'Messages', 'Calendar'][i] ?? 'Window ' + (i + 1),
      thumbnail: images[i % images.length],
    }))}))
  }, thumbnails)
  await button(page, 'Share screen').click()
  await page.getByRole('radio', {name: 'Presentation'}).check()
  await expect(button(page, 'Start sharing')).toBeEnabled()
  await screenshot('screen-picker.png')
})

test('golden: microphone gain beside the microphone selector', {tag: '@golden'}, async ({openClient}) => {
  test.skip(process.platform !== 'darwin', 'These Electron baselines use macOS system fonts and controls.')
  const {page} = await openClient('Alex')
  await page.setViewportSize({width: 850, height: 580})
  await button(page, 'Turn microphone on').click()
  await expect(button(page, 'Mute microphones')).toBeVisible()
  await page.addStyleTag({content: 'button[aria-label^="Test "] { display: none } .audio-activity { --level: .65 !important }'})
  await button(page, 'Audio devices').click()
  await page.mouse.move(0, 0)
  await expect(button(page, 'Audio for Alex')).toHaveCount(0)
  const gain = page.getByRole('slider', {name: 'Microphone level'})
  await expect(gain).toHaveValue('100')
  await expect(page.locator('#audio-devices')).toHaveScreenshot(nativeSnapshot('microphone-gain'), {scale: 'css', animations: 'disabled'})
  await gain.fill('45')
  await expect(page.locator('#audio-devices')).toContainText('45%')
  await page.keyboard.press('Escape')
  await button(page, 'Mute microphones').click()
  await button(page, 'Audio devices').click()
  await expect(gain).toHaveValue('45')
  await expect(button(page, 'Unmute microphones')).toBeVisible()
})

test('golden: active microphone, stream and diagnostics', {tag: '@golden'}, async ({openClient}) => {
  test.skip(process.platform !== 'darwin', 'These Electron baselines use macOS system fonts and controls.')
  const {page} = await openClient('Alex')
  await page.setViewportSize({width: 850, height: 580})
  await button(page, 'Test movie').click()
  await button(page, 'Call settings').click()
  await expect(button(page, 'Copy logs')).toBeVisible()
  await expect(button(page, 'Export logs')).toBeVisible()
  await page.addStyleTag({content: `
    button[aria-label^="Test "] { display: none }
    .audio-activity { --level: .65 !important }
    button[aria-label="Mute stream sound"] .audio-activity { --level: .35 !important }
  `})
  await page.mouse.move(0, 0)
  await expect(page.locator('.audio-activity')).toHaveCount(2)
  await expect(page.locator('#call-panel')).toHaveScreenshot(nativeSnapshot('diagnostics'), {scale: 'css', animations: 'disabled'})
  await expect(page.locator('.call-bar')).toHaveScreenshot(nativeSnapshot('audio-activity'), {scale: 'css', animations: 'disabled'})
  await button(page, 'Leave').click()
  const confirmation = page.getByRole('dialog', {name: 'Leave call?'})
  await expect(confirmation).toHaveScreenshot('leave-confirmation.png', {scale: 'css', animations: 'disabled'})
})

test('call controls show a full-width tooltip above the toolbar on hover and keyboard focus', async ({openClient}) => {
  const {page} = await openClient('Alex')
  await page.setViewportSize({width: 850, height: 580})
  const share = button(page, 'Share screen')
  await share.hover()
  const checkTooltip = async () => {
    const tip = await share.evaluate(el => {
      const style = getComputedStyle(el, '::after')
      const width = parseFloat(style.width) + 2 * (parseFloat(style.paddingLeft) + parseFloat(style.borderLeftWidth))
      return {
        text: style.content,
        width,
        gap: -parseFloat(style.top) - parseFloat(style.height),
        centerOffset: parseFloat(style.left) + new DOMMatrix(style.transform).m41 + (width - el.clientWidth) / 2,
      }
    })
    expect(tip.text).toBe('"Share screen"')
    expect(tip.width).toBeGreaterThan(60)
    expect(tip.gap).toBeGreaterThan(0)
    expect(tip.centerOffset).toBeCloseTo(0, 0)
  }
  await checkTooltip()
  await page.mouse.move(0, 0)
  await expect(button(page, 'Turn sound off')).toBeHidden()
  await button(page, 'Audio devices').press('Tab')
  await expect(share).toBeFocused()
  await checkTooltip()
})

test('switches active camera and microphone from the toolbar without unmuting the mic', async ({openClient}) => {
  const {page} = await openClient('Alex')
  await page.evaluate(async () => {
    const devices = navigator.mediaDevices
    const list = await devices.enumerateDevices()
    const camera = list.find(device => device.kind === 'videoinput')!
    const microphone = list.find(device => device.kind === 'audioinput' && device.deviceId !== 'default')!
    const capture = devices.getUserMedia.bind(devices)
    Object.defineProperty(devices, 'enumerateDevices', {value: async () => [
      ...list, {kind: 'videoinput', deviceId: 'other-camera', label: 'Second camera'},
      {kind: 'audioinput', deviceId: 'other-mic', label: 'Second microphone'},
    ]})
    Object.defineProperty(devices, 'getUserMedia', {value: async (constraints: MediaStreamConstraints) => {
      const video = !!constraints.video
      const request = (constraints.video || constraints.audio) as MediaTrackConstraints
      const id = (request.deviceId as {exact?: string})?.exact
      if (!id?.startsWith('other-')) return capture(constraints)
      const stream = await capture({[video ? 'video' : 'audio']: {deviceId: {exact: (video ? camera : microphone).deviceId}}})
      const track = stream.getTracks()[0]
      const settings = track.getSettings()
      Object.defineProperty(track, 'getSettings', {value: () => ({...settings, deviceId: id})})
      return stream
    }})
    devices.dispatchEvent(new Event('devicechange'))
  })
  await button(page, 'Turn camera on').click()
  await button(page, 'Turn microphone on').click()
  await expect(button(page, 'Mute microphones').locator('.audio-activity')).toHaveCount(1)
  await button(page, 'Mute microphones').click()
  await expect(button(page, 'Unmute microphones').locator('.audio-activity')).toHaveCount(0)
  await button(page, 'Audio devices').click()
  const mic = page.getByRole('combobox', {name: 'Microphone', exact: true})
  await mic.selectOption('other-mic')
  await expect(mic).toHaveValue('other-mic')
  await expect(button(page, 'Unmute microphones')).toBeVisible()
  await button(page, 'Camera devices').click()
  const camera = page.getByRole('combobox', {name: 'Camera', exact: true})
  await camera.selectOption('other-camera')
  await expect(camera).toHaveValue('other-camera')
  await expect(page.locator('video')).toHaveCount(1)
  await expect.poll(() => page.locator('video').evaluate(video =>
    ((video as HTMLVideoElement).srcObject as MediaStream).getVideoTracks()[0].getSettings().deviceId)).toBe('other-camera')
})

test('layouts focus a presentation and fullscreen follows one speaker until sharing ends', async ({openClient}) => {
  const {page: host} = await openClient('Alex')
  const {page: guest, client} = await openClient('Bea', await host.evaluate(() => window.testInvite))
  const stage = guest.locator('.stage')
  const share = stage.locator('figure[data-kind=share]')
  const people = stage.locator('figure[data-kind=person]')
  await expect(stage).toHaveAttribute('data-layout', 'grid')
  await expect(people).toHaveCount(2)
  const local = people.filter({hasText: 'Bea'})
  await expect(local).toHaveAttribute('data-local', 'true')
  await expect(local.locator('.initial')).toHaveText('B')
  await button(host, 'Test movie').click()
  await expect(stage).toHaveAttribute('data-layout', 'sidebar', {timeout: 15000})
  await expect(share).toBeVisible()
  await guest.mouse.move(0, 0)
  await expect(button(guest, 'Fullscreen')).toHaveCSS('opacity', '0')
  await share.hover()
  await expect(button(guest, 'Fullscreen')).toHaveCSS('opacity', '1')
  await expect(button(guest, 'Stream audio for Alex')).toHaveCSS('opacity', '1')
  await expect(host.locator('figure[data-kind=share] .tile-audio')).toHaveCount(0)
  expect((await share.boundingBox())!.width).toBeGreaterThan((await people.first().boundingBox())!.width)

  for (const [choice, layout] of [['Grid', 'grid'], ['Sidebar', 'sidebar'], ['Spotlight', 'spotlight'], ['Auto', 'sidebar']]) {
    await button(guest, 'Change layout').click()
    await button(guest, choice).click()
    await expect(stage).toHaveAttribute('data-layout', layout)
  }
  // isFullScreen() can change before AppKit finishes resizing the window.
  // Wait for the corresponding completion events before moving the pointer.
  if (process.platform === 'darwin') await client.evaluate(({BrowserWindow}) => {
    const win = BrowserWindow.getAllWindows()[0]
    const events: string[] = []
    Object.assign(win, {fullscreenEvents: events})
    win.on('enter-full-screen', () => events.push('entered'))
    win.on('leave-full-screen', () => events.push('left'))
  })
  const nativeTransitions = async (expected: string[]) => {
    if (process.platform === 'darwin') await expect.poll(() => client.evaluate(({BrowserWindow}) =>
      Reflect.get(BrowserWindow.getAllWindows()[0], 'fullscreenEvents')), {timeout: 15000}).toEqual(expected)
  }
  await share.hover()
  await share.getByRole('button', {name: 'Fullscreen', exact: true}).click()
  await expect(stage).toHaveAttribute('data-layout', 'fullscreen')
  await expect.poll(() => guest.evaluate(() => !!document.fullscreenElement)).toBe(true)
  await nativeTransitions(['entered'])
  const pip = stage.locator('.speaker-pip')
  await expect(pip.locator('figure[data-kind=person]')).toHaveCount(1)
  await expect(pip).toContainText('Alex')
  await guest.mouse.move(0, 0)
  const devices = share.getByRole('group', {name: 'Fullscreen controls'})
  await expect(pip.locator('.device-pair, .pip-actions')).toHaveCount(0)
  await expect(devices).toHaveCSS('opacity', '1')
  const bar = (await devices.boundingBox())!
  const video = (await share.boundingBox())!
  const playback = (await button(devices, 'Play or pause').boundingBox())!
  expect(playback.x + playback.width / 2).toBeCloseTo(video.x + video.width / 2, 0)
  expect((await button(devices, 'Camera devices').boundingBox())!.x).toBeGreaterThan(playback.x + playback.width)
  await expect(button(devices, 'Stream audio for Alex')).toBeVisible()
  await expect(button(devices, 'Exit fullscreen')).toBeVisible()
  expect(bar.y + bar.height).toBeCloseTo(video.y + video.height - 20, 0)
  // The native fullscreen transition can move the pointer again as the window settles.
  await expect(devices).toHaveAttribute('data-active', 'false', {timeout: 10000})
  await expect(devices).toHaveCSS('opacity', '0')
  await guest.mouse.move(30, 200)
  await expect(devices).toHaveCSS('opacity', '1')
  // Follow the pointer into the control strip before the inactivity timer
  // expires, even when a slow desktop is still transitioning to fullscreen.
  await guest.mouse.move(bar.x + bar.width / 2, bar.y + bar.height / 2)
  await expect(devices).toHaveAttribute('data-active', 'false')
  await expect(devices).toHaveCSS('opacity', '1')
  await button(devices, 'Camera devices').click()
  await expect(devices.getByRole('combobox', {name: 'Camera'})).toBeVisible()
  await guest.keyboard.press('Escape')
  await button(devices, 'Audio devices').click()
  await expect(devices.getByRole('combobox', {name: 'Microphone'})).toBeVisible()
  await guest.mouse.move(30, 200)
  await expect(devices).toHaveAttribute('data-active', 'false')
  await expect(devices).toHaveCSS('opacity', '1')
  await guest.keyboard.press('Escape')
  await guest.mouse.move(30, 230)
  await button(devices, 'Turn camera on').click()
  await expect(host.locator('figure[aria-label=Bea] video')).toBeVisible()
  await button(devices, 'Turn microphone on').click()
  await expect(button(devices, 'Mute microphones')).toBeEnabled()
  await button(devices, 'Mute microphones').click()
  await button(devices, 'Turn camera off').click()
  await guest.mouse.move(0, 0)
  await expect(button(pip, 'Close picture-in-picture')).toHaveCSS('opacity', '0')
  await expect(button(pip, 'Resize speaker')).toHaveCSS('opacity', '0')
  await pip.hover()
  await expect(button(pip, 'Close picture-in-picture')).toHaveCSS('opacity', '1')
  await expect(button(pip, 'Resize speaker')).toHaveCSS('opacity', '1')
  const label = await pip.locator('figcaption').boundingBox()
  const original = await pip.boundingBox()
  expect(label!.y + label!.height).toBeCloseTo(original!.y + original!.height - 6, 0)
  await button(pip, 'Resize speaker').click()
  await expect.poll(async () => (await pip.boundingBox())!.width).toBeGreaterThan(original!.width)
  const width = (await pip.boundingBox())!.width
  await pip.getByRole('button', {name: 'Resize speaker'}).press('Shift+Equal')
  await expect.poll(async () => (await pip.boundingBox())!.width).toBeGreaterThan(width)

  const {page: speaker} = await openClient('Chris', await host.evaluate(() => window.testInvite))
  await button(host, 'Mute microphones').click()
  await button(speaker, 'Test return').click()
  await expect(pip).toContainText('Chris', {timeout: 10000})
  await button(speaker, 'Mute microphones').click()
  await expect(pip.locator('figure')).toHaveAttribute('data-speaking', 'false')
  await expect(pip).toContainText('Chris')
  expect((await pip.boundingBox())!.width).toBeGreaterThan(width)
  const bounds = (await share.boundingBox())!
  const box = (await pip.boundingBox())!
  await guest.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await guest.mouse.down()
  await guest.mouse.move(bounds.x + 1, bounds.y + 1)
  await guest.mouse.up()
  await expect.poll(async () => (await pip.boundingBox())!.x).toBeCloseTo(bounds.x + 16)
  expect((await pip.boundingBox())!.y).toBeCloseTo(bounds.y + 16)
  await pip.hover()
  await button(pip, 'Close picture-in-picture').click()
  await expect(pip).toHaveCount(0)
  await expect(stage).toHaveAttribute('data-layout', 'fullscreen')
  await share.hover()
  await button(share, 'Exit fullscreen').click()
  await expect(stage).toHaveAttribute('data-layout', 'sidebar')
  await expect.poll(() => guest.evaluate(() => document.fullscreenElement === null)).toBe(true)
  await nativeTransitions(['entered', 'left'])
  await share.hover()
  await button(share, 'Fullscreen').click()
  await expect(pip).toBeVisible({timeout: 15000}).catch(async error => {
    console.log('Fullscreen re-entry', await guest.evaluate(() => ({
      html: !!document.fullscreenElement, layout: document.querySelector('.stage')?.getAttribute('data-layout'),
      speaker: !!document.querySelector('.speaker-pip'), error: document.querySelector('[role=alert]')?.textContent,
    })), await client.evaluate(({BrowserWindow}) => {
      const win = BrowserWindow.getAllWindows()[0]
      return {native: win.isFullScreen(), visible: win.isVisible(), focused: win.isFocused()}
    }))
    throw error
  })
  await nativeTransitions(['entered', 'left', 'entered'])
  // Read both rectangles in the same frame and measure within the tile.
  const position = () => pip.evaluate(element => {
    const current = element.parentElement!.getBoundingClientRect()
    const restored = element.getBoundingClientRect()
    return {left: Math.round(restored.x - current.x), top: Math.round(restored.y - current.y)}
  })
  await expect.poll(position).toEqual({left: 16, top: 16}).catch(async error => {
    console.log('Restored speaker position', await position(), await guest.evaluate(() =>
      JSON.parse(localStorage.getItem('roomtone.preferences.v1') ?? '{}').speakerPip))
    throw error
  })

  await button(host, 'Stop sharing').click()
  await expect(stage).toHaveAttribute('data-layout', 'grid')
  await expect(pip).toHaveCount(0)
  await expect.poll(() => guest.evaluate(() => !!document.fullscreenElement)).toBe(false)
})

test('the picker and long capture errors leave the call bar inside a short window', async ({openClient}) => {
  const {client, page} = await openClient('Alex')
  await page.setViewportSize({width: 850, height: 548})
  const bar = page.locator('.call-bar')
  const picker = page.getByRole('dialog', {name: 'Share screen'})
  await client.evaluate(({ipcMain}) => {
    ipcMain.removeHandler('screens')
    ipcMain.handle('screens', () => ({ok: true, value: Array.from({length: 12}, (_, i) => ({
      id: 'window:' + i + ':0', label: 'Window ' + i, thumbnail: '',
    }))}))
  })
  await button(page, 'Call settings').click()
  await button(page, 'Share screen').click()
  await expect(picker.getByRole('radio')).toHaveCount(12)
  const dialog = (await picker.boundingBox())!
  expect(dialog.y + dialog.height).toBeLessThanOrEqual((await bar.boundingBox())!.y)
  await button(page, 'Cancel').click()

  await client.evaluate(({ipcMain}) => {
    ipcMain.removeHandler('screens')
    ipcMain.handle('screens', () => ({ok: false, error: 'Display unavailable\n'.repeat(26) + 'Try again'}))
  })
  await button(page, 'Share screen').click()
  const alert = page.getByRole('alert')
  await expect(alert).toContainText('Try again')
  await expect(bar).toBeInViewport({ratio: 1})
  await expect(page.locator('.stage')).toBeVisible()
  await alert.press('End')
  await expect.poll(() => alert.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop))
    .toBeLessThanOrEqual(1)
  await button(page, 'Expand (1)').click()
  await expect(bar).toBeInViewport({ratio: 1})
  await button(page, 'Dismiss').click()
  await expect(bar).toBeInViewport({ratio: 1})
  // Capture the export without changing the user's clipboard.
  await client.evaluate(({clipboard, shell, app}) => {
    clipboard.writeText = async text => { Object.assign(globalThis, {exportedLogs: text}) }
    app.setPath('downloads', app.getPath('userData'))
    shell.showItemInFolder = file => { Object.assign(globalThis, {revealed: file}) }
  })
  await button(page, 'Copy logs').click()
  await expect(page.getByText('Logs copied')).toBeVisible()
  const logs = await client.evaluate(() => (globalThis as {exportedLogs?: string}).exportedLogs)
  expect(logs).toContain('room join succeeded')
  expect(logs).toContain('error Display unavailable')
  expect(logs).not.toContain(await page.evaluate(() => window.testInvite))
  await button(page, 'Export logs').click()
  await expect(page.getByText('Saved to Downloads')).toBeVisible()
  const saved = await client.evaluate(() => {
    const file = (globalThis as {revealed?: string}).revealed!
    return process.getBuiltinModule('node:fs')!.readFileSync(file, 'utf8')
  })
  expect(saved).toEqual(logs)
})

test('screen picker starts muted without discovering audio apps', async ({openClient}) => {
  const {client, page} = await openClient('Alex')
  await client.evaluate(({ipcMain}) => {
    for (const name of ['screens', 'apps', 'select-screen']) ipcMain.removeHandler(name)
    ipcMain.handle('screens', () => ({ok: true, value: [
      {id: 'screen:0:0', label: 'Entire screen', thumbnail: ''},
      {id: 'window:1:0', label: 'Presentation', thumbnail: ''},
    ]}))
    ipcMain.handle('apps', () => {
      Object.assign(globalThis, {discoveredApps: true})
      return {ok: true, value: [{id: '42', label: 'Player'}]}
    })
    ipcMain.handle('select-screen', () => ({ok: true}))
  })
  await page.evaluate(() => {
    Object.defineProperty(navigator.mediaDevices, 'getDisplayMedia', {
      value: () => navigator.mediaDevices.getUserMedia({video: true}),
    })
  })
  await button(page, 'Share screen').click()
  const picker = page.getByRole('dialog', {name: 'Share screen'})
  const start = picker.getByRole('button', {name: 'Start sharing'})
  await expect(start).toHaveText('Start sharing')
  await expect(start).toBeDisabled()
  await picker.getByText('Presentation', {exact: true}).click()
  await expect(start).toBeEnabled()
  await expect(picker.getByRole('combobox')).toHaveCount(0)
  await button(page, 'Refresh sources').click()
  await expect(start).toBeEnabled()
  await expect(picker.getByRole('combobox')).toHaveCount(0)
  await expect(picker.getByRole('radio', {name: 'Presentation'})).toBeChecked()
  await picker.getByRole('checkbox', {name: 'Share sound'}).uncheck()
  await start.click()
  await expect(picker).toHaveCount(0)
  await expect(page.locator('figure[data-kind=share]')).toBeVisible()
  await expect(button(page, 'Unmute stream sound')).toBeVisible()
  expect(await client.evaluate(() => (globalThis as {discoveredApps?: boolean}).discoveredApps)).toBeUndefined()
  await button(page, 'Stop sharing').click()
  await expect(page.locator('figure[data-kind=share]')).toHaveCount(0)
})

test('canceling a pending picker, losing the selected window and retrying a failed share', async ({openClient}) => {
  const {client, page} = await openClient('Alex')
  const picker = page.getByRole('dialog', {name: 'Share screen'})
  const start = button(page, 'Start sharing')
  await client.evaluate(({ipcMain}) => {
    ipcMain.removeHandler('screens')
    ipcMain.removeHandler('select-screen')
    let request = 0
    ipcMain.handle('screens', async () => {
      request++
      if (request === 1) {
        await new Promise<void>(resolve => Object.assign(globalThis, {finishDiscovery: resolve}))
        return {ok: true, value: [{id: 'window:1:0', label: 'Stale', thumbnail: ''}]}
      }
      if (request === 3) return {ok: true, value: []}
      return {ok: true, value: [{id: 'screen:0:0', label: 'Display', thumbnail: ''}]}
    })
    ipcMain.handle('select-screen', () => ({ok: true}))
  })
  await button(page, 'Share screen').click()
  await expect(picker.getByRole('status')).toContainText('Finding')
  await page.keyboard.press('Escape')
  await expect(picker).toHaveCount(0)
  await button(page, 'Share screen').click()
  await picker.getByText('Display').click()
  await client.evaluate(() => (globalThis as {finishDiscovery?: () => void}).finishDiscovery!())
  await expect(start).toBeEnabled()
  await expect(picker.getByText('Stale')).toHaveCount(0)
  await button(page, 'Refresh sources').click()
  await expect(picker.getByRole('status')).toContainText('No screens')
  await expect(start).toBeDisabled()
  await button(page, 'Refresh sources').click()
  await expect(picker.getByRole('radio')).not.toBeChecked()
  await picker.getByText('Display').click()
  await page.evaluate(() => {
    const devices = navigator.mediaDevices
    let refused = true
    Object.defineProperty(devices, 'getDisplayMedia', {value: async () => {
      if (refused) {
        refused = false
        throw new DOMException('Denied by the OS', 'NotAllowedError')
      }
      return devices.getUserMedia({video: true})
    }})
  })
  await start.click()
  await expect(page.getByRole('alert')).toHaveText('Denied by the OS')
  await expect(page.locator('video')).toHaveCount(0)
  await button(page, 'Dismiss').click()
  await button(page, 'Share screen').click()
  await expect(start).toBeDisabled()
  await picker.getByText('Display').click()
  await start.click()
  await expect(button(page, 'Stop sharing')).toBeVisible()
  await button(page, 'Stop sharing').click()
  await button(page, 'Share screen').click()
  await expect(picker.getByRole('radio')).toBeChecked()
  await button(page, 'Cancel').click()
  await expect(page.locator('video')).toHaveCount(0)
})
