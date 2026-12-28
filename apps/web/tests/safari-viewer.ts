import {webOrigin} from './ports'
import {chromium} from 'playwright'
import {openRealFilm} from './real-film'
import {spawn} from 'node:child_process'
import {setTimeout as delay} from 'node:timers/promises'
import {strict as assert} from 'node:assert'
import {installSyntheticMedia, button, copyInvitation, join} from './fixtures'

const origin = webOrigin
const driver = spawn('/usr/bin/safaridriver', ['-p', '14731'], {stdio: ['ignore', 'ignore', 'inherit']})
driver.on('error', () => { throw Error('Safari WebDriver is unavailable') })
let session = ''
async function request(path: string, data?: object, method = data ? 'POST' : 'GET') {
  const response = await fetch('http://127.0.0.1:14731' + path, {
    method, headers: {'Content-Type': 'application/json'}, body: JSON.stringify(data),
    signal: AbortSignal.timeout(path === '/session' ? 60000 : 25000),
  })
  const {value} = await response.json()
  if (!response.ok) throw Error(value?.message ?? 'Safari WebDriver failed')
  return value
}
async function script(source: string, ...args: unknown[]) {
  return request('/session/' + session + '/execute/sync', {script: source, args})
}
async function until(source: string) {
  const end = Date.now() + 20000
  while (Date.now() < end) {
    const value = await script(source)
    if (value) return value
    await delay(250)
  }
  const status = await script(`return {
    visibility: document.visibilityState,
    context: window.roomtoneTest?.call.context.state,
    levels: window.roomtoneTest?.probe().map(({kind, muted, volume, level}) => ({kind, muted, volume, level})),
    error: document.querySelector('[role=alert]')?.innerText
  }`)
  throw Error('Safari timed out waiting for ' + source + ' ' + JSON.stringify(status))
}

