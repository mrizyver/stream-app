import {test as base, expect, _electron as electron, type ElectronApplication, type Page} from '@playwright/test'
import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

const button = (page: Page, name: string) => page.getByRole('button', {name, exact: true})
type OpenClient = (name: string, invite?: string) => Promise<{client: ElectronApplication; page: Page}>

const test = base.extend<{openClient: OpenClient}>({
  openClient: async ({}, use) => {
    const root = await mkdtemp(join(tmpdir(), 'roomtone-layout-'))
    const clients: ElectronApplication[] = []
    try {
      await use(async (name, invite) => {
        const client = await electron.launch({
          args: ['.', '--user-data-dir=' + join(root, name), '--mute-audio', '--use-fake-device-for-media-stream',
            ...(invite ? [invite] : [])],
          env: {...process.env, ROOMTONE_TEST: '1', ROOMTONE_SERVER: 'http://127.0.0.1:9787'},
        })
        clients.push(client)
        const page = await client.firstWindow({timeout: 10000})
        page.setDefaultTimeout(10000)
        expect(await client.evaluate(({BrowserWindow}) =>
          BrowserWindow.getAllWindows()[0].webContents.isAudioMuted())).toBe(true)
        await page.getByLabel('Your name').fill(name)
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

test('layouts focus a presentation and fullscreen follows one speaker until sharing ends', async ({openClient}) => {
  const {page: host} = await openClient('Alex')
  const {page: guest} = await openClient('Bea', await host.evaluate(() => window.testInvite))
  const stage = guest.locator('.stage')
  const share = stage.locator('figure[data-kind=share]')
  const people = stage.locator('figure[data-kind=person]')
  await expect(stage).toHaveAttribute('data-layout', 'grid')
  await expect(people).toHaveCount(2)
  await button(host, 'Test movie').click()
  await expect(stage).toHaveAttribute('data-layout', 'sidebar', {timeout: 15000})
  await expect(share).toBeVisible()
  expect((await share.boundingBox())!.width).toBeGreaterThan((await people.first().boundingBox())!.width)

  for (const [choice, layout] of [['Grid', 'grid'], ['Sidebar', 'sidebar'], ['Spotlight', 'spotlight'], ['Auto', 'sidebar']]) {
    await button(guest, 'Change layout').click()
    await button(guest, choice).click()
    await expect(stage).toHaveAttribute('data-layout', layout)
  }
  await share.getByRole('button', {name: 'Fullscreen', exact: true}).click()
  await expect(stage).toHaveAttribute('data-layout', 'fullscreen')
  await expect.poll(() => guest.evaluate(() => !!document.fullscreenElement)).toBe(true)
  const pip = stage.locator('.speaker-pip')
  await expect(pip.locator('figure[data-kind=person]')).toHaveCount(1)
  await expect(pip).toContainText('Alex')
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

  await button(host, 'Sources').click()
  await host.locator('[data-sending=Movie]').getByRole('button', {name: 'Remove'}).click()
  await expect(stage).toHaveAttribute('data-layout', 'grid')
  await expect(pip).toHaveCount(0)
  await expect.poll(() => guest.evaluate(() => !!document.fullscreenElement)).toBe(false)
})

test('screen picker starts a video-only share without discovering audio apps', async ({openClient}) => {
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
  await start.click()
  await expect(picker).toHaveCount(0)
  await expect(page.locator('figure[data-kind=share]')).toBeVisible()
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
