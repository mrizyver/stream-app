import {test as base, expect, _electron as electron, type ElectronApplication, type Locator, type Page} from '@playwright/test'
import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

type Result = 'pause' | 'play' | 'toggle' | 'error'
type Mock = {requests: number; result: Result; seeks: string[]; unavailable: boolean}
type Client = {client: ElectronApplication; page: Page; requests: () => Promise<number>; respond: (result: Result) => Promise<void>}
type OpenClient = (name: string, invite?: string) => Promise<Client>

const button = (page: Page | Locator, name: string) => page.getByRole('button', {name, exact: true})
const share = (page: Page, owner: string) => page.locator('figure[data-kind=share][aria-label^="' + owner + ' · "]')
const control = (tile: Locator) => tile.locator('[data-playback-control]')
const inviteLink = (page: Page) => page.evaluate(() => (window as Window & {testInvite?: string}).testInvite!)

const test = base.extend<{openClient: OpenClient}>({
  openClient: async ({}, use) => {
    const root = await mkdtemp(join(tmpdir(), 'roomtone-playback-'))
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
        await page.emulateMedia({reducedMotion: 'no-preference'})
        expect(await client.evaluate(({BrowserWindow}) =>
          BrowserWindow.getAllWindows()[0].webContents.isAudioMuted())).toBe(true)
        await client.evaluate(({ipcMain}) => {
          const mock: Mock = {requests: 0, result: 'toggle', seeks: [], unavailable: false}
          Object.assign(globalThis, {mock})
          ipcMain.removeHandler('seek')
          ipcMain.handle('seek', (_, direction: string) => {
            mock.seeks.push(direction)
            return {ok: true, value: mock.unavailable ? 'unavailable' : 'sent'}
          })
          ipcMain.removeHandler('play-pause')
          ipcMain.handle('play-pause', () => {
            mock.requests++
            return mock.result === 'error' ? {ok: false, error: 'Test playback failure'} : {ok: true, value: mock.result}
          })
          ipcMain.removeHandler('screens')
          ipcMain.removeHandler('select-screen')
          ipcMain.handle('screens', () => ({ok: true, value: [
            {id: 'window:1:0', label: 'Presentation', thumbnail: ''},
            {id: 'screen:0:0', label: 'Entire display', thumbnail: ''},
          ]}))
          ipcMain.handle('select-screen', () => ({ok: true}))
        })
        await page.getByLabel('Your name').waitFor()
        await page.evaluate(() => {
          Object.defineProperty(navigator.mediaDevices, 'getDisplayMedia', {
            value: () => navigator.mediaDevices.getUserMedia({video: true}),
          })
        })
        const field = page.getByLabel('Your name')
        // Set the fixture name without taking keyboard focus from a concurrent desktop session.
        await field.evaluate((input: HTMLInputElement, value) => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
          input.dispatchEvent(new Event('input', {bubbles: true}))
        }, name)
        await expect(field).toHaveValue(name)
        await button(page, invite ? 'Join room' : 'Create a room').click()
        await page.waitForFunction(() => (window as Window & {testInvite?: string}).testInvite)
        return {
          client, page,
          requests: () => client.evaluate(() => (globalThis as unknown as {mock: Mock}).mock.requests),
          respond: result => client.evaluate((_, value) => {
            (globalThis as unknown as {mock: Mock}).mock.result = value
          }, result),
        }
      })
    } finally {
      await Promise.allSettled(clients.map(client => client.close()))
      await rm(root, {recursive: true, force: true, maxRetries: 3})
    }
  },
})

async function setGrant(page: Page, name: string, allow: boolean) {
  const tile = share(page, 'You')
  await tile.hover()
  await button(tile, 'Playback access').click()
  const popover = page.locator(':popover-open')
  await expect(popover).toBeVisible()
  await expect(popover).toContainText('may control another active player.')
  const grant = button(popover, 'Allow playback control for ' + name)
  const revoke = button(popover, 'Revoke playback control for ' + name)
  await (allow ? grant : revoke).click()
  await expect(allow ? revoke : grant).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(popover).toHaveCount(0)
}

async function focusShare(tile: Locator) {
  await tile.locator('video').click()
  await expect(tile).toBeFocused()
}

async function expectFeedback(tile: Locator, action: () => Promise<void>, result: Result | 'forward', reduced = false) {
  const feedback = tile.locator('[data-playback-feedback]')
  // Capture short pulses in the renderer even if the desktop is busy between polls.
  const observation = await tile.evaluateHandle(element => {
    const state: {result?: string; animation?: string; icons?: number} = {}
    const observer = new MutationObserver(() => {
      const notice = element.querySelector<HTMLElement>('[data-playback-feedback]')
      if (!notice) return
      state.result = notice.dataset.playbackFeedback
      state.animation = getComputedStyle(notice).animationName
      state.icons = notice.querySelectorAll('svg').length
    })
    observer.observe(element, {childList: true, subtree: true})
    return {state, observer}
  })
  try {
    await action()
    await expect.poll(() => observation.evaluate(({state}) => state)).toEqual({
      result, animation: reduced || result === 'error' ? 'none' : 'playback-feedback',
      icons: result === 'toggle' ? 2 : 1,
    })
    await expect(feedback).toHaveCount(0)
  } finally {
    await observation.evaluate(({observer}) => observer.disconnect())
    await observation.dispose()
  }
}

