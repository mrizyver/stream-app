import {generateKeyPairSync, publicEncrypt, privateDecrypt} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {readFile, writeFile, rm} from 'node:fs/promises'
import {join, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {setTimeout as delay} from 'node:timers/promises'

const dir = process.env.RUNNER_TEMP ?? ''
const path = (name: string) => join(dir, name)
const load = (name: string) => readFile(path(name))
const save = (name: string, data: string | Buffer) => writeFile(path(name), data, {mode: 0o600, flag: 'wx'})
const hash = {oaepHash: 'sha256'}
const valid = (value: unknown) => typeof value === 'string' && /^[A-Za-z0-9_-]{32}$/.test(value)

export async function testOrigin() {
  const url = new URL(process.env.ROOMTONE_TEST_SERVER || 'https://invalid.invalid')
  const {roomServer} = JSON.parse(await readFile(new URL('../../../deploy/cloudflare/remote.json', import.meta.url), 'utf8'))
  const local = url.hostname === '127.0.0.1' && url.protocol === 'http:' && !process.env.GITHUB_ACTIONS
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash ||
      (!local && url.protocol !== 'https:') || url.hostname === 'invalid.invalid' ||
      url.hostname.replace(/\.$/, '') === new URL(roomServer).hostname) {
    throw Error('Set ROOMTONE_TEST_SERVER to an isolated HTTPS room coordinator.')
  }
  return url.origin
}

async function request(route: string, body: object) {
  const response = await fetch(await testOrigin() + '/' + route, {
    method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(body),
    redirect: 'error', signal: AbortSignal.timeout(15000),
  })
  if (!response.ok) throw Error('Test coordinator ' + route + ' returned ' + response.status)
  return response
}

async function download(name: string, file: string) {
  const {GITHUB_RUN_ID, GITHUB_REPOSITORY, GITHUB_RUN_ATTEMPT} = process.env
  if (!GITHUB_RUN_ID || !GITHUB_REPOSITORY || !GITHUB_RUN_ATTEMPT) throw Error('Missing workflow identity')
  const deadline = Date.now() + 300000
  while (Date.now() < deadline) {
    try {
      execFileSync('gh', ['run', 'download', GITHUB_RUN_ID, '--repo', GITHUB_REPOSITORY,
        '--name', name + '-' + GITHUB_RUN_ATTEMPT, '--dir', dir], {stdio: 'ignore', timeout: 20000})
      return await load(file)
    } catch {
      await delay(5000)
    }
  }
  throw Error('Timed out waiting for the other runner: ' + name)
}

export async function room(step: string) {
  if (!dir) throw Error('RUNNER_TEMP is required')
  if (step === 'end' || step === 'clean') {
    try {
      if (step === 'end') {
        const key = await load('host-key').catch(error => {
          if (error.code !== 'ENOENT') throw error
        })
        if (key) await request('end', {hostKey: key.toString()})
      }
    } finally {
      await Promise.all(['private.pem', 'public.pem', 'invite', 'invite.bin', 'host-key'].map(name =>
        rm(path(name), {force: true})))
    }
    return
  }
  await testOrigin()
  if (step === 'key') {
    const {publicKey, privateKey} = generateKeyPairSync('rsa', {modulusLength: 3072})
    await save('private.pem', privateKey.export({type: 'pkcs8', format: 'pem'}))
    await save('public.pem', publicKey.export({type: 'spki', format: 'pem'}))
  } else if (step === 'create') {
    const key = await download('viewer-key', 'public.pem')
    const {invite, hostKey} = await (await request('rooms', {transport: 'p2p'})).json()
    if (!valid(invite) || !valid(hostKey)) throw Error('Invalid test room')
    await save('host-key', hostKey)
    await save('invite', invite)
    await save('invite.bin', publicEncrypt({...hash, key}, Buffer.from(invite)))
  } else if (step === 'join') {
    const data = await download('room-invite', 'invite.bin')
    const invite = privateDecrypt({...hash, key: await load('private.pem')}, data)
    if (!valid(invite.toString())) throw Error('Invalid invitation')
    await save('invite', invite)
    await rm(path('private.pem'))
  } else throw Error('Unknown room operation')
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.env.GITHUB_ACTIONS !== 'true' || process.env.RUNNER_ENVIRONMENT !== 'github-hosted') {
    throw Error('Expected GitHub-hosted runners')
  }
  await room(process.argv[2])
}