async function run() {
  let chrome
  try {
    // Wait for this driver to listen before requesting a session.
    const deadline = Date.now() + 5000
    while (true) {
      if (driver.exitCode !== null || Date.now() >= deadline) throw Error('The isolated Safari driver could not start')
      const ready = await request('/status').catch(() => undefined)
      if (ready?.ready) break
      await delay(100)
    }
    const result = await request('/session', {capabilities: {alwaysMatch: {browserName: 'safari'}}})
    session = result.sessionId
    console.log('Safari', result.capabilities.browserVersion)
    const real = process.env.ROOMTONE_WEB_TAB === '1' ? await openRealFilm(origin) : undefined
    chrome = real?.browser ?? await chromium.launch({channel: 'chrome', args: ['--mute-audio', '--use-fake-device-for-media-stream']})
    const context = real?.context ?? await chrome.newContext({baseURL: origin})
    await context.addInitScript('const __name = value => value; (' + installSyntheticMedia.toString() + ')(' + !!real + ')')
    console.log('Chrome', chrome.version(), real ? 'real tab' : 'injected video and audio')
    context.on('page', page => page.on('pageerror', error => console.error(error.name, error.message)))
    const presenter = await context.newPage()
    const guest = process.env.ROOMTONE_WEB_GUEST === '1'
    if (guest) await join(presenter, 'Presenter')
    const url = guest ? await copyInvitation(presenter) : origin
    await request('/session/' + session + '/url', {url})
    if (guest) {
      await until("return !!document.querySelector('#browser[href]')")
      await script("document.querySelector('#browser').click()")
    }
    await until("return !!document.querySelector('form')")
    await script(`
      const media = HTMLMediaElement.prototype
      const muted = Object.getOwnPropertyDescriptor(media, 'muted')
      Object.defineProperty(media, 'muted', {...muted, set() { muted.set.call(this, true) }})
      const play = media.play
      media.play = function() { this.muted = true; return play.call(this) }
      window.inputRequests = 0
      const devices = navigator.mediaDevices
      Object.defineProperty(devices, 'getUserMedia', {value: () => {
        window.inputRequests++
        throw Error('Unexpected input request')
      }})
      window.copied = ''
      Object.defineProperty(navigator, 'clipboard', {value: {writeText: value => { window.copied = value }}})
      const field = document.querySelector('input[autocomplete=nickname]')
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, 'Viewer')
      field.dispatchEvent(new Event('input', {bubbles:true}))
    `)
    const click = async (selector: string) => {
      await until("return !!document.querySelector('" + selector + "')")
      await script('document.querySelector(arguments[0]).click()', selector)
    }
    const action = guest ? '.join-actions button[type=submit]' : '.join-actions button[type=button]'
    const enabled = "return document.querySelector('" + action + "')?.disabled === false"
    await until(enabled)
    // The join gesture must unlock audio. Use a native WebDriver click here.
    const element = await request('/session/' + session + '/element', {using: 'css selector', value: action})
    const submit = '/session/' + session + '/element/' + Object.values(element)[0]
    await request(submit + '/click', {})
    if (await script(enabled)) {
      // The first click can activate a background Safari window without submitting.
      await request(submit + '/value', {text: '\uE007'})
    }
    await until("return !!document.querySelector('[aria-label=Leave]')")
    if (!guest) {
      await click('[aria-label="Copy invite"]')
      const invite = await until('return window.copied')
      assert.ok(invite.startsWith(webOrigin + '/join#'))
      assert.match(invite.slice(webOrigin.length + 6), /^[a-zA-Z0-9_-]{32}$/)
      await join(presenter, 'Presenter', invite)
    }
    console.log('Safari role', guest ? 'guest via Chrome invitation' : 'room host')
    await click('[aria-label="Share film"]')
    await until("return document.querySelector('dialog[open]')?.textContent.includes('Chrome')")
    await click('dialog [aria-label=Close]')
    await until("return !document.querySelector('dialog[open]')")
    if (real) await presenter.bringToFront()
    await button(presenter, 'Share film').click()
    await button(presenter, 'Mute stream sound').waitFor({timeout: 15000})
    await button(presenter, 'Microphone on').click()
    if (real && await script('return document.hidden')) {
      const current = await request('/session/' + session + '/window')
      await request('/session/' + session + '/window', {handle: current})
      await request('/session/' + session + '/window/maximize', {})
    }
    console.log('Safari viewer visibility', await script('return document.visibilityState'))
    await until("return document.querySelector('figure[data-kind=share] video')?.videoWidth > 0")
    const measured = await until(`
      const sources = window.roomtoneTest?.probe() ?? []
      const level = kind => sources.find(item => item.kind === kind)?.level ?? 0
      return level('mic') > 0.03 && level('system') > 0.03 && {voice:level('mic'), film:level('system')}
    `)
    console.log('Decoded video and independent levels', measured)
    await script(`
      document.querySelector('[aria-label="Stream audio for Presenter"]').click()
      const input = document.querySelector('[aria-label="Stream sound volume"]')
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '30')
      input.dispatchEvent(new Event('input', {bubbles:true}))
    `)
    await until("return window.roomtoneTest.probe().find(item => item.kind === 'system')?.volume === 0.3")
    const reduced = await until(`
      const sources = window.roomtoneTest.probe()
      const voice = sources.find(item => item.kind === 'mic')?.level ?? 0
      const film = sources.find(item => item.kind === 'system')?.level ?? 0
      return voice > 0.06 && film > 0.015 && film < 0.06 && {voice, film}
    `)
    console.log('At 30% film volume', reduced)
    assert.equal(await script('return window.inputRequests'), 0)
    if (process.env.ROOMTONE_WEB_RECOVERY === '1') {
      const current = await request('/session/' + session + '/window')
      await request('/session/' + session + '/window/minimize', {})
      await until("return document.hidden")
      await delay(3500)
      console.log('Background audio', await script("return window.roomtoneTest.probe().map(({kind, level}) => ({kind, level}))"))
      await request('/session/' + session + '/window', {handle: current})
      await request('/session/' + session + '/window/maximize', {})
      await until("return !document.hidden")
      const recovered = await until(`
        const sources = window.roomtoneTest.probe()
        const voice = sources.find(item => item.kind === 'mic')?.level ?? 0
        const film = sources.find(item => item.kind === 'system')
        return voice > 0.03 && film?.volume === 0.3 && film.level > 0.01 && {voice, film: film.level}
      `)
      console.log('Recovered after returning', recovered)
    }
    const currentCapture = () => presenter.evaluate(() => {
      const call = (window as unknown as {roomtoneTest: {call: import('../src/call').WebCall}}).roomtoneTest.call
      const sound = call.source('system')!
      return {id: sound.audio!.capture.id, status: sound.audio!.capture.readyState, enabled: sound.track.enabled}
    })
    const before = await currentCapture()
    // Keep Safari foregrounded after initial capture. Only the picker requires a user gesture.
    const toggleFilm = async (label: string) => {
      const control = button(presenter, label)
      await control.waitFor()
      await control.evaluate(element => (element as HTMLButtonElement).click())
    }
    await toggleFilm('Mute stream sound')
    await until("return window.roomtoneTest.probe().some(item => item.kind === 'system' && item.muted && item.level < 0.005)")
    assert.deepEqual(await currentCapture(), {...before, enabled: false})
    await toggleFilm('Unmute stream sound')
    await until("return window.roomtoneTest.probe().some(item => item.kind === 'system' && item.volume === 0.3 && item.level > 0.01)")
    assert.deepEqual(await currentCapture(), before)
    await toggleFilm('Stop sharing')
    await until("return !document.querySelector('figure[data-kind=share]')")
    if (guest) {
      await button(presenter, 'Call settings').click()
      await button(presenter, 'End room').click()
      await button(presenter, 'Confirm end room').click()
    } else {
      await click('[aria-label="Call settings"]')
      await until("return !!document.querySelector('[aria-label=\"End room\"]')")
      await click('[aria-label="End room"]')
      await until("return !!document.querySelector('dialog[open] [aria-label=\"Confirm end room\"]')")
      await click('[aria-label="Confirm end room"]')
    }
    await until("return !!document.querySelector('form')")
    await presenter.getByRole('button', {name: 'Create a room'}).waitFor()
    console.log('Safari viewer passed invitation, no input access, Chrome warning, film, voice, volume, mute, unmute, stop and host closure')
  } finally {
    await chrome?.close()
    if (session) await request('/session/' + session, undefined, 'DELETE').catch(() => {})
    driver.kill()
  }
}
run().catch(error => {
  console.error(error.stack)
  process.exitCode = 1
})