async function pressSpace(page: Page, tile: Locator, result: Result, reduced = false) {
  await expectFeedback(tile, () => page.keyboard.press('Space'), result, reduced)
}

async function clearFocus(page: Page) {
  await page.evaluate(() => (document.activeElement as HTMLElement).blur())
  await expect(page.locator('body')).toBeFocused()
}

// A 350 ms pulse can appear and disappear between two Playwright polls on
// a busy runner. Observe its insertion on the presenter before triggering it.
async function expectPulse(page: Page, name: string, trigger: () => Promise<void>) {
  const tile = page.locator('figure[data-kind=person][aria-label="' + name + '"]')
  const pulse = await tile.evaluateHandle(element => {
    const state = {count: 0, icon: false, animation: ''}
    const observer = new MutationObserver(records => {
      for (const record of records) {
        for (const item of record.addedNodes) {
          if (item instanceof HTMLElement && item.matches('[data-playback-notice]')) {
            state.count++
            state.icon = !!item.querySelector('svg.lucide-play')
            state.animation = getComputedStyle(item).animationName
          }
        }
      }
    })
    observer.observe(element, {childList: true})
    return {state, observer}
  })
  try {
    await trigger()
    await expect.poll(() => pulse.evaluate(({state}) => state.count)).toBe(1)
    await expect(tile.locator('[data-playback-notice]')).toHaveCount(0)
    expect(await pulse.evaluate(({state}) => state)).toEqual({count: 1, icon: true, animation: 'playback-fade'})
  } finally {
    await pulse.evaluate(({observer}) => observer.disconnect())
    await pulse.dispose()
  }
}

