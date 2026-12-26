import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { chromium } from 'playwright'
import { onRequestGet } from '../functions/api/release.js'
import { releases, validateManifest } from '../public/release.mjs'
import pkg from '../../../package.json' with { type: 'json' }

const directory = mkdtempSync(join(tmpdir(), 'roomtone-site-'))
for (const suffix of ['mac-arm64.dmg', 'win-x64.exe', 'linux-x64.deb', 'linux-x64.rpm']) {
  writeFileSync(join(directory, `Roomtone-${pkg.version}-${suffix}`), Buffer.alloc(1048576))
}
execFileSync(process.execPath, ['../../scripts/release/manifest.mjs', directory])
const fixture = JSON.parse(readFileSync(join(directory, 'roomtone.json')))
rmSync(directory, { recursive: true })

test('only a complete canonical release can produce download links', () => {
  assert.deepEqual(validateManifest({ ...fixture, files: [...fixture.files].reverse() }), fixture)
  const [first, ...rest] = fixture.files
  for (const change of [
    { schema: 2 }, { version: '01.0.0' }, { tag: '../v1' },
    { files: rest }, { files: [rest[0], ...rest] },
    ...[{ sha256: 'wrong' }, { sha256: 'A'.repeat(64) }, { name: '../file.dmg' },
      { arch: 'x64' }, { platform: 'linux' }, { size: 0 }, { size: 1.5 }]
      .map(value => ({ files: [{ ...first, ...value }, ...rest] })),
  ]) {
    assert.throws(() => validateManifest({ ...fixture, ...change }))
  }
})

test('the function caches only verified releases and handles upstream failures', async t => {
  const saved = []
  globalThis.caches = { default: {
    match: async () => undefined,
    put: async (_, response) => saved.push(response),
  } }
  const request = new Request('https://example.test/api/release?url=https://other.test')
  const run = () => onRequestGet({ request, waitUntil: () => {} })
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 404 }))
  assert.equal((await run()).status, 404)
  const base = 'https://github.com/mrizyver/stream-app/releases/download/' + fixture.tag + '/'
  const assets = [{ name: 'roomtone.json' }, { name: 'SHA256SUMS' }, ...fixture.files]
    .map(file => ({ ...file, state: 'uploaded', browser_download_url: base + file.name }))
  const latest = { tag_name: fixture.tag, assets }
  const respond = (manifest, release = latest) => async url =>
    Response.json(url === base + 'roomtone.json' ? manifest : release)
  fetch.mock.mockImplementation(respond({ ...fixture, files: [] }))
  assert.equal((await run()).status, 503)
  for (const [index, change] of [
    [0, { browser_download_url: 'https://example.test/roomtone.json' }],
    [1, { state: 'starter' }],
    [2, { size: 1 }],
    [2, { digest: 'sha256:' + '0'.repeat(64) }],
  ]) {
    const invalid = assets.with(index, { ...assets[index], ...change })
    fetch.mock.mockImplementation(respond(fixture, { ...latest, assets: invalid }))
    assert.equal((await run()).status, 503)
  }
  fetch.mock.mockImplementation(respond(fixture, { ...latest, tag_name: '../v1' }))
  assert.equal((await run()).status, 503)
  assets[2].digest = 'sha256:' + fixture.files[0].sha256
  fetch.mock.mockImplementation(async () => { throw new DOMException('Timeout', 'TimeoutError') })
  assert.equal((await run()).status, 503)
  assert.equal(saved.length, 0)
  fetch.mock.mockImplementation(respond(fixture))
  assert.deepEqual(await (await run()).json(), fixture)
  assert.equal(saved[0].headers.get('Cache-Control'), 'public, max-age=60')
  assert.equal(fetch.mock.calls[0].arguments[0], 'https://api.github.com/repos/mrizyver/stream-app/releases/latest')
})

test('responsive layout, keyboard retry, reduced motion and versioned downloads', async t => {
  const browser = await chromium.launch({ channel: 'chrome', args: ['--mute-audio'] })
  t.after(() => browser.close())
  const page = await browser.newPage({ reducedMotion: 'reduce', userAgent: 'Ubuntu Linux' })
  page.setDefaultTimeout(5000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  let response = { status: 404 }
  await page.route('**/api/release', route => route.fulfill(response))
  await page.goto('http://127.0.0.1:8788/')
  await page.waitForSelector('button')
  assert.match(await page.textContent('[role=status]'), /available yet/)
  assert.equal(await page.locator('article a').count(), 0)
  assert.equal(await page.locator('[data-format=deb] span').textContent(), 'Suggested')
  for (const error of [{ status: 503 }, { json: { ...fixture, files: [] } }]) {
    response = error
    await page.click('button')
    await page.waitForSelector('text=The latest release could not be verified')
    assert.equal(await page.locator('article a').count(), 0)
  }
  response = { json: fixture }
  await page.locator('#notes').focus()
  await page.keyboard.press('Tab')
  assert.equal(await page.evaluate(() => document.activeElement.tagName), 'BUTTON')
  await page.keyboard.press('Enter')
  await page.waitForSelector('article a')
  assert.equal(await page.locator('#notes').getAttribute('href'), releases + '/tag/' + fixture.tag)
  assert.equal(await page.locator('a:has-text("Source code")').getAttribute('href'), 'https://github.com/mrizyver/stream-app')
  const base = releases + '/download/' + fixture.tag + '/'
  for (const file of fixture.files) {
    const card = page.locator(`[data-format=${file.name.split('.').pop()}]`)
    assert.equal(await card.locator('a').getAttribute('href'), base + file.name)
    assert.equal(await card.locator('small').textContent(), '1.0 MiB')
  }
  assert.equal(await page.locator('#sums').getAttribute('href'), base + 'SHA256SUMS')
  await page.locator('#checksums summary').focus()
  await page.keyboard.press('Enter')
  assert.equal(await page.locator('#hashes code:visible').count(), 4)
  for (const width of [320, 390, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 900 })
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width)
    assert.equal(await page.locator('article a:visible').count(), 4)
  }
  assert.equal(await page.locator('article a').first().evaluate(a => getComputedStyle(a).transitionDuration), '0s')
  assert.deepEqual(errors, [])
})
