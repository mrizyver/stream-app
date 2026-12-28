import {captureState, expect, test} from './fixtures'

test('a private invitation offers all three choices without opening a room or requesting media', {tag: '@golden'}, async ({client}) => {
  const page = await client()
  const code = 'a'.repeat(32)
  const requests: string[] = []
  page.on('request', request => requests.push(request.url()))
  await page.goto('/join#' + code)
  const desktop = page.getByRole('link', {name: 'Open desktop app'})
  const browser = page.getByRole('link', {name: 'Open in browser'})
  await expect(desktop).toHaveAttribute('href', 'roomtone://join/' + code)
  await expect(browser).toHaveAttribute('href', '/join?client=web#' + code)
  await expect(page.getByRole('link', {name: 'Download desktop app'}))
    .toHaveAttribute('href', 'https://roomtone-downloads.pages.dev/')
  expect(requests.some(url => url.includes(code) || url.includes('/api/'))).toBe(false)
  expect((await captureState(page)).requests).toEqual([])
  if (process.platform === 'darwin') {
    await expect(page).toHaveScreenshot('invitation-page.png', {animations: 'disabled', scale: 'css'})
  }
  await page.setViewportSize({width: 320, height: 620})
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320)
  await page.goto('/join#bad')
  await expect(page.getByRole('status')).toContainText('invalid')
  await expect(desktop).toHaveCount(0)
  await expect(browser).toHaveCount(0)
  await page.goto('/join#' + code)
  await browser.click()
  await expect(page.getByLabel('Invitation')).toHaveValue(code)
})