test('seek shortcuts and buttons respect focus, share selection, fullscreen and access', async ({openClient}) => {
  test.skip(process.platform === 'linux', 'Native seeking is available on macOS and Windows.')
  const host = await openClient('Alex')
  const invite = await inviteLink(host.page)
  const guest = await openClient('Bea', invite)
  const other = await openClient('Chris', invite)
  const alex = share(guest.page, 'Alex')
  const chris = share(guest.page, 'Chris')
  const seeks = (client: Client) => client.client.evaluate(() => (globalThis as unknown as {mock: Mock}).mock.seeks)
  await expect(host.page.getByText('connected · 3 people')).toBeVisible()
  await button(host.page, 'Test movie').click()
  await button(other.page, 'Test movie').click()
  await expect(control(alex)).toBeVisible()
  await expect(control(chris)).toBeVisible()
  await clearFocus(guest.page)
  await guest.page.keyboard.press('ArrowRight')
  await expect(guest.page.getByText('Select a stream first.')).toBeVisible()
  await focusShare(alex)
  const back = button(alex, 'Seek backward')
  const forward = button(alex, 'Seek forward')
  await expect(back).toHaveAttribute('data-tip', 'Back')
  await expect(forward).toHaveAttribute('data-tip', 'Forward')
  await expect(back).toHaveCSS('opacity', '1')
  const checkButtons = async (tile: Locator) => {
    const {center, playback, overlap} = await tile.evaluate(figure => {
      const buttons = [...figure.querySelectorAll(':scope > button, .fullscreen-devices > button')]
      const bounds = buttons.map(item => item.getBoundingClientRect())
      const overlap = bounds.some((a, i) => bounds.slice(i + 1).some(b =>
        a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom))
      const playback = buttons.filter(item => item.hasAttribute('data-playback-button'))
        .map(item => item.getBoundingClientRect().left + item.getBoundingClientRect().width / 2)
      const box = figure.getBoundingClientRect()
      return {center: box.left + box.width / 2, playback, overlap}
    })
    expect(overlap).toBe(false)
    expect(playback).toHaveLength(3)
    expect(playback[1]).toBeCloseTo(center, 0)
    expect(playback[1] - playback[0]).toBeCloseTo(playback[2] - playback[1], 0)
  }
  await checkButtons(alex)
  await checkButtons(chris)
  await alex.dispatchEvent('keydown', {key: 'ArrowRight', repeat: true})
  await alex.dispatchEvent('keydown', {key: 'ArrowRight', isComposing: true})
  await guest.page.keyboard.press('Shift+ArrowLeft')
  await alex.evaluate(tile => {
    const text = document.createElement('input')
    text.value = 'abc'
    tile.appendChild(text)
    text.focus()
    text.setSelectionRange(2, 2)
  })
  await guest.page.keyboard.press('ArrowLeft')
  const field = alex.getByRole('textbox')
  expect(await field.evaluate(input => (input as HTMLInputElement).selectionStart)).toBe(1)
  await field.evaluate(input => input.remove())
  await button(guest.page, 'Stream audio for Alex').click()
  const volume = alex.getByLabel('Movie audio volume')
  await volume.focus()
  await guest.page.keyboard.press('ArrowLeft')
  await guest.page.keyboard.press('Escape')
  await expect.poll(() => seeks(host)).toEqual([])
  await expect.poll(() => seeks(other)).toEqual([])
  await focusShare(alex)
  await guest.page.emulateMedia({reducedMotion: 'reduce'})
  await expectFeedback(alex, () => guest.page.keyboard.press('ArrowRight'), 'forward', true)
  await expect.poll(() => seeks(host)).toEqual(['forward'])
  await back.click()
  await expect.poll(() => seeks(host)).toEqual(['forward', 'backward'])
  await expect(alex.locator('[data-playback-feedback]')).toHaveCount(0)
  // Test the in-call fullscreen target independently of the macOS Space transition.
  await guest.client.evaluate(({BrowserWindow}) => {
    const contents = BrowserWindow.getAllWindows()[0].webContents
    contents.removeAllListeners('enter-html-full-screen')
    contents.removeAllListeners('leave-html-full-screen')
  })
  await chris.hover()
  await button(chris, 'Fullscreen').click()
  await expect(guest.page.locator('.stage')).toHaveAttribute('data-layout', 'fullscreen')
  await checkButtons(chris)
  await guest.page.locator('.speaker-pip').focus()
  await guest.page.keyboard.press('ArrowLeft')
  await clearFocus(guest.page)
  await guest.page.keyboard.press('ArrowRight')
  await expect.poll(() => seeks(other)).toEqual(['forward'])
  await chris.hover()
  await button(chris, 'Exit fullscreen').click()
  await expect(guest.page.locator('.stage')).toHaveAttribute('data-layout', 'sidebar')
  await host.client.evaluate(() => { (globalThis as unknown as {mock: Mock}).mock.unavailable = true })
  await alex.focus()
  await forward.click()
  await expect(alex.getByText('Focus the shared video in Chrome.')).toBeVisible()
  await expect.poll(() => seeks(host)).toEqual(['forward', 'backward', 'forward'])
  await setGrant(host.page, 'Bea', false)
  await expect(back).toHaveAttribute('aria-disabled', 'true')
  await alex.focus()
  await Promise.all([
    expect(alex.locator('[data-playback-feedback]')).toContainText('Ask Alex to allow playback control.'),
    guest.page.keyboard.press('ArrowLeft'),
  ])
  await share(host.page, 'You').focus()
  await host.client.evaluate(() => { (globalThis as unknown as {mock: Mock}).mock.unavailable = false })
  await host.page.keyboard.press('ArrowLeft')
  await expect.poll(() => seeks(host)).toEqual(['forward', 'backward', 'forward', 'backward'])
  await expect.poll(() => seeks(other)).toEqual(['forward'])
})

