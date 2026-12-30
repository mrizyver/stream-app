import {createHash, generateKeyPairSync, sign} from 'node:crypto'
import {mkdtemp, readdir, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach, beforeEach, expect, it, vi} from 'vitest'
import {downloadInstaller, getInstaller, verifyInstaller} from './updates'

const keys = generateKeyPairSync('ed25519')
const publicKey = keys.publicKey.export({format: 'der', type: 'spki'}).toString('base64')
const bytes = Buffer.from('synthetic installer')
const sha256 = createHash('sha256').update(bytes).digest('hex')
const manifest = Buffer.from(JSON.stringify({
  schema: 2, version: '2.0.0', tag: 'v2.0.0',
  files: ['mac-arm64.dmg', 'mac-x64.dmg', 'win-x64.exe', 'linux-x64.deb', 'linux-x64.rpm'].map(target => {
    const [platform, arch] = target.split('.')[0].split('-')
    return {platform, arch, name: 'Roomtone-2.0.0-' + target, size: bytes.length, sha256}
  }),
}))
const signature = sign(null, manifest, keys.privateKey)
const signal = new AbortController().signal
let directory: string

function respond(data: Buffer) {
  const response = new Response(new Uint8Array(data))
  return Object.defineProperty(response, 'url', {value: 'https://github.com/download'})
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'roomtone-tests-'))
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(respond(manifest))
    .mockResolvedValueOnce(respond(signature)))
})

afterEach(async () => {
  vi.unstubAllGlobals()
  await rm(directory, {recursive: true, force: true})
})

it.each([['mac', 'arm64', 'dmg'], ['mac', 'x64', 'dmg'], ['win', 'x64', 'exe']] as const)(
  'selects the signed %s %s installer and verifies it again before opening', async (platform, arch, ext) => {
    const selected = await getInstaller('2.0.0', '1.0.1', platform, arch, publicKey, signal)
    expect(selected.url).toBe('https://github.com/mrizyver/stream-app/releases/download/v2.0.0/Roomtone-2.0.0-' +
      platform + '-' + arch + '.' + ext)
    vi.mocked(fetch).mockResolvedValueOnce(respond(bytes))
    const progress = vi.fn()
    const installed = await downloadInstaller(directory, selected, signal, progress)
    expect(progress).toHaveBeenLastCalledWith(100)
    await verifyInstaller(installed.path, installed.file)
    await writeFile(installed.path, Buffer.alloc(bytes.length))
    await expect(verifyInstaller(installed.path, installed.file)).rejects.toThrow('verify')
  })

it('rejects a changed manifest, a replayed release and a downgrade', async () => {
  vi.mocked(fetch).mockReset()
    .mockResolvedValueOnce(respond(Buffer.concat([manifest, Buffer.from(' ')])))
    .mockResolvedValueOnce(respond(signature))
    .mockResolvedValueOnce(respond(manifest))
    .mockResolvedValueOnce(respond(signature))
  for (const version of ['2.0.0', '3.0.0', '1.0.0']) {
    await expect(getInstaller(version, '1.0.1', 'mac', 'x64', publicKey, signal)).rejects.toThrow('verify')
  }
  expect(fetch).toHaveBeenCalledTimes(4)
})

it.each([bytes.subarray(1), Buffer.alloc(bytes.length), Buffer.alloc(bytes.length + 1)])(
  'removes incomplete or altered downloads', async data => {
    const selected = await getInstaller('2.0.0', '1.0.1', 'win', 'x64', publicKey, signal)
    vi.mocked(fetch).mockResolvedValueOnce(respond(data))
    await expect(downloadInstaller(directory, selected, signal, vi.fn())).rejects.toThrow('verify')
    expect(await readdir(directory)).toEqual([])
  })

it('removes a canceled download', async () => {
  const selected = await getInstaller('2.0.0', '1.0.1', 'mac', 'x64', publicKey, signal)
  const controller = new AbortController()
  vi.mocked(fetch).mockResolvedValueOnce(respond(bytes))
  await expect(downloadInstaller(directory, selected, controller.signal, () => controller.abort())).rejects.toThrow()
  expect(await readdir(directory)).toEqual([])
})
