import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chromium } from 'playwright'

const site = process.env.ROOMTONE_SITE_URL || 'http://127.0.0.1:8788/'
const origin = 'https://roomtone-downloads.pages.dev'

test('the sitemap lists the homepage and all three readable guides', async t => {
  const browser = await chromium.launch({ channel: 'chrome', args: ['--mute-audio'] })
  t.after(() => browser.close())
  const page = await browser.newPage({ reducedMotion: 'reduce' })
  const sitemap = await page.request.get(new URL('/sitemap.xml', site).href)
  const paths = [...(await sitemap.text()).matchAll(/<loc>(.*?)<\/loc>/g)].map(entry => entry[1])
  assert.equal(paths.length, 4)
  assert.equal(new Set(paths).size, paths.length)
  const robots = await page.request.get(new URL('/robots.txt', site).href)
  assert.match(await robots.text(), /User-agent: OAI-SearchBot\nAllow: \//)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  for (const url of paths) {
    const path = new URL(url).pathname
    const response = await page.goto(new URL(path, site).href)
    assert.equal(response.status(), 200)
    assert.equal(await page.locator('h1').count(), 1)
    assert.equal(await page.locator('link[rel=canonical]').getAttribute('href'), origin + path)
    const metadata = JSON.parse(await page.locator('script[type="application/ld+json"]').textContent())
    const image = new URL(await page.locator('meta[property="og:image"]').getAttribute('content'))
    const preview = await page.request.get(new URL(image.pathname, site).href)
    assert.equal(preview.headers()['content-type'], 'image/jpeg')
    if (path === '/') {
      assert.equal(metadata['@graph'][0]['@type'], 'WebSite')
      assert.equal(await page.locator('.guides a').count(), 3)
      assert.equal(await page.locator('.comparison tbody tr').count(), 6)
      const quality = page.getByRole('row', { name: /High sound quality/ })
      assert.equal(await quality.locator('.yes').count(), 2)
    } else {
      assert.equal(metadata['@type'], 'Article')
      assert.equal(await page.locator('article h1').innerText(), metadata.headline)
      assert.equal(await page.locator('aside a').getAttribute('href'), '/#downloads')
      await page.locator('#comments form').waitFor({ timeout: 5000 })
      const name = page.getByLabel('Name', { exact: true })
      assert.equal(await name.getAttribute('placeholder'), 'optional')
    }
    for (const width of [320, 390, 768, 1024, 1440]) {
      await page.setViewportSize({ width, height: 900 })
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width)
    }
  }
  assert.deepEqual(errors, [])
})
