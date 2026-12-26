import { _electron as electron, expect } from '@playwright/test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import remote from '../deploy/cloudflare/remote.json' with {type: 'json'}

const server = remote.roomServer
if (!/^https:\/\/roomtone-rooms\.[a-z0-9-]+\.workers\.dev$/.test(server)) throw Error('Expected Roomtone Worker')
// Exercise the same built-in server selection as npm start, even when the
// shell running this smoke test has a development override.
const env = {...process.env, ROOMTONE_TEST: '1'}
delete env.ROOMTONE_SERVER
const clients = []
const profiles = []
let key
async function open(name) {
  const profile = await mkdtemp(join(tmpdir(), 'roomtone-cloud-'))
  profiles.push(profile)
  const app = await electron.launch({
    args: ['.', '--user-data-dir=' + profile, '--mute-audio', '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream'],
    env,
  })
  clients.push(app)
  const page = await app.firstWindow({timeout: 15000})
  if (await page.evaluate(() => window.desktop.inviteOrigin) !== server) throw Error('Unexpected default room service')
  if (!await app.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows()[0].webContents.isAudioMuted())) {
    throw Error('Expected muted desktop')
  }
  page.setDefaultTimeout(20000)
  await page.getByLabel('Your name').fill(name)
  await page.evaluate(() => {
    const Original = window.RTCPeerConnection
    window.RTCPeerConnection = class extends Original {
      constructor(config) {
        super(config)
        window.testConnection = this
      }
    }
  })
  return page
}
const button = (page, name) => page.getByRole('button', {name, exact: true})
try {
  const host = await open('Roomtone host test')
  const guest = await open('Roomtone guest test')
  const created = await host.evaluate(() => window.desktop.request('rooms', {transport:'p2p'}))
  key = created.hostKey
  const link = server + '/join#' + created.invite
  const landing = await fetch(server + '/join')
  if (!landing.ok || !(await landing.text()).includes('Roomtone invitation')) throw Error('Invitation page unavailable')
  await host.getByLabel('Invitation').fill(link)
  await button(host, 'Join room').click()
  await button(host, 'Copy invite').waitFor()
  await host.waitForFunction(() => typeof window.probe === 'function')
  await guest.getByLabel('Invitation').fill(link)
  await button(guest, 'Join room').click()
  await button(guest, 'Copy invite').waitFor()
  await guest.waitForFunction(() => typeof window.probe === 'function')
  console.log('Both muted clients joined the hosted room')
  await button(host, 'Test movie').click()
  await expect.poll(async () => guest.evaluate(() => window.probe?.().map(item => item.label).sort()),
    {timeout: 20000}).toEqual(['Mic A','Mic B','Movie audio'])
  await expect.poll(async () => guest.evaluate(() => window.probe().every(item => {
    const tone = ['Mic A', 'Mic B', 'Movie audio'].indexOf(item.label)
    return item.tones[tone] > 0.06 && item.tones.every((v, i) => i === tone || v < 0.03)
  })),
    {timeout: 20000}).toBe(true)
  await expect.poll(async () => guest.locator('video').evaluate(video => video.videoWidth)).toBeGreaterThan(0)
  console.log('Three audio tracks and video received')
  for (const page of [host, guest]) {
    const path = await page.evaluate(async () => {
      const peer = window.testConnection
      const stats = await peer.getStats()
      const transport = [...stats.values()].find(item => item.type === 'transport' && item.selectedCandidatePairId)
      const pair = stats.get(transport.selectedCandidatePairId)
      return {
        servers: peer.getConfiguration().iceServers.flatMap(item => item.urls),
        candidates: [pair.localCandidateId, pair.remoteCandidateId].map(id => stats.get(id).candidateType),
      }
    })
    if (path.servers.length !== 1 || path.servers[0] !== 'stun:stun.cloudflare.com:3478' ||
        path.candidates.includes('relay')) throw Error('Expected a direct connection using Cloudflare STUN')
    console.log('P2P candidate types', path.candidates.join(' / '))
  }
  await button(guest, 'Test return').click()
  await expect.poll(async () => host.evaluate(() => window.probe().some(item => item.label === 'Call return' && item.tones[3] > 0.06)),
    {timeout: 20000}).toBe(true)
  console.log('Return audio received')
  await host.evaluate(hostKey => window.desktop.request('end', {hostKey}), key)
  key = undefined
  await Promise.all([host, guest].map(page => button(page, 'Join room').waitFor()))
  const result = await fetch(server + '/join', {method:'POST', headers:{'content-type':'application/json'},
    body:JSON.stringify({name:'Test', invite:created.invite, transport:'p2p'})})
  if (result.status !== 404) throw Error('Unexpected closed room response')
  console.log('Room ended and invite rejected')
} catch (error) {
  console.error('Remote smoke check failed', error.message.replace(/\b[A-Za-z0-9_-]{32,}\b/g, '[redacted]').slice(0, 400))
  process.exitCode = 1
} finally {
  if (key) {
    const cleanup = await fetch(server + '/end', {method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({hostKey:key})}).catch(()=>null)
    console.log('Room cleanup HTTP status', cleanup?.status)
    if (!cleanup?.ok) process.exitCode = 1
  }
  await Promise.allSettled(clients.map(client => client.close()))
  await Promise.all(profiles.map(profile => rm(profile, {recursive:true,force:true})))
}