test('playback control starts enabled and follows the selected share from anywhere in the call', async ({openClient}) => {
  const host = await openClient('Alex')
  const invite = await inviteLink(host.page)
  const guest = await openClient('Bea', invite)
  const other = await openClient('Chris', invite)
  const alex = share(guest.page, 'Alex')
  const chris = share(guest.page, 'Chris')
  const alexForChris = share(other.page, 'Alex')
  await expect(host.page.getByText('connected · 3 people')).toBeVisible()
  await button(host.page, 'Test movie').click()
  await expect(alex.locator('video')).toBeVisible({timeout: 15000})
  await expect(alexForChris.locator('video')).toBeVisible({timeout: 15000})
  await expect(control(alex)).toBeVisible()
  await expect(control(alexForChris)).toBeVisible()
  await expect(button(alex, 'Play or pause')).toBeVisible()
  await expect(button(alexForChris, 'Play or pause')).toBeVisible()
  await setGrant(host.page, 'Bea', false)
  await expect(control(alex)).toHaveCount(0)
  await expect(control(alexForChris)).toBeVisible()
  await expect(button(alex, 'Play or pause')).toHaveAttribute('aria-disabled', 'true')
  const locked = button(alex, 'Play or pause')
  const guidance = alex.locator('[data-playback-feedback]').getByText('Ask Alex to allow playback control.', {exact: true})
  await alex.hover()
  await expect(locked).toBeVisible()
  await expect(locked).toHaveCSS('opacity', '1')
  await expect(locked).toHaveAttribute('data-playback-button', 'true')
  await locked.hover()
  await expect(alex.getByRole('tooltip')).toHaveText('Ask Alex to allow playback control.')
  await guest.page.mouse.move(0, 0)
  await clearFocus(guest.page)
  await Promise.all([expect(guidance).toBeVisible(), pressSpace(guest.page, alex, 'error')])
  expect(await host.requests()).toBe(0)

  await setGrant(host.page, 'Bea', true)
  await expect(control(alex)).toBeVisible()
  await expect(control(alexForChris)).toBeVisible()
  await expect(button(alex, 'Play or pause')).toBeVisible()
  await expect(locked).toHaveAttribute('aria-disabled', 'false')
  await setGrant(host.page, 'Chris', false)
  await expect(control(alexForChris)).toHaveCount(0)
  await expect(control(alex)).toBeVisible()
  await expect(button(alexForChris, 'Play or pause')).toHaveAttribute('aria-disabled', 'true')
  await expect(button(alexForChris, 'Play or pause')).toBeVisible()
  await focusShare(alexForChris)
  await pressSpace(other.page, alexForChris, 'error')
  expect(await host.requests()).toBe(0)

  await focusShare(alex)
  for (const modifier of ['Shift', 'Control', 'Alt', 'Meta']) await guest.page.keyboard.press(modifier + '+Space')
  await alex.dispatchEvent('keydown', {key: ' ', code: 'Space', repeat: true})
  await alex.dispatchEvent('keydown', {key: ' ', code: 'Space', isComposing: true})
  expect(await host.requests()).toBe(0)

  let requests = 0
  async function checkSpace(result: Result = 'toggle') {
    await pressSpace(guest.page, alex, result)
    expect(await host.requests()).toBe(++requests)
  }
  // Space belongs to playback even if a text field or an interactive control has focus.
  await alex.evaluate(tile => {
    const field = document.createElement('input')
    tile.appendChild(field)
    field.focus()
  })
  await checkSpace()
  await expect(alex.getByRole('textbox')).toHaveValue('')
  await alex.getByRole('textbox').evaluate(field => field.remove())
  const audio = button(guest.page, 'Stream audio for Alex')
  await audio.focus()
  await checkSpace()
  await expect(guest.page.locator(':popover-open')).toHaveCount(0)
  await audio.click()
  const volume = guest.page.getByLabel('Movie audio volume', {exact: true})
  await volume.focus()
  await checkSpace()
  await expect(volume).toBeFocused()
  await audio.click()
  await button(guest.page, 'Share screen').click()
  const picker = guest.page.getByRole('dialog', {name: 'Share screen'})
  await expect(picker).toBeVisible()
  const radio = picker.getByRole('radio', {name: 'Presentation'})
  await radio.focus()
  await expect(radio).not.toBeChecked()
  await checkSpace()
  await expect(radio).not.toBeChecked()
  await guest.page.keyboard.press('Escape')
  await expect(picker).toHaveCount(0)

  const notice = host.page.locator('figure[data-kind=person][aria-label=Bea] [data-playback-notice]')
  await expect(notice).toHaveCount(0)
  await clearFocus(guest.page)
  await expectPulse(host.page, 'Bea', checkSpace)
  await expect(notice).toHaveCount(0)
  await alex.hover()
  await expectPulse(host.page, 'Bea', () => button(alex, 'Play or pause').click())
  expect(await host.requests()).toBe(++requests)
  await expect(notice).toHaveCount(0)

  await button(alex, 'Fullscreen').focus()
  await checkSpace()
  await expect(guest.page.locator('.stage')).toHaveAttribute('data-layout', 'sidebar')
  await button(alex, 'Fullscreen').click()
  await expect(guest.page.locator('.stage')).toHaveAttribute('data-layout', 'fullscreen')
  await expect(alex).toBeFocused()
  await host.respond('pause')
  await button(alex, 'Exit fullscreen').focus()
  await checkSpace('pause')
  await expect(guest.page.locator('.stage')).toHaveAttribute('data-layout', 'fullscreen')
  await host.respond('play')
  await clearFocus(guest.page)
  await checkSpace('play')
  await host.respond('error')
  await checkSpace('error')
  await alex.hover()
  await button(alex, 'Exit fullscreen').click()
  await expect(guest.page.locator('.stage')).toHaveAttribute('data-layout', 'sidebar')

  await button(other.page, 'Test movie').click()
  await expect(chris.locator('video')).toBeVisible({timeout: 15000})
  await expect(control(chris)).toBeVisible()
  await setGrant(other.page, 'Bea', false)
  await expect(control(chris)).toHaveCount(0)
  await focusShare(chris)
  await pressSpace(guest.page, chris, 'error')
  expect(await other.requests()).toBe(0)
  await setGrant(other.page, 'Bea', true)
  await expect(control(chris)).toBeVisible()
  await focusShare(chris)
  await clearFocus(guest.page)
  await alex.hover()
  await guest.page.emulateMedia({reducedMotion: 'reduce'})
  await pressSpace(guest.page, chris, 'toggle', true)
  await guest.page.emulateMedia({reducedMotion: 'no-preference'})
  expect(await other.requests()).toBe(1)
  expect(await host.requests()).toBe(requests)
  expect(await guest.requests()).toBe(0)

  await setGrant(host.page, 'Bea', false)
  await expect(control(alex)).toHaveCount(0)
  await expect(button(alex, 'Play or pause')).toHaveAttribute('aria-disabled', 'true')
  await expect(locked).toBeVisible()
  await expect(control(chris)).toBeVisible()
  await focusShare(alex)
  await Promise.all([expect(guidance).toBeVisible(), pressSpace(guest.page, alex, 'error')])
  expect(await host.requests()).toBe(requests)
  expect(await other.requests()).toBe(1)
  await setGrant(host.page, 'Chris', true)
  await expect(control(alexForChris)).toBeVisible()
  await expect(control(alex)).toHaveCount(0)
  await host.respond('toggle')
  await focusShare(alexForChris)
  await expectPulse(host.page, 'Chris', () => pressSpace(other.page, alexForChris, 'toggle'))
  expect(await host.requests()).toBe(++requests)
})

