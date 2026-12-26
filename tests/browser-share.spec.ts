import {test, expect, chromium, _electron as electron, type Page, type ElectronApplication} from '@playwright/test'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {randomUUID} from 'node:crypto'
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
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
const windowFullscreen = surface === 'window' && process.env.ROOMTONE_FULLSCREEN_WINDOW === '1'
const button = (page: Page, name: string) => page.getByRole('button', {name, exact: true})
const share = (page: Page) => page.locator('figure[data-kind=share] video')
const timeout = 45000
const micOn = (page: Page) => page.getByRole('button', {name: /^(Turn microphone on|Unmute microphones)$/}).click()

async function open(profile: string, name: string) {
  const title = 'RoomtoneProbe' + randomUUID().replaceAll('-', '')
  const client = await electron.launch({
    args: ['.', '--user-data-dir=' + profile, '--mute-audio',
      ...(surface ? [] : ['--use-fake-device-for-media-stream'])],
    env: {...process.env, ROOMTONE_TEST: '1', ROOMTONE_TEST_WINDOW: title,
      ROOMTONE_SERVER: role ? remote.roomServer : 'http://127.0.0.1:9787'},
  })
  try {
    const page = await client.firstWindow({timeout})
    page.setDefaultTimeout(timeout)
    page.on('pageerror', error => console.error(name, error.message))
    page.on('console', message => {
      if (message.text().startsWith('Captured surface')) console.log(message.text())
      if (message.type() === 'error') console.error(name, message.text().replace(/[A-Za-z0-9_-]{32,}/g, '[redacted]'))
    })
    expect(await client.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows()[0].webContents.isAudioMuted())).toBe(true)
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
  if (display && !surface) args.push('--start-fullscreen')
  if (display && surface) args.push('--kiosk', '--window-position=0,0', '--disable-backgrounding-occluded-windows',
    '--disable-features=CalculateNativeWinOcclusion')
  const browser = await chromium.launch({channel, headless: false, args})
  try {
    const context = await browser.newContext({viewport: display ? null : {width: 800, height: 450}})
    const source = await context.newPage()
    await source.goto(pathToFileURL(resolve('tests/fixtures/share.html')).href + '#' + title)
    await expect(source).toHaveTitle(title)
    if ((display && surface) || windowFullscreen) {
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
    if (display && surface) {
      // Inspect the captured track before WebRTC encoding, separately from the receiver.
      await page.evaluate(() => {
        const getDisplay = navigator.mediaDevices.getDisplayMedia.bind(navigator.mediaDevices)
        navigator.mediaDevices.getDisplayMedia = async options => {
          const stream = await getDisplay(options)
          const [track] = stream.getVideoTracks()
          const {width, height, displaySurface} = track.getSettings()
          console.log('Captured surface', displaySurface, width, height)
          const video = document.createElement('video')
          video.muted = true
          video.srcObject = stream
          void video.play()
          const colors = new Set<string>()
          const context = document.createElement('canvas').getContext('2d')!
          const sample = () => {
            if (video.videoWidth) {
              context.drawImage(video, video.videoWidth / 2, video.videoHeight / 2, 1, 1, 0, 0, 1, 1)
              const rgb = [...context.getImageData(0, 0, 1, 1).data].slice(0, 3).join(',')
              if (colors.size < 8) colors.add(rgb)
            }
            if (track.readyState === 'live') video.requestVideoFrameCallback(sample)
          }
          video.requestVideoFrameCallback(sample)
          Object.assign(window, {captureColors: colors})
          return stream
        }
      })
    }
    await micOn(page)
    if (surface) {
      const sources = await page.evaluate(() => window.desktop.screens())
      console.log('Available surfaces', sources.map(item => item.id.split(':')[0]))
      if (display) expect(sources.some(item => item.id.startsWith('screen:'))).toBe(true)
    }
    await button(page, 'Share screen').click()
    const radio = display ? page.locator('.share-grid label').filter({hasNotText: title}).getByRole('radio').first() :
      page.getByRole('radio', {name: title})
    await expect(radio).toBeVisible({timeout})
    await radio.check()
    console.log('Selected capture source')
    const sound = page.getByRole('checkbox', {name: 'Share sound', exact: true})
    await expect(sound).toBeChecked()
    if (tabAudio && display) await sound.uncheck()
    // Prime the browser's audio session before opening the native loopback.
    await source.bringToFront()
    if (!tabAudio && !display && !windowFullscreen) await button(source, 'Play test signal').click()
    await button(page, 'Start sharing').click()
    if (tabAudio && display) await button(page, 'Unmute stream sound').click()
    await expect(button(page, 'Mute stream sound')).toBeVisible({timeout})
    const readUrl = () => client.evaluate(() => (globalThis as {tabPage?: string}).tabPage)
    if (tabAudio) {
      await expect.poll(async () => !!await readUrl(), {timeout}).toBe(true)
      const companion = await source.context().newPage()
      await companion.goto((await readUrl())!)
      await button(companion, 'Share tab audio').click()
      await expect(companion.getByRole('status')).toHaveText('Tab audio is sharing', {timeout})
      console.log('Browser confirmed tab audio')
    }
    if (tabAudio || display || windowFullscreen) {
      await source.bringToFront()
      if (display && surface) {
        // Keep the receiver and presenter out of the shared desktop, even when
        // Windows refuses to raise a browser started by a background process.
        await client.evaluate(({BrowserWindow}) => {
          const win = BrowserWindow.getAllWindows()[0]
          win.webContents.setBackgroundThrottling(false)
          win.hide()
        })
        await source.bringToFront()
      }
      await button(source, 'Play test signal').click()
      if (windowFullscreen) {
        await expect.poll(() => source.evaluate(() => !!document.fullscreenElement)).toBe(true)
      }
    }
    await expect(button(source, 'Playing')).toBeVisible()
    if (display && surface) {
      const {stdout} = await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
        $ErrorActionPreference = 'Stop'
        Write-Output 'Starting Windows desktop check'
        $sessionId = (Get-Process -Id $PID).SessionId
        $session = (qwinsta.exe | Select-String ('[ ]' + $sessionId + '[ ]')).Line
        Write-Output "Session state: $($session -match 'Active')"
        Write-Output "Console session: $($session -match 'console')"

        Add-Type -AssemblyName System.Windows.Forms
        Add-Type -TypeDefinition @'
        using System;
        using System.Runtime.InteropServices;
        public static class TestWindow {
          [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr handle, IntPtr order, int x, int y, int w, int h, uint flags);
          [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
          [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr handle);
          [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr handle);
          [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr handle, out uint pid);
          [DllImport("user32.dll")] public static extern IntPtr GetThreadDesktop(uint thread);
          [DllImport("user32.dll")] public static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
          [DllImport("user32.dll")] public static extern bool CloseDesktop(IntPtr desktop);
          [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern bool GetUserObjectInformation(IntPtr handle, int index, System.Text.StringBuilder buffer, int bytes, out int needed);
          public static string Desktop(IntPtr handle) {
            var name = new System.Text.StringBuilder(256);
            int bytes;
            return GetUserObjectInformation(handle, 2, name, 512, out bytes) ? name.ToString() : "unavailable";
          }
        }
'@
        $probe = @(Get-Process chrome | Where-Object { $_.MainWindowTitle -like '${title}*' })
        if ($probe.Count -ne 1) { throw 'Expected one visible browser test window' }
        $window = $probe[0].MainWindowHandle
        Write-Output "Window handle available: $($window -ne [IntPtr]::Zero)"
        [uint32]$owner = 0
        $browserThread = [TestWindow]::GetWindowThreadProcessId($window, [ref]$owner)
        $input = [TestWindow]::OpenInputDesktop(0, $false, 1)
        Write-Output "Input desktop available: $($input -ne [IntPtr]::Zero)"
        try {
          $browserDesktop = [TestWindow]::Desktop([TestWindow]::GetThreadDesktop($browserThread))
          $inputDesktop = [TestWindow]::Desktop($input)
          Write-Output "Browser desktop: $browserDesktop, input desktop: $inputDesktop"
        } finally { if ($input -ne [IntPtr]::Zero) { [void][TestWindow]::CloseDesktop($input) } }
        $foreground = [TestWindow]::GetForegroundWindow()
        [void][TestWindow]::GetWindowThreadProcessId($foreground, [ref]$owner)
        Write-Output "Foreground process: $((Get-Process -Id $owner -ErrorAction SilentlyContinue).ProcessName)"
        Write-Output "Visible=$([TestWindow]::IsWindowVisible($window)) Foreground=$([TestWindow]::GetForegroundWindow() -eq $window)"
        if (![TestWindow]::SetWindowPos($window, [IntPtr](-1), 0, 0, 0, 0, 3)) { throw 'Cannot raise test window' }
        [void][TestWindow]::SetForegroundWindow($window)
        Write-Output "Foreground after raise=$([TestWindow]::GetForegroundWindow() -eq $window)"
        Start-Sleep -Milliseconds 250
        $screen = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
        Write-Output "Desktop dimensions: $screen"
        Write-Output "Foreground exists: $([TestWindow]::GetForegroundWindow() -ne [IntPtr]::Zero)"
        $image = [System.Drawing.Bitmap]::new(1,1)
        $graphics = [System.Drawing.Graphics]::FromImage($image)
        try {
          for ($i=0; $i -lt 6; $i++) {
            $graphics.CopyFromScreen([int]($screen.Width/2), [int]($screen.Height/2), 0, 0, $image.Size)
            $pixel = $image.GetPixel(0,0)
            Write-Output "$($pixel.R),$($pixel.G),$($pixel.B)"
            Start-Sleep -Milliseconds 150
          }
        } finally { $graphics.Dispose(); $image.Dispose() }
      `], {windowsHide: true}).catch(error => {
        console.log('Desktop check error', error.stderr || error.message)
        return {stdout: error.stdout || ''}
      })
      console.log('Windows desktop', stdout.trim().split(/\r?\n/))
      console.log('Browser paint', await source.evaluate(() => getComputedStyle(document.body).backgroundColor))
      console.log('Chrome tabs', source.context().pages().length)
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
    if (display && surface) {
      console.log('Presenter samples', await page.evaluate(() =>
        [...(window as unknown as {captureColors: Set<string>}).captureColors]))
    }
    // The viewer acknowledges both decoded signals by opening its microphone.
    await expect.poll(() => page.evaluate(() => window.probe().some(row => row.tones[0] > 0.05)), {timeout: timeout + 10000}).toBe(true)
    if (surface && !tabAudio) expect(await readUrl(), 'System capture opened a browser companion').toBeUndefined()
    await button(page, 'Stop sharing').click()
    await expect(share(page)).toHaveCount(0)
    await button(page, 'Mute microphones').click()
    await expect(button(page, 'Unmute microphones')).toBeVisible()
  } finally {
    await browser.close()
  }
}

async function receive(page: Page) {
  const video = share(page)
  await expect(video).toBeVisible({timeout: 75000})
  const markers = new Set<string>()
  const samples = new Set<string>()
  const videoCheck = expect.poll(async () => {
    const marker = await video.evaluate((element: HTMLVideoElement) => {
      if (!element.videoWidth) return ''
      const ctx = document.createElement('canvas').getContext('2d')!
      ctx.drawImage(element, element.videoWidth / 2, element.videoHeight / 2, 1, 1, 0, 0, 1, 1)
      const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data
      return g > 150 && r < 80 ? 'green' : r > 150 && b > 100 && g < 80 ? 'magenta' : [r,g,b].join(',')
    })
    if (marker === 'green' || marker === 'magenta') markers.add(marker)
    else if (samples.size < 5) samples.add(marker)
    return markers.size
  }, {timeout, message: 'Expected both changing browser colors in decoded video'}).toBe(2)
    .finally(() => { if (surface) console.log('Viewer samples', [...markers], [...samples]) })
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
    matches = microphone && browser ? matches + 1 : 0
    return matches
  }, {timeout, message: 'Expected independent 440 Hz mic and 880 Hz browser audio at the receiver'})
    .toBeGreaterThanOrEqual(3).finally(() => console.log('Receiver peaks', peaks))
    .then(() => console.log('Received 440 Hz microphone and 880 Hz stream sound'))
  const results = await Promise.allSettled([videoCheck, audioCheck])
  for (const result of results) {
    if (result.status === 'rejected') throw result.reason
  }
  await micOn(page)
  await expect(video).toHaveCount(0)
  // Wait for the presenter to stop the share and mute its mic before handing
  // over the call or closing the room. A removed video alone is too early.
  await expect.poll(() => page.evaluate(() => {
    const rows = window.probe()
    return rows.length === 1 && rows[0].label !== 'Stream sound' && rows[0].rms < 0.0001
  }), {timeout, message: 'Expected the stream to be gone and the presenter microphone muted'}).toBe(true)
  await button(page, 'Mute microphones').click()
  await expect(button(page, 'Unmute microphones')).toBeVisible()
}

test('real browser window, screen sound and microphone reach the viewer', async () => {
  test.setTimeout(180000)
  test.skip(!native, 'Set ROOMTONE_BROWSER_TEST=1 to allow browser audio and native capture')
  if (surface && (sender !== 'guest' || !['window', 'display'].includes(surface) ||
    testDisplay !== (surface === 'display'))) throw Error('Invalid capture surface configuration')
  if (role && (!file || !['host', 'guest'].includes(role))) throw Error('Set a host or guest role and private invite file')
  const root = await mkdtemp(join(tmpdir(), 'roomtone-browser-'))
  const clients: ElectronApplication[] = []
  let room: RoomReply | undefined
  let host: Awaited<ReturnType<typeof open>> | undefined
  let createdFile = false
  try {
    if (role !== 'guest') {
      host = await open(join(root, 'host'), 'Presenter')
      clients.push(host.client)
      room = await host.page.evaluate(() => window.desktop.request<RoomReply>('rooms', {transport: 'p2p'}))
      await joinRoom(host.page, room.invite)
      if (role) {
        await writeFile(file!, room.invite, {mode: 0o600, flag: 'wx'})
        createdFile = true
      }
    }
    const invite = room?.invite ?? (await readFile(file!, 'utf8')).trim()
    const guest = role === 'host' ? undefined : await open(join(root, 'guest'), 'Viewer')
    if (guest) {
      clients.push(guest.client)
      await joinRoom(guest.page, invite)
    }
    const online = clients.map(async client => {
      const page = await client.firstWindow()
      await expect(page.getByText('connected · 2 people')).toBeVisible({timeout: 60000})
    })
    await Promise.all(online)
    if (sender !== 'guest') await Promise.all([host && present(host), guest && receive(guest.page)])
    if (sender !== 'host' && surface !== 'display') await Promise.all([host && receive(host.page), guest && present(guest)])
    if (testDisplay && sender === 'guest') {
      if (surface && host) await host.client.evaluate(({BrowserWindow}) => {
        const win = BrowserWindow.getAllWindows()[0]
        win.webContents.setBackgroundThrottling(false)
        win.hide()
      })
      await Promise.all([host && receive(host.page), guest && present(guest, true)])
    }
    if (role === 'guest') await expect(button(guest!.page, 'Join room')).toBeVisible({timeout})
  } catch (error) {
    for (const client of clients) {
      const page = await client.firstWindow()
      console.error(await page.getByRole('alert').allTextContents())
    }
    throw error
  } finally {
    const closed = room && host ? await host.page.evaluate(key => window.desktop.request('end', {hostKey: key}), room.hostKey)
      .then(() => true, () => false) : true
    await Promise.allSettled(clients.map(client => client.close()))
    await rm(root, {recursive: true, force: true, maxRetries: 3})
    if (createdFile) await rm(file!, {force: true})
    expect(closed, 'Room cleanup failed').toBe(true)
  }
})
