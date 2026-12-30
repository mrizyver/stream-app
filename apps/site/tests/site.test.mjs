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
for (const suffix of ['mac-arm64.dmg', 'mac-x64.dmg', 'win-x64.exe', 'linux-x64.deb', 'linux-x64.rpm']) {
  writeFileSync(join(directory, `Roomtone-${pkg.version}-${suffix}`), Buffer.alloc(1048576))
}
execFileSync(process.execPath, ['../../scripts/release/manifest.mjs', directory])
const fixture = JSON.parse(readFileSync(join(directory, 'roomtone.json')))
rmSync(directory, { recursive: true })

test('only a complete canonical release can produce download links', () => {
  assert.deepEqual(validateManifest({ ...fixture, files: [...fixture.files].reverse() }), fixture)
  const [first, ...rest] = fixture.files
  for (const change of [
    { schema: 1 }, { version: '01.0.0' }, { tag: '../v1' },
    { files: rest }, { files: [rest[0], ...rest] },
    ...[{ sha256: 'wrong' }, { sha256: 'A'.repeat(64) }, { name: '../file.dmg' },
      { arch: 'x64' }, { platform: 'linux' }, { size: 0 }, { size: 1.5 }]
      .map(value => ({ files: [{ ...first, ...value }, ...rest] })),
  ]) {
    assert.throws(() => validateManifest({ ...fixture, ...change }))
  }
})

test('older Apple silicon releases stay available and new releases require Intel', () => {
  const files = fixture.files.filter(file => !file.name.endsWith('mac-x64.dmg'))
  assert.deepEqual(validateManifest({...fixture, schema: 1, files}).files, files)
  assert.throws(() => validateManifest({...fixture, files}))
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
  await page.goto(process.env.ROOMTONE_SITE_URL || 'http://127.0.0.1:8788/')
  await page.waitForSelector('button')
  assert.match(await page.textContent('[role=status]'), /available yet/)
  assert.equal(await page.locator('article .file a').count(), 0)
  assert.equal(await page.locator('[data-format=deb] span').textContent(), 'Suggested')
  for (const error of [{ status: 503 }, { json: { ...fixture, files: [] } }]) {
    response = error
    await page.click('button')
    await page.waitForSelector('text=The latest release could not be verified')
    assert.equal(await page.locator('article .file a').count(), 0)
  }
  response = { json: fixture }
  await page.locator('#notes').focus()
  await page.keyboard.press('Tab')
  assert.equal(await page.evaluate(() => document.activeElement.tagName), 'BUTTON')
  await page.keyboard.press('Enter')
  await page.waitForSelector('article .file a')
  assert.equal(await page.locator('.status button').isVisible(), false)
  assert.equal(await page.locator('#notes').getAttribute('href'), releases + '/tag/' + fixture.tag)
  assert.equal(await page.locator('a:has-text("Source code")').getAttribute('href'), 'https://github.com/mrizyver/stream-app')
  const base = releases + '/download/' + fixture.tag + '/'
  for (const file of fixture.files) {
    const card = page.locator(`[data-format=${file.name.split('.').pop()}]`)
    const link = card.locator('.file a[href="' + base + file.name + '"]')
    assert.equal(await link.getAttribute('href'), base + file.name)
    assert.equal(await link.locator(' + small').textContent(), '1.0 MiB')
  }
  assert.equal(await page.locator('#checksums').count(), 0)
  assert.equal(await page.textContent('[role=status]'), 'Build ' + fixture.tag)
  assert.equal(await page.locator('#install details').count(), 4)
  assert.equal(await page.locator('#install-dmg a[download]').count(), 0)
  assert.doesNotMatch(await page.locator('#install').innerText(), /About This Mac|System type|Quit Roomtone|Smart App Control/)
  assert.equal(await page.getByRole('row', {name: /Viewers can pause the video/}).locator('.yes').count(), 2)
  assert.match(await page.locator('#store a').getAttribute('href'), /^https:\/\/apps\.microsoft\.com\/(detail\/[A-Z0-9]+)?$/)
  const windows = page.locator('[data-format=exe]')
  assert.deepEqual(await windows.locator('a').evaluateAll(links => links.map(link => link.parentElement.className)), ['store', 'file'])
  assert.equal(await windows.locator('#store').innerText(), await windows.locator('#store a').innerText())
  assert.doesNotMatch(await page.locator('body').innerText(), /↗/)
  for (const width of [320, 390, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 900 })
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width)
    assert.equal(await page.locator('article .file a:visible').count(), 5)
  }
  assert.equal(await page.locator('article .file a').first().evaluate(a => getComputedStyle(a).transitionDuration), '0s')
  // Keep the real browser download action, but serve only a synthetic attachment.
  await page.context().route(base + '*', route => route.fulfill({
    headers: {'Content-Disposition': 'attachment; filename="test.bin"'},
    body: 'test',
  }))
  for (const width of [390, 1440]) {
    await page.setViewportSize({width, height: 800})
    for (const file of fixture.files) {
      const format = file.name.split('.').pop()
      const link = page.locator('[data-format=' + format + '] .file a[href="' + base + file.name + '"]')
      const download = page.waitForEvent('download')
      if (width === 390) await link.press('Enter')
      else await link.click()
      assert.equal((await download).url(), base + file.name)
      assert.equal(await page.locator('#install details[open]').count(), 1)
      const guide = page.locator('#install-' + format)
      assert.equal(await guide.evaluate(el => el.open), true)
      assert.equal(await guide.locator('summary').evaluate(el => el === document.activeElement), true)
      const {y} = await guide.locator('summary').boundingBox()
      assert.ok(y >= 0 && y < 800)
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width)
      if (format === 'deb' || format === 'rpm') {
        assert.ok((await guide.locator('code').textContent()).includes(file.name))
      } else {
        assert.equal(await guide.locator('a[href="#compare"]').count(), 1)
        assert.equal(await guide.locator('h3 + ol').count(), 1)
        assert.equal(await guide.locator('h3').innerText(), 'Installation steps')
      }
    }
  }
  assert.deepEqual(errors, [])
})