async function startSharing(page: Page, source: string) {
  await button(page, 'Share screen').click()
  const picker = page.getByRole('dialog', {name: 'Share screen'})
  await picker.getByRole('radio', {name: source, exact: true}).check()
  await picker.getByRole('checkbox', {name: 'Share sound'}).uncheck()
  await button(picker, 'Start sharing').click()
  await expect(picker).toHaveCount(0)
  await expect(share(page, 'You')).toContainText(source)
}

test('only the presenter requests playback access, and can retry a denial without restarting the share', async ({openClient}) => {
  const host = await openClient('Alex')
  const guest = await openClient('Bea', await inviteLink(host.page))
  const alex = share(guest.page, 'Alex')
  await expect(host.page.getByText('connected · 2 people')).toBeVisible()
  await host.client.evaluate(({ipcMain}) => {
    ipcMain.removeHandler('playback-access')
    let attempts = 0
    ipcMain.handle('playback-access', () => ++attempts === 1
      ? {ok: false, error: 'Allow Electron.app in System Settings → Privacy & Security → Accessibility.'}
      : {ok: true, value: 'ready'})
  })
  await startSharing(host.page, 'Presentation')
  await expect(host.page.getByRole('alert')).toContainText('Accessibility')
  if (process.platform === 'darwin') await expect(button(host.page, 'Open Settings')).toBeVisible()
  await expect(alex.locator('video')).toBeVisible()
  await expect(control(alex)).toHaveCount(0)
  await pressSpace(guest.page, alex, 'error')
  expect(await host.requests()).toBe(0)
  await share(host.page, 'You').hover()
  await button(host.page, 'Playback access').click()
  await button(host.page, 'Enable playback control').click()
  await expect(control(alex)).toBeVisible()
  await pressSpace(guest.page, alex, 'toggle')
  expect(await host.requests()).toBe(1)
  await button(host.page, 'Stop sharing').click()
  await expect(alex).toHaveCount(0)
  await button(host.page, 'Share screen').click()
  const picker = host.page.getByRole('dialog', {name: 'Share screen'})
  const consent = picker.getByRole('checkbox', {name: /Allow viewers to play or pause/})
  await expect(consent).toBeChecked()
  await consent.uncheck()
  await picker.getByRole('radio', {name: 'Presentation'}).check()
  await button(picker, 'Start sharing').click()
  await expect(alex.locator('video')).toBeVisible()
  await expect(control(alex)).toHaveCount(0)
  await pressSpace(guest.page, alex, 'error')
  expect(await host.requests()).toBe(1)

  // The presenter can control their own player without granting any viewers access.
  const own = share(host.page, 'You')
  await clearFocus(host.page)
  await pressSpace(host.page, own, 'toggle')
  expect(await host.requests()).toBe(2)
  await expect(control(alex)).toHaveCount(0)
  await expect(button(alex, 'Play or pause')).toBeVisible()
  await own.dispatchEvent('keydown', {key: ' ', code: 'Space', repeat: true})
  await host.page.keyboard.press('Shift+Space')
  await button(host.page, 'Leave').click()
  await host.page.keyboard.press('Space')
  await expect(button(host.page, 'Confirm leave')).toHaveCount(0)
  await expect(own).toBeVisible()
  expect(await host.requests()).toBe(2)

  await own.hover()
  await button(own, 'Fullscreen').click()
  await expect(host.page.locator('.stage')).toHaveAttribute('data-layout', 'fullscreen')
  await host.respond('pause')
  await pressSpace(host.page, own, 'pause')
  expect(await host.requests()).toBe(3)
  await own.hover()
  await button(own, 'Exit fullscreen').click()
  await expect(host.page.locator('.stage')).not.toHaveAttribute('data-layout', 'fullscreen')
  await expect.poll(() => host.page.evaluate(() => !!document.fullscreenElement)).toBe(false)
  await button(host.page, 'Stop sharing').click()
  await expect(own).toHaveCount(0)
  await clearFocus(host.page)
  await host.page.keyboard.press('Space')
  expect(await host.requests()).toBe(3)
})

