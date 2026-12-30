import {createRequire} from 'node:module'
import {resolve} from 'node:path'
import {strict as assert} from 'node:assert'
import {build} from 'esbuild'
import {installSyntheticMedia} from './fixtures.ts'

// Run from apps/web with the path to the Wrangler executable. Use the same
// Miniflare installation as Wrangler without changing the app's lockfile.
const wrangler = process.argv[2]
if (!wrangler) throw Error('Provide the path to the local Wrangler executable.')
const {Miniflare, convertV4MiniflareOptions} = createRequire(resolve(wrangler))('miniflare')
const worker = await build({
  entryPoints: ['../../deploy/cloudflare/worker.ts'],
  bundle: true, platform: 'node', format: 'esm', write: false, external: ['cloudflare:workers'],
  banner: {js: "import {createRequire} from 'node:module'; const require=createRequire('/worker.mjs');"},
})
const pages = new Miniflare(convertV4MiniflareOptions({
  host: '127.0.0.1', port: 0, https: true,
  workers: [
    {
      name: 'roomtone-web', modules: true, compatibilityDate: '2026-12-17',
      scriptPath: resolve('out/functions/index.js'),
      assets: {directory: resolve('dist'), binding: 'ASSETS', run_worker_first: true,
        routerConfig: {has_user_worker: true}},
      serviceBindings: {ROOMS: 'roomtone-rooms'},
    },
    {
      name: 'roomtone-rooms', modules: true, compatibilityDate: '2026-03-01',
      compatibilityFlags: ['nodejs_compat'], script: worker.outputFiles[0].text,
      durableObjects: {ROOMS: {className: 'RoomStore', useSQLite: true}},
    },
  ],
}))

const origin = 'https://roomtone-example.test'
const post = (path, data, ip = '192.0.2.1') => pages.dispatchFetch(origin + '/api/' + path, {
  method: 'POST', headers: {Origin: origin, 'Content-Type': 'application/json', 'CF-Connecting-IP': ip},
  body: JSON.stringify(data),
})
const join = (invite, ip) => post('join', {transport: 'p2p', name: 'Guest', invite, retryKey: crypto.randomUUID()}, ip)

