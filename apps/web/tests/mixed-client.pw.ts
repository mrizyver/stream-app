import {roomOrigin, roomPort, webOrigin} from './ports'
import {_electron as electron, type ElectronApplication, type Page} from '@playwright/test'
import {cp, mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import {resolve, join as path} from 'node:path'
import {button, captureState, copyInvitation, expect, readings, test} from './fixtures'

type DesktopWindow = Window & {
  testInvite: string
  probe(): {label: string; rms: number; playing: boolean}[]
}

const share = (page: Page) => page.locator('figure[data-kind=share]')

test('desktop and browser exchange invitations, film, voice and share-scoped playback requests', async ({client}) => {
  const root = resolve('../..')
  await mkdir('out', {recursive: true})
  const temp = await mkdtemp(resolve('out/mixed-'))
  const apps: ElectronApplication[] = []
  try {
    // Use a private copy of the desktop bundle with its test CSP pointed at
    // this suite's loopback coordinator. Never change the built desktop app.
    const app = path(temp, 'app')
    await cp(path(root, 'dist'), path(app, 'dist'), {recursive: true})
    await writeFile(path(app, 'package.json'), JSON.stringify({name: 'roomtone-test', main: 'dist/main.cjs'}))
    const index = path(app, 'dist/index.html')
    const html = await readFile(index, 'utf8')
    expect(html).toContain('ws://127.0.0.1:9787')
    await writeFile(index, html.replace('ws://127.0.0.1:9787', 'ws://127.0.0.1:' + roomPort))

    async function desktop(name: string, invite?: string) {
      const session = await electron.launch({
        cwd: root,
        args: [app, '--user-data-dir=' + path(temp, name), '--mute-audio', '--use-fake-device-for-media-stream'],
        env: {...process.env, ROOMTONE_TEST: '1', ROOMTONE_SERVER: roomOrigin, ROOMTONE_TEST_WEB_ORIGIN: webOrigin},
      })
      apps.push(session)
      const page = await session.firstWindow()
      expect(await session.evaluate(({BrowserWindow}) =>
        BrowserWindow.getAllWindows()[0].webContents.isAudioMuted())).toBe(true)
      await session.evaluate(({ipcMain}) => {
        Object.assign(globalThis, {requests: 0, seeks: []})
        ipcMain.removeHandler('seek')
        ipcMain.handle('seek', (_, direction: string) => {
          const state = globalThis as unknown as {seeks: string[]}
          state.seeks.push(direction)
          return {ok: true, value: 'sent'}
        })
        ipcMain.removeHandler('play-pause')
        ipcMain.handle('play-pause', () => {
          const state = globalThis as unknown as {requests: number}
          state.requests++
          return {ok: true, value: 'toggle'}
        })
      })
      await page.evaluate(() => {
        const original = window.RTCPeerConnection
        const peers: RTCPeerConnection[] = []
        Object.assign(window, {peers})
        window.RTCPeerConnection = class extends original {
          constructor(config?: RTCConfiguration) {
            super(config)
            peers.push(this)
          }
        }
      })
      await page.getByLabel('Your name').fill(name)
      if (invite) await page.getByLabel('Invitation').fill(invite)
      await button(page, invite ? 'Join room' : 'Create a room').click()
      await page.waitForFunction(() => !!(window as unknown as DesktopWindow).testInvite)
      return page
    }

    const host = await desktop('Alex')
    const invite = await host.evaluate(() => (window as unknown as DesktopWindow).testInvite)
    const web = await client()
    const grants: string[] = []
    web.on('websocket', socket => socket.on('framereceived', ({payload}) => {
      if (typeof payload !== 'string') return
      const playback = JSON.parse(payload).data?.playback
      if (playback) grants.push(playback.type)
    }))
    await web.goto('/')
    await web.getByLabel('Your name').fill('Bea')
    await web.getByLabel('Invitation').fill(invite)
    await button(web, 'Join room').click()
    await expect(button(web, 'Leave')).toBeVisible()
    const viewer = await desktop('Chris', await copyInvitation(web))
    await expect(host.getByText('connected · 3 people')).toBeVisible()
    await apps[0].evaluate(({ipcMain}) => {
      ipcMain.removeHandler('playback-access')
      let denied = true
      ipcMain.handle('playback-access', () => {
        if (!denied) return {ok: true, value: 'ready'}
        denied = false
        return {ok: false, error: 'Allow Roomtone in System Settings → Privacy & Security → Accessibility.'}
      })
    })
    await button(host, 'Test movie').click()
    await expect(host.getByRole('alert')).toContainText('Accessibility')
    await share(web).hover()
    await button(web, 'Play or pause').hover()
    await expect(share(web).getByRole('tooltip')).toContainText('Alex needs to allow playback control in system settings')
    await expect(button(web, 'Play or pause')).toHaveAttribute('aria-disabled', 'true')
    await share(web).focus()
    await web.keyboard.press('Space')
    expect((await captureState(web)).playbackMessages).toBe(0)
    await share(host).hover()
    await button(host, 'Playback access').click()
    await button(host, 'Enable playback control').click()
    await expect.poll(() => grants).toContain('grant')
    await expect(button(web, 'Play or pause')).toHaveAttribute('aria-disabled', 'false')
    await expect(host.locator(':popover-open')).toBeVisible()
    await button(host, 'Revoke playback control for Bea').click()
    await expect.poll(() => grants).toContain('revoke')
    await expect(button(web, 'Play or pause')).toHaveAttribute('aria-disabled', 'true')
    await button(web, 'Play or pause').hover()
    await expect(share(web).getByRole('tooltip')).toContainText('Ask Alex to allow playback control.')
    await share(web).focus()
    await web.keyboard.press('Space')
    await web.keyboard.press('ArrowRight')
    expect((await captureState(web)).playbackMessages).toBe(0)
    await button(host, 'Allow playback control for Bea').click()
    await host.keyboard.press('Escape')
    await expect.poll(async () => (await readings(web)).some(item => item.kind === 'app' && item.film > 0.06)).toBe(true)
    await expect.poll(async () => (await readings(web)).some(item => item.kind === 'mic' && item.voice > 0.06)).toBe(true)
    await expect.poll(() => share(web).locator('video').evaluate(video => (video as HTMLVideoElement).videoWidth),
      {timeout: 15000})
      .toBeGreaterThan(0)
    await share(web).hover()
    await button(web, 'Stream audio for Alex').click()
    await web.getByLabel('Movie audio volume').fill('30')
    await web.keyboard.press('Escape')
    await expect.poll(async () => (await readings(web)).some(item => item.kind === 'app' &&
      item.film > 0.02 && item.film < 0.06 && item.volume === 0.3)).toBe(true)
    const requests = () => apps[0].evaluate(() => (globalThis as unknown as {requests: number}).requests)
    const seeks = () => apps[0].evaluate(() => (globalThis as unknown as {seeks: string[]}).seeks)
    await expect(button(web, 'Play or pause')).toHaveAttribute('aria-disabled', 'false')
    await share(web).focus()
    await web.keyboard.press('Space')
    await expect.poll(requests).toBe(1)
    await expect(share(web).locator('[data-playback-feedback="toggle"]')).toBeVisible()
    if (process.platform !== 'linux') {
      const expected: string[] = []
      for (const [key, direction] of [['ArrowRight', 'forward'], ['ArrowLeft', 'backward'],
        ['button', 'forward'], ['<', 'backward'], ['>', 'forward']]) {
        if (key === 'button') await button(web, 'Seek forward').click()
        else await web.keyboard.press(key)
        expected.push(direction)
        // The presenter serializes commands until its reply reaches the viewer.
        await expect(share(web).locator('[data-playback-feedback="' + direction + '"]')).toBeVisible()
        await expect.poll(seeks).toEqual(expected)
      }
    }
    await button(web, 'Play or pause').click()
    await expect.poll(requests).toBe(2)
    const sent = (await captureState(web)).playbackMessages
    expect(sent).toBeGreaterThanOrEqual(2)
    await share(viewer).hover()
    await button(viewer, 'Play or pause').click()
    await expect.poll(requests).toBe(3)

    await button(web, 'Share film').click()
    await button(web, 'Microphone on').click()
    const film = viewer.getByRole('figure', {name: 'Bea · Film'})
    await expect(film.locator('video')).toBeVisible()
    await expect.poll(() => film.locator('video').evaluate(video => (video as HTMLVideoElement).videoWidth),
      {timeout: 15000}).toBeGreaterThan(0).catch(async error => {
      console.log('Receiver state', await viewer.evaluate(async () => {
        const peers = (window as unknown as {peers: RTCPeerConnection[]}).peers
        return Promise.all(peers.map(async pc => ({
          state: pc.connectionState, signaling: pc.signalingState,
          slots: pc.getTransceivers().map(slot => [slot.mid, slot.currentDirection, slot.receiver.track.kind, slot.receiver.track.muted]),
          decoded: [...(await pc.getStats()).values()].filter(r => r.type === 'inbound-rtp').map(r => [r.mid, r.framesDecoded, r.packetsReceived]),
        })))
      }))
      throw error
    })
    await expect.poll(() => viewer.evaluate(() => {
      const entries = (window as unknown as DesktopWindow).probe()
      return ['Stream sound', 'Microphone'].every(label => entries.some(item =>
        item.label === label && item.rms > 0.03 && item.playing))
    })).toBe(true)
    await expect(film.getByRole('button', {name: 'Play or pause', exact: true})).toHaveAttribute('aria-disabled', 'true')
    await film.hover()
    await film.getByRole('button', {name: 'Play or pause', exact: true}).hover()
    await expect(film.getByRole('tooltip')).toContainText('Bea is sharing from the web')
    await button(web, 'Mute stream sound').click()
    await expect.poll(() => viewer.evaluate(() => (window as unknown as DesktopWindow).probe()
      .find(item => item.label === 'Stream sound')?.rms)).toBeLessThan(0.005)
    await button(web, 'Unmute stream sound').click()
    await expect.poll(() => viewer.evaluate(() => (window as unknown as DesktopWindow).probe()
      .find(item => item.label === 'Stream sound')?.rms)).toBeGreaterThan(0.03)
    expect((await captureState(web)).playbackMessages).toBe(sent)
    await button(web, 'Stop sharing').click()
    await expect(film).toHaveCount(0)
    await button(host, 'Call settings').click()
    await button(host, 'End room').click()
    await expect(button(web, 'Create a room')).toBeVisible()
    await expect(button(viewer, 'Create a room')).toBeVisible()
    expect((await captureState(web)).live).toEqual([])
  } finally {
    await Promise.allSettled(apps.map(app => app.close()))
    await rm(temp, {recursive: true, force: true, maxRetries: 3})
  }
})
