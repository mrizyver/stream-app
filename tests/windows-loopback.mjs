import assert from 'node:assert/strict'
import {execFile, execFileSync} from 'node:child_process'
import {promisify} from 'node:util'
import {appendFile, mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import {chromium, _electron as electron} from 'playwright'

// This test must exercise audio rendering. Never turn on output on a user's PC.
assert.equal(process.platform, 'win32')
assert.equal(process.env.GITHUB_ACTIONS, 'true')
assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted')
assert.equal(process.env.ROOMTONE_WINDOWS_LOOPBACK_TEST, '1')
execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', String.raw`
  $ErrorActionPreference = 'Stop'
  $computer = Get-CimInstance Win32_ComputerSystem
  if ($computer.Model -notmatch 'Virtual Machine|Virtual Platform|KVM|VMware|VirtualBox') {
    throw 'Expected a virtual machine'
  }
  $devices = Get-CimInstance Win32_SoundDevice | Where-Object { $_.Status -eq 'OK' }
  $endpoints = @(Get-PnpDevice -Class AudioEndpoint -PresentOnly | Where-Object Status -eq 'OK')
  if (!$devices -or $devices.Name -notmatch 'VB-Audio' -or $endpoints.FriendlyName -notmatch 'VB-Audio' -or
      !($endpoints.FriendlyName -match '^(Speakers|CABLE In(put| 16 Ch)) \(VB-Audio Virtual Cable\)$')) {
    throw 'Only the VB-CABLE virtual output may be active'
  }
`], {stdio: 'inherit'})

const helper = resolve('native/windows/audio-capture.exe')
if (process.argv[2] === 'verify-output') process.exit(0)
const profile = await mkdtemp(join(tmpdir(), 'roomtone-loopback-'))
const browserTone = 880
const callTone = process.argv[2] ? 1100 : 440

async function render(page, frequency) {
  await page.evaluate(async hz => {
    const context = new AudioContext()
    const oscillator = context.createOscillator()
    const gain = context.createGain()
    gain.gain.value = 0.045
    oscillator.frequency.value = hz
    oscillator.connect(gain).connect(context.destination)
    await context.resume()
    oscillator.start()
    oscillator.stop(context.currentTime + 15)
    oscillator.onended = () => context.close()
    if (context.state !== 'running') throw Error('Could not render the test tone')
  }, frequency)
}

// Run this same capture function in the Electron main process for the production
// exclusion root, and in the test parent for the positive inclusion control.
function capture(_, {helper, target}) {
  const {spawn} = process.getBuiltinModule('node:child_process')
  return new Promise((resolve, reject) => {
    const processAudio = spawn(helper, ['capture', String(target), String(process.pid)],
      {windowsHide: true, stdio: ['pipe', 'pipe', 'pipe']})
    const chunks = []
    let error = ''
    const timer = setTimeout(() => {
      processAudio.stdin.end()
      setTimeout(() => processAudio.kill(), 2000).unref()
    }, 6000)
    processAudio.stderr.on('data', chunk => { error += chunk })
    processAudio.stdout.on('data', chunk => chunks.push(chunk))
    processAudio.on('error', reject)
    processAudio.on('close', code => {
      clearTimeout(timer)
      if (code !== 0) return reject(Error('Loopback failed: ' + error))
      resolve(Buffer.concat(chunks).toString('base64'))
    })
  })
}

function measure(base64) {
  const pcm = Buffer.from(base64, 'base64')
  const frames = pcm.length / 8
  assert.ok(frames >= 48000, 'Expected one second or more of 48 kHz stereo PCM')
  const peak = frequency => {
    let maximum = 0
    // One 100 ms window contains an integral number of periods of both tones.
    for (let start = 0; start + 4800 <= frames; start += 4800) {
      let x = 0, y = 0
      for (let i = 0; i < 4800; i++) {
        // The WebRTC return can have brief transients at packet boundaries.
        // Taper the cross-VM control just like the receiver's measurement.
        const weight = process.argv[2] ? 1 - Math.cos(2 * Math.PI * i / 4800) : 1
        const sample = weight * pcm.readFloatLE((start + i) * 8)
        const angle = 2 * Math.PI * frequency * i / 48000
        x += sample * Math.cos(angle)
        y += sample * Math.sin(angle)
      }
      maximum = Math.max(maximum, Math.hypot(x, y) / 2400)
    }
    return maximum
  }
  return {frames, call: peak(callTone), browser: peak(browserTone)}
}

let client, browser
try {
  if (process.argv[2]) {
    assert.equal(process.env.ROOMTONE_CROSS_VM, '1')
    const target = Number(process.argv[2])
    assert.ok(Number.isSafeInteger(target) && target > 0)
    const result = await promisify(execFile)(process.execPath, ['-e',
      'const capture = ' + capture.toString() + '; capture(null, JSON.parse(process.argv[1])).then(data => process.stdout.write(data))',
      JSON.stringify({helper, target})], {maxBuffer: 8 * 1024 * 1024})
    const control = measure(result.stdout)
    console.log('Windows return playback', control)
    if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY,
      'Windows return playback ' + JSON.stringify(control) + '\n\n')
    assert.ok(control.call > 0.003, 'Expected the Linux return on the Windows virtual output')
    assert.ok(control.call > 5 * control.browser, 'The return signal must dominate the call process output')
  } else {
    client = await electron.launch({
      args: ['.', '--user-data-dir=' + profile, '--autoplay-policy=no-user-gesture-required'],
      env: {...process.env, ROOMTONE_TEST: '1', ROOMTONE_TEST_WINDOWS: 'desktop', ROOMTONE_SERVER: 'http://127.0.0.1:9787'},
    })
    const call = await client.firstWindow()
    browser = await chromium.launch({channel: 'chrome', headless: false,
      args: ['--autoplay-policy=no-user-gesture-required']})
    const external = await browser.newPage()
    console.log('Virtual output ready for both test signals')
    const pid = await client.evaluate(({BrowserWindow}) => {
      BrowserWindow.getAllWindows()[0].webContents.setAudioMuted(false)
      return process.pid
    })
    await Promise.all([render(call, callTone), render(external, browserTone)])
    const [included, excluded] = await Promise.all([
      // The test runner is an ancestor of Electron. Use a sibling process so the
      // helper can inspect the call without disabling its own process-tree guard.
      promisify(execFile)(process.execPath, ['-e',
        'const capture = ' + capture.toString() + '; capture(null, JSON.parse(process.argv[1])).then(data => process.stdout.write(data))',
        JSON.stringify({helper, target: pid})], {maxBuffer: 8 * 1024 * 1024}).then(result => result.stdout),
      client.evaluate(capture, {helper, target: 'system'}),
    ])
    console.log('Captured PCM bytes', {included: included.length * 3 / 4, excluded: excluded.length * 3 / 4})
    const positive = measure(included)
    const system = measure(excluded)
    console.log('Roomtone process tree', positive, 'System excluding Roomtone', system)
    assert.ok(positive.call > 0.003, 'Control must detect the actual Roomtone output')
    assert.ok(positive.browser < 0.001, 'Control must exclude the external browser')
    assert.ok(system.browser > 0.003, 'System capture must hear the external browser')
    assert.ok(system.call < 0.001 && system.call < positive.call / 100, 'Roomtone output leaked into system capture')
  }
} finally {
  await Promise.allSettled([browser?.close(), client?.close()])
  await rm(profile, {recursive: true, force: true, maxRetries: 3})
}
