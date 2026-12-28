import {chromium} from 'playwright'
import {randomUUID} from 'node:crypto'

export async function openRealFilm(origin: string) {
  const title = 'Roomtone synthetic film ' + randomUUID()
  const browser = await chromium.launch({
    channel: 'chrome',
    headless: false,
    args: ['--auto-select-tab-capture-source-by-title=' + title],
  })
  try {
    const context = await browser.newContext({baseURL: origin})
    await context.grantPermissions(['microphone'], {origin})
    const film = await context.newPage()
    // tsx preserves function names when serializing page callbacks.
    await film.addInitScript('globalThis.__name = value => value')
    await film.addInitScript(() => {
      // No hardware input is opened. The temporary permission only exposes sink labels.
      if (navigator.mediaDevices) {
        Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {value: () => { throw Error('Input disabled') }})
      }
    })
    film.on('pageerror', error => console.log('Film fixture:', error.message))
    await film.route('**/film-fixture', route => route.fulfill({
      contentType: 'text/html',
      body: '<button>Start film</button><canvas width="640" height="360"></canvas>',
    }))
    await film.goto('/film-fixture')
    await film.evaluate(title => {
      document.title = title
      const canvas = document.querySelector('canvas')!
      const ctx = canvas.getContext('2d')!
      document.querySelector('button')!.onclick = async () => {
        // Fail closed rather than sending a test signal to any physical device.
        const virtual = (await navigator.mediaDevices.enumerateDevices()).find(device =>
          device.kind === 'audiooutput' && device.deviceId !== 'default' && /^BlackHole 2ch\b/.test(device.label))
        if (!virtual) throw Error('BlackHole 2ch is required for silent tab capture')
        const audio = new AudioContext() as AudioContext & {setSinkId(id: string): Promise<void>; sinkId: string}
        await audio.setSinkId(virtual.deviceId)
        if (audio.sinkId !== virtual.deviceId) throw Error('Virtual sink unavailable')
        document.body.dataset.virtual = 'true'
        const tone = audio.createOscillator()
        const gain = audio.createGain()
        tone.frequency.value = 880
        gain.gain.value = 0.1
        // A moving spectrum avoids treating a constant test tone as background noise.
        for (let second = 0; second < 60; second++) {
          tone.frequency.setValueAtTime(880, second)
          tone.frequency.setValueAtTime(660, second + 0.4)
          tone.frequency.linearRampToValueAtTime(1200, second + 0.9)
        }
        tone.connect(gain).connect(audio.destination)
        tone.start()
        tone.stop(audio.currentTime + 60)
        void audio.resume()
        setInterval(() => {
          ctx.fillStyle = '#122d45'
          ctx.fillRect(0, 0, canvas.width, canvas.height)
          ctx.fillStyle = '#ff9258'
          ctx.fillRect(Math.floor(performance.now() / 10) % 600, 150, 40, 40)
        }, 33)
      }
    }, title)
    await film.getByRole('button', {name: 'Start film'}).click()
    await film.locator('body[data-virtual=true]').waitFor({timeout: 8000})
    return {browser, context}
  } catch (error) {
    await browser.close()
    throw error
  }
}
