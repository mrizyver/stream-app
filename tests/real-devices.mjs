// Explicit local check only. No room, recording, fake devices or speaker playback.
import {_electron as electron} from 'playwright'
import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import assert from 'node:assert/strict'

const executablePath = process.argv[2]
const profile = await mkdtemp(join(tmpdir(), 'roomtone-devices-'))
let client
try {
  client = await electron.launch({
    executablePath,
    args: [...(executablePath ? [] : ['.']), '--user-data-dir=' + profile, '--mute-audio'],
    env: {...process.env, ROOMTONE_TEST: '0'},
  })
  const page = await client.firstWindow()
  const muted = await client.evaluate(({BrowserWindow}) => {
    const contents = BrowserWindow.getAllWindows()[0].webContents
    contents.setAudioMuted(true)
    return contents.isAudioMuted()
  })
  assert.ok(muted)
  assert.equal(await page.evaluate(() => window.desktop.testMode), false)
  const click = name => page.getByRole('button', {name, exact: true}).click()
  await click('Preview camera')
  await click('Preview microphone')
  // Wait for actual frames and a nonzero meter, including time for native prompts.
  await page.waitForFunction(() => {
    const error = document.querySelector('[role=alert]')
    if (error) throw Error(error.textContent)
    return document.querySelector('video')?.getVideoPlaybackQuality().totalVideoFrames >= 10 &&
      document.querySelector('meter')?.value > 0
  }, null, {timeout: 30000})
  const result = await page.evaluate(() => {
    const video = document.querySelector('video')
    return {
      frames: video.getVideoPlaybackQuality().totalVideoFrames,
      resolution: video.videoWidth + '×' + video.videoHeight,
      microphoneLevel: document.querySelector('meter').value,
      devices: [...document.querySelectorAll('.preview select')].map(select => select.selectedOptions[0].text),
    }
  })
  await click('Stop microphone')
  await click('Stop camera')
  await page.waitForFunction(() => !document.querySelector('video, meter'))
  console.log(result)
} finally {
  await client?.close()
  await rm(profile, {recursive: true, force: true, maxRetries: 3})
}
