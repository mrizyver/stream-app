import {generateKeyPairSync, publicEncrypt, privateDecrypt} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {readFile, writeFile, rm} from 'node:fs/promises'
import {join} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import remote from '../deploy/cloudflare/remote.json' with {type: 'json'}

// Artifacts in a public repository must never contain a usable invitation.
// The Linux runner keeps its private key and the Windows runner keeps the host key.
const dir = process.env.RUNNER_TEMP
const step = process.argv[2]
if (process.env.GITHUB_ACTIONS !== 'true' || process.env.RUNNER_ENVIRONMENT !== 'github-hosted' ||
    !dir || !['key', 'create', 'join', 'end'].includes(step)) throw Error('Expected a hosted test runner')
const path = name => join(dir, name)
const save = (name, data) => writeFile(path(name), data, {mode: 0o600, flag: 'wx'})
const load = name => readFile(path(name))
const hash = {oaepHash: 'sha256'}
const request = async (route, body) => {
  const response = await fetch(remote.roomServer + '/' + route, {
    method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(body),
    redirect: 'error', signal: AbortSignal.timeout(15000),
  })
  if (!response.ok) throw Error('Room service ' + route + ' returned ' + response.status)
  return response
}

async function download(name) {
  const deadline = Date.now() + 240000
  while (Date.now() < deadline) {
    try {
      execFileSync('gh', ['run', 'download', process.env.GITHUB_RUN_ID, '--repo', process.env.GITHUB_REPOSITORY,
        '--name', name + '-' + process.env.GITHUB_RUN_ATTEMPT, '--dir', dir], {stdio: 'ignore', timeout: 20000})
      return await load(name)
    } catch {
      await delay(5000)
    }
  }
  throw Error('Timed out waiting for the other runner: ' + name)
}

if (step === 'key') {
  const {publicKey, privateKey} = generateKeyPairSync('rsa', {modulusLength: 3072})
  await save('private.pem', privateKey.export({type: 'pkcs8', format: 'pem'}))
  await save('public.pem', publicKey.export({type: 'spki', format: 'pem'}))
} else if (step === 'create') {
  const key = await download('public.pem')
  const room = await (await request('rooms', {transport: 'p2p'})).json()
  await save('host.json', JSON.stringify(room))
  await save('invite.bin', publicEncrypt({...hash, key}, Buffer.from(room.invite)))
} else if (step === 'join') {
  const data = await download('invite.bin')
  await save('invite', privateDecrypt({...hash, key: await load('private.pem')}, data))
  await rm(path('private.pem'))
} else {
  const room = await load('host.json').catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (room) {
    await request('end', {hostKey: JSON.parse(room).hostKey})
    await rm(path('host.json'))
  }
}
