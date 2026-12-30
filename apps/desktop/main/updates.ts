import {createHash, createPublicKey, verify} from 'node:crypto'
import {createReadStream, createWriteStream} from 'node:fs'
import {mkdtemp, rm} from 'node:fs/promises'
import {join} from 'node:path'
import {pipeline} from 'node:stream/promises'
import {releases, validateManifest, type Installer} from '../../site/public/release.mjs'
import {isVersion, meetsMinimum} from '../../../packages/roomtone-call/versions'

const invalid = 'Roomtone could not verify this update. Try again.'
const maxSize = 1024 ** 3

async function fetchFile(url: string, signal: AbortSignal) {
  const response = await fetch(url, {signal, credentials: 'omit', cache: 'no-store'})
  if (!response.ok || !response.body || !response.url.startsWith('https://')) {
    throw Error('Update download failed. Try again.')
  }
  return response.body
}

async function metadata(url: string, signal: AbortSignal, limit: number) {
  const stream = await fetchFile(url, signal)
  let bytes = 0
  const chunks: Buffer[] = []
  for await (const chunk of stream) {
    bytes += chunk.length
    if (bytes > limit) throw Error(invalid)
    chunks.push(Buffer.from(chunk))
  }
  return Buffer.concat(chunks)
}

export async function getInstaller(version: string, current: string, platform: 'mac' | 'win', arch: string,
                                   publicKey: string, signal: AbortSignal) {
  if (!isVersion(version) || meetsMinimum(current, version)) throw Error(invalid)
  const base = `${releases}/download/v${version}/`
  const manifest = await metadata(base + 'roomtone.json', signal, 16_384)
  const signature = await metadata(base + 'roomtone.json.sig', signal, 64)
  const key = createPublicKey({key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki'})
  if (key.asymmetricKeyType !== 'ed25519' || !verify(null, manifest, key, signature)) throw Error(invalid)
  const release = validateManifest(JSON.parse(manifest.toString('utf8')))
  const file = release.files.find(item => item.platform === platform && item.arch === arch)
  if (release.version !== version || !file || file.size > maxSize) throw Error(invalid)
  return {file, url: base + file.name}
}

export async function verifyInstaller(path: string, file: Installer) {
  const digest = createHash('sha256')
  let size = 0
  for await (const chunk of createReadStream(path)) {
    size += chunk.length
    digest.update(chunk)
  }
  if (size !== file.size || digest.digest('hex') !== file.sha256) throw Error(invalid)
}

export async function downloadInstaller(directory: string, installer: {file: Installer; url: string},
                                        signal: AbortSignal, progress: (percent: number) => void) {
  const {file, url} = installer
  const folder = await mkdtemp(join(directory, 'roomtone-update-'))
  const path = join(folder, file.name)
  try {
    const stream = await fetchFile(url, signal)
    let bytes = 0
    let percent = 0
    await pipeline(stream, async function* (source) {
      for await (const chunk of source) {
        bytes += chunk.length
        if (bytes > file.size) throw Error(invalid)
        const next = Math.floor(bytes * 100 / file.size)
        if (next !== percent) progress(percent = next)
        yield chunk
      }
    }, createWriteStream(path, {flags: 'wx', mode: 0o600}), {signal})
    await verifyInstaller(path, file)
    signal.throwIfAborted()
    return {folder, path, file}
  } catch (error) {
    await rm(folder, {recursive: true, force: true})
    throw error
  }
}