test('revocation survives room updates, while new shares and late arrivals get fresh playback grants', async ({openClient}) => {
  const host = await openClient('Alex')
  const invite = await inviteLink(host.page)
  const guest = await openClient('Bea', invite)
  const alex = share(guest.page, 'Alex')
  await expect(host.page.getByText('connected · 2 people')).toBeVisible()
  await button(host.page, 'Test movie').click()
  await expect(control(alex)).toBeVisible()
  await setGrant(host.page, 'Bea', false)
  await expect(control(alex)).toHaveCount(0)

  const other = await openClient('Chris', invite)
  const alexForChris = share(other.page, 'Alex')
  await expect(host.page.getByText('connected · 3 people')).toBeVisible()
  await expect(control(alexForChris)).toBeVisible()
  await expect(control(alex)).toHaveCount(0)
  await button(host.page, 'Turn camera on').click()
  await expect(guest.page.locator('figure[data-kind=person][aria-label=Alex] video')).toBeVisible()
  await expect(control(alex)).toHaveCount(0)
  await expect(button(alex, 'Play or pause')).toBeVisible()
  await focusShare(alex)
  await pressSpace(guest.page, alex, 'error')
  expect(await host.requests()).toBe(0)
  await focusShare(alexForChris)
  await pressSpace(other.page, alexForChris, 'toggle')
  expect(await host.requests()).toBe(1)
  await button(host.page, 'Stop sharing').click()
  await expect(alex).toHaveCount(0)
  await expect(alexForChris).toHaveCount(0)
  await guest.page.keyboard.press('Space')
  expect(await host.requests()).toBe(1)

  await startSharing(host.page, 'Presentation')
  await expect(alex).toContainText('Presentation')
  await expect(alexForChris).toContainText('Presentation')
  await expect(control(alex)).toBeVisible()
  await expect(control(alexForChris)).toBeVisible()
  await focusShare(alex)
  await pressSpace(guest.page, alex, 'toggle')
  expect(await host.requests()).toBe(2)

  await button(guest.page, 'Leave').click()
  await expect(button(guest.page, 'Stay in call')).toBeFocused()
  await guest.page.keyboard.press('Space')
  await expect(button(guest.page, 'Confirm leave')).toHaveCount(0)
  expect(await host.requests()).toBe(2)
  await button(guest.page, 'Leave').click()
  await guest.page.keyboard.press('Escape')
  await expect(button(guest.page, 'Leave')).toBeFocused()
  await expect(alex).toBeVisible()

  await setGrant(host.page, 'Bea', false)
  await expect(control(alex)).toHaveCount(0)
  await button(guest.page, 'Leave').click()
  await button(guest.page, 'Confirm leave').click()
  await expect(host.page.getByText('connected · 2 people')).toBeVisible()
  await expect(alex).toHaveCount(0)
  await button(guest.page, 'Join room').click()
  await expect(host.page.getByText('connected · 3 people')).toBeVisible()
  await expect(alex.locator('video')).toBeVisible({timeout: 15000})
  await expect(control(alex)).toBeVisible()
  await focusShare(alex)
  await pressSpace(guest.page, alex, 'toggle')
  expect(await host.requests()).toBe(3)
  await button(host.page, 'Leave').click()
  await button(host.page, 'Confirm leave').click()
  await expect(alex).toHaveCount(0)
  await expect(alexForChris).toHaveCount(0)
})

const pipWindows = (client: ElectronApplication) => client.windows().filter(page => page.url().endsWith('?pip=1'))

async function focusPresenter(client: ElectronApplication) {
  await client.evaluate(({BrowserWindow}) => {
    const main = BrowserWindow.getAllWindows().find(window => !window.webContents.getURL().endsWith('?pip=1'))!
    if (main.isMinimized()) main.restore()
    // macOS may coalesce focus changes across multiple test applications.
    // Drive the lifecycle event without taking focus from the user's app.
    main.isFocused = () => true
    main.emit('focus')
  })
  await expect.poll(() => pipWindows(client).length).toBe(0)
}