async function verifyBrowser() {
  const {chromium} = await import('playwright')
  const baseURL = (await pages.ready).origin
  assert.match(baseURL, /^https:\/\/127\.0\.0\.1:/)
  const service = await pages.getWorker('roomtone-rooms')
  const browser = await chromium.launch({channel: 'chrome', args: [
    '--mute-audio', '--use-fake-device-for-media-stream',
    // The isolated resolver blocks mDNS. Only local host candidates are used.
    '--disable-features=WebRtcHideLocalIpsWithMdns',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
  ]})
  const sockets = new Set()
  try {
    async function client() {
      const context = await browser.newContext({baseURL, ignoreHTTPSErrors: true})
      await context.route('**/*', route => new URL(route.request().url()).origin === baseURL
        ? route.continue() : route.abort())
      // Validate the WSS address and bridge only this socket to the local Worker.
      await context.routeWebSocket('**/*', async route => {
        assert.equal(route.url(), 'wss://roomtone-rooms.desktop-call.workers.dev/signal')
        const connection = service.fetch('https://rooms.internal/signal', {headers: {Upgrade: 'websocket'}})
        route.onMessage(async data => (await connection).webSocket.send(data))
        const socket = (await connection).webSocket
        assert.ok(socket)
        sockets.add(socket)
        socket.accept()
        socket.addEventListener('message', event => route.send(event.data))
        socket.addEventListener('close', () => { if (sockets.delete(socket)) void route.close() })
        route.onClose(() => { if (sockets.delete(socket)) socket.close() })
      })
      await context.addInitScript(() => {
        // The build has no test hooks. Only the browser capture boundary is synthetic.
        // Keep ICE on loopback and local interfaces during this test.
        window.RTCPeerConnection = class extends RTCPeerConnection {
          constructor(config) { super({...config, iceServers: []}) }
        }
      })
      await context.addInitScript('const __name = value => value; (' + installSyntheticMedia.toString() + ')()')
      const page = await context.newPage()
      page.setDefaultTimeout(10000)
      return page
    }
    const host = await client()
    const guest = await client()
    const click = (page, name) => page.getByRole('button', {name, exact: true}).click()
    await host.goto('/')
    await host.getByLabel('Your name').fill('Alex')
    await click(host, 'Create a room')
    await click(host, 'Copy invite')
    const link = await host.evaluate(() => window.synthetic.copied)
    assert.equal(new URL(link).origin, baseURL)
    assert.match(new URL(link).hash, /^#[a-zA-Z0-9_-]{32}$/)
    await guest.goto(link)
    assert.equal(new URL(guest.url()).pathname, '/join')
    await guest.getByRole('link', {name: 'Open in browser'}).click()
    assert.equal(await guest.getByLabel('Invitation').inputValue(), new URL(link).hash.slice(1))
    await guest.getByLabel('Your name').fill('Bea')
    await click(guest, 'Join room')
    await host.getByRole('figure', {name: 'Bea'}).waitFor()
    await guest.getByRole('figure', {name: 'Alex'}).waitFor()
    for (const page of [host, guest]) {
      assert.ok(await page.evaluate(() => window.isSecureContext && !window.roomtoneTest && !window.desktop))
    }
    await click(host, 'Share film')
    await click(host, 'Microphone on')
    await guest.waitForFunction(() => {
      const video = document.querySelector('figure[data-kind=share] video')
      return video?.videoWidth > 0 && video.currentTime > 0
    })
    // The production meters use RMS after gain, scaled by four.
    async function meter(source, min, max = 1) {
      const value = await guest.waitForFunction(({source, min, max}) => {
        const level = document.querySelector('[data-source="' + source + '"] meter')?.value
        return level >= min && level <= max && level
      }, {source, min, max})
      return value.jsonValue()
    }
    const film = 'Stream sound'
    await click(guest, 'Stream audio for Alex')
    const before = await meter(film, 0.3)
    await guest.getByLabel('Stream sound volume').fill('30')
    const reduced = await meter(film, 0.08, 0.25)
    await guest.keyboard.press('Escape')
    await guest.getByRole('figure', {name: 'Alex', exact: true}).hover()
    await click(guest, 'Audio for Alex')
    const voice = await meter('Microphone', 0.3)
    await click(host, 'Mute stream sound')
    await guest.waitForFunction(() => document.querySelector('[data-source="Stream sound"] meter')?.value < 0.02)
    await meter('Microphone', 0.3)
    assert.deepEqual(await host.evaluate(() => window.synthetic.tracks.map(track => track.readyState)), ['live', 'live', 'live'])
    await click(host, 'Unmute stream sound')
    await meter(film, 0.08, 0.25)
    assert.deepEqual(await guest.evaluate(() => window.synthetic.requests), [])
    console.log('Production HTTPS decoded video and post-gain meters', {before, reduced, voice})
    await click(host, 'Stop sharing')
    await guest.locator('figure[data-kind=share]').waitFor({state: 'detached'})
    assert.deepEqual(await host.evaluate(() => window.synthetic.tracks.map(track => track.readyState)), ['ended', 'ended', 'live'])
    await click(host, 'Call settings')
    await click(host, 'End room')
    await click(host, 'Confirm end room')
    await guest.getByText('Create a room').waitFor()
    assert.ok(await host.evaluate(() => window.synthetic.tracks.every(track => track.readyState === 'ended')))
    console.log('Chrome', browser.version(), 'production HTTPS invitation, media and two-client closure passed.')
  } finally {
    await browser.close()
    for (const socket of sockets) socket.close()
  }
}

try {
  await verifyBrowser()
  for (const path of ['/', '/join']) {
    const response = await pages.dispatchFetch(origin + path)
    assert.equal(response.status, 200)
    assert.match(await response.text(), /<title>Roomtone<\/title>/)
    assert.equal(response.headers.get('referrer-policy'), 'no-referrer')
    assert.match(response.headers.get('content-security-policy'), /wss:\/\/roomtone-rooms/)
  }
  const rooms = await pages.getWorker('roomtone-rooms')
  const landing = await rooms.fetch(origin + '/join')
  assert.equal(landing.status, 200)
  assert.equal(landing.headers.get('referrer-policy'), 'no-referrer')
  assert.match(await landing.text(), /Open desktop app[\s\S]*Open in browser[\s\S]*Download desktop app/)
  for (const path of ['/join.css', '/join.js']) {
    const asset = await rooms.fetch(origin + path)
    assert.equal(asset.status, 200)
    assert.equal(asset.headers.get('cache-control'), 'no-store')
  }
  const policy = await post('version', {})
  assert.equal(policy.status, 200)
  assert.equal(policy.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await policy.json(), {})
  const created = await post('rooms', {transport: 'p2p'})
  assert.equal(created.status, 200)
  assert.equal(created.headers.get('cache-control'), 'no-store')
  const {invite, hostKey} = await created.json()
  const guest = await join(invite, '192.0.2.2')
  assert.equal(guest.status, 200)
  assert.equal((await guest.json()).transport, 'p2p')
  const rotated = await post('rotate', {hostKey})
  assert.equal(rotated.status, 200)
  const next = (await rotated.json()).invite
  assert.equal((await join(invite)).status, 404)
  assert.equal((await join(next)).status, 200)
  assert.equal((await post('end', {hostKey})).status, 200)
  assert.equal((await join(next)).status, 404)

  // Different test addresses must retain independent rate-limit buckets across the binding.
  let response
  for (let attempt = 0; attempt < 65; attempt++) {
    response = await post('join', {}, '192.0.2.10')
    if (response.status === 429) break
  }
  assert.equal(response.status, 429)
  assert.equal(response.headers.get('retry-after'), '60')
  assert.equal((await post('join', {}, '192.0.2.11')).status, 400)
  console.log('Pages assets, security headers, room lifecycle and independent rate limits passed.')
} finally {
  await pages.dispose()
}