async function floatPresenter(client: ElectronApplication, minimize = false) {
  await client.evaluate(({BrowserWindow}, minimize) => {
    const main = BrowserWindow.getAllWindows().find(window => !window.webContents.getURL().endsWith('?pip=1'))!
    main.isFocused = () => false
    // Xvfb has no window manager to deliver native minimize events. Exercise
    // the same Electron handler there, as for the synthetic blur above.
    if (minimize && process.platform !== 'linux') main.minimize()
    else main.emit(minimize ? 'minimize' : 'blur')
  }, minimize)
  await expect.poll(() => pipWindows(client).length).toBe(1)
  const pip = pipWindows(client)[0]
  await expect(pip.locator('[data-pip-speaker]')).toBeVisible()
  await expect.poll(() => client.evaluate(({BrowserWindow}) => {
    const window = BrowserWindow.getAllWindows().find(window => window.webContents.getURL().endsWith('?pip=1'))
    return {onTop: window?.isAlwaysOnTop(), visible: window?.isVisible(), muted: window?.webContents.isAudioMuted()}
  })).toEqual({onTop: true, visible: true, muted: true})
  return pip
}

test('picture-in-picture controls change only the local camera and microphone', async ({openClient}) => {
  const host = await openClient('Alex')
  const guest = await openClient('Bea', await inviteLink(host.page))
  await expect(host.page.getByText('connected · 2 people')).toBeVisible()
  await focusPresenter(host.client)
  await startSharing(host.page, 'Presentation')
  const pip = await floatPresenter(host.client)
  await expect(pip.locator('[data-pip-speaker]')).toHaveText('Bea')
  const camera = guest.page.locator('figure[aria-label="Alex"] video')
  const muted = guest.page.locator('figure[aria-label="Alex"]').getByLabel('Microphone off')
  await expect(button(pip, 'Turn camera on')).toHaveAttribute('aria-pressed', 'false')
  await expect(button(pip, 'Unmute microphones')).toHaveAttribute('aria-pressed', 'false')
  const actions = pip.locator('.pip-actions')
  await pip.mouse.move(-1, -1)
  await expect(actions).toHaveCSS('opacity', '1')
  const picture = (await pip.locator('.pip-video').boundingBox())!
  const panel = (await actions.boundingBox())!
  expect(panel.y).toBeCloseTo(picture.y + picture.height, 0)
  expect(picture.x).toBeGreaterThan(0)
  expect(picture.y).toBeGreaterThan(0)
  await expect(button(pip, 'Close picture-in-picture')).toHaveCSS('opacity', '0')
  await expect(button(pip, 'Resize speaker')).toHaveCSS('opacity', '0')
  await pip.mouse.move(160, 90)
  await expect(actions).toHaveCSS('opacity', '1')
  await expect(button(pip, 'Close picture-in-picture')).toHaveCSS('opacity', '1')
  await expect(button(pip, 'Resize speaker')).toHaveCSS('opacity', '1')
  if (process.platform === 'darwin') {
    await expect(pip).toHaveScreenshot('floating-controls.png', {scale: 'css', animations: 'disabled'})
  }
  await button(pip, 'Resize speaker').click()
  await expect.poll(() => pip.evaluate(() => window.innerWidth)).toBeGreaterThan(320)
  const size = await pip.evaluate(() => ({width: window.innerWidth, height: window.innerHeight}))
  await button(pip, 'Unmute microphones').click()
  await expect(button(pip, 'Mute microphones')).toBeEnabled()
  await expect(muted).toHaveCount(0)
  await button(pip, 'Turn camera on').click()
  await expect(button(pip, 'Turn camera off')).toBeEnabled()
  await expect.poll(() => camera.evaluate((video: HTMLVideoElement) => video.videoWidth),
    {timeout: 15000}).toBeGreaterThan(0)
  const video = await camera.elementHandle()
  await button(pip, 'Mute microphones').click()
  await expect(muted).toBeVisible()
  await expect(button(pip, 'Unmute microphones')).toBeEnabled()
  expect(await camera.evaluate((current, original) => current === original, video)).toBe(true)
  await button(pip, 'Turn camera off').click()
  await expect(camera).toHaveCount(0)
  await expect(button(pip, 'Turn camera on')).toBeEnabled()
  await expect(share(guest.page, 'Alex')).toBeVisible()
  await focusPresenter(host.client)
  const again = await floatPresenter(host.client)
  await expect.poll(() => again.evaluate(() => ({width: window.innerWidth, height: window.innerHeight}))).toEqual(size)
  await focusPresenter(host.client)
  const own = share(host.page, 'You')
  await own.hover()
  await button(own, 'Fullscreen').click()
  await own.hover()
  const controls = own.getByRole('group', {name: 'Fullscreen controls'})
  await button(controls, 'Turn camera on').click()
  await expect(camera).toBeVisible()
  await expect(button(controls, 'Turn camera off')).toBeEnabled()
  await button(controls, 'Unmute microphones').click()
  await expect(muted).toHaveCount(0)
  await expect(button(controls, 'Mute microphones')).toBeEnabled()
  await expect(own.locator('video').first()).toBeVisible()
})

test('floating picture-in-picture follows speakers and preserves playback access on window and display shares', async ({openClient}) => {
  const host = await openClient('Alex')
  const invite = await inviteLink(host.page)
  const guest = await openClient('Bea', invite)
  const other = await openClient('Chris', invite)
  const alex = share(guest.page, 'Alex')
  const alexForChris = share(other.page, 'Alex')
  await expect(host.page.getByText('connected · 3 people')).toBeVisible()
  await focusPresenter(host.client)
  await startSharing(host.page, 'Presentation')
  expect(pipWindows(host.client)).toHaveLength(0)
  await expect(control(alex)).toBeVisible()
  await expect(control(alexForChris)).toBeVisible()
  await button(guest.page, 'Test return').click()
  const pip = await floatPresenter(host.client)
  const speaker = pip.locator('[data-pip-speaker]')
  await expect(speaker).toHaveText('Bea', {timeout: 15000})
  await button(guest.page, 'Mute microphones').click()
  await button(other.page, 'Turn camera on').click()
  await button(other.page, 'Test return').click()
  await expect(speaker).toHaveText('Chris', {timeout: 15000})
  await expect.poll(() => pip.evaluate(() => {
    const camera = document.querySelector('img')
    return !!camera?.naturalWidth && camera.src.startsWith('data:image/jpeg;base64,')
  }), {timeout: 15000}).toBe(true)
  await expect(pip.locator('img')).toHaveCSS('transform', 'none')
  await button(other.page, 'Mute microphones').click()
  await expect(speaker).toHaveText('Chris')

  await focusShare(alex)
  const notice = pip.locator('[data-playback-notice]')
  const frames = await pip.evaluateHandle(() => {
    const camera = document.querySelector('img')!
    const result = {interrupted: false, framesDuringPulse: 0, pulses: 0, icon: false, fill: ''}
    const observer = new MutationObserver(records => {
      for (const record of records) {
        for (const added of record.addedNodes) {
          if (added instanceof HTMLElement && added.matches('[data-playback-notice]')) {
            result.pulses++
            result.icon = !!added.querySelector('svg.lucide-play')
            result.fill = getComputedStyle(added).animationFillMode
          }
        }
      }
      if (!camera.isConnected || document.querySelector('[data-pip-speaker]')?.textContent !== 'Chris') {
        result.interrupted = true
      }
      if (document.querySelector('[data-playback-notice]') && records.some(record => record.target === camera)) {
        result.framesDuringPulse++
      }
    })
    observer.observe(document.querySelector('.floating-pip')!, {
      subtree: true, childList: true, attributes: true, attributeFilter: ['src'],
    })
    return {result, observer}
  })
  await guest.page.keyboard.press('Space')
  await expect.poll(() => frames.evaluate(({result}) => result.pulses)).toBe(1)
  await expect(notice).toHaveCount(0)
  const playback = await frames.evaluate(({result, observer}) => {
    observer.disconnect()
    return result
  })
  expect(playback.interrupted).toBe(false)
  expect(playback.pulses).toBe(1)
  expect(playback.icon).toBe(true)
  expect(playback.fill).toBe('forwards')
  expect(playback.framesDuringPulse).toBeGreaterThan(0)
  await expect(speaker).toHaveText('Chris')
  expect(await host.requests()).toBe(1)
  await expect(pip.getByRole('button')).toHaveCount(4)
  await expect(control(alex)).toBeVisible()
  await expect(control(alexForChris)).toBeVisible()

  await pip.locator('.floating-pip').hover()
  await button(pip, 'Close picture-in-picture').click()
  await expect.poll(() => pipWindows(host.client).length).toBe(0)
  await focusPresenter(host.client)
  await expect(share(host.page, 'You')).toContainText('Presentation')
  await button(host.page, 'Enable picture-in-picture').click()
  await expect(button(host.page, 'Disable picture-in-picture')).toBeVisible()
  const reopened = await floatPresenter(host.client)
  await expect(reopened.getByRole('button')).toHaveCount(4)
  await expect(control(alex)).toBeVisible()
  await expect(control(alexForChris)).toBeVisible()
  await focusPresenter(host.client)
  await button(host.page, 'Disable picture-in-picture').click()
  await expect(button(host.page, 'Enable picture-in-picture')).toBeVisible()
  await button(host.page, 'Stop sharing').click()
  await expect(alex).toHaveCount(0)
  await startSharing(host.page, 'Entire display')
  await expect(button(host.page, 'Disable picture-in-picture')).toBeVisible()
  await expect(alex).toContainText('Entire display')
  await expect(control(alex)).toBeVisible()
  await expect(control(alexForChris)).toBeVisible()
  const displayPip = await floatPresenter(host.client, true)
  await expect(displayPip.locator('[data-pip-speaker]')).toHaveText('Chris')
  await button(host.page, 'Stop sharing').click()
  await expect.poll(() => pipWindows(host.client).length).toBe(0)
  await expect(alex).toHaveCount(0)
  await focusPresenter(host.client)
})
