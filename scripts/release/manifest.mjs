import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readdir, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import pkg from '../../package.json' with { type: 'json' }

const { version } = pkg
const directory = process.argv[2]
if (!directory || process.argv.length !== 3) {
  throw new Error('Usage: node scripts/release/manifest.mjs <artifact-directory>')
}
if (typeof version !== 'string' || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) {
  throw new Error('package.json must contain a stable major.minor.patch version')
}

const installers = [
  { platform: 'mac', arch: 'arm64', extension: 'dmg' },
  { platform: 'linux', arch: 'x64', extension: 'deb' },
  { platform: 'linux', arch: 'x64', extension: 'rpm' },
  { platform: 'win', arch: 'x64', extension: 'exe' },
].map(({ platform, arch, extension }) => ({
  platform, arch, name: `Roomtone-${version}-${platform}-${arch}.${extension}`,
}))

const entries = await readdir(directory, { withFileTypes: true })
const expected = new Set(installers.map(file => file.name))
for (const entry of entries) {
  if (!entry.isFile() || !expected.delete(entry.name)) {
    throw new Error(`Unexpected artifact: ${entry.name}`)
  }
}
if (expected.size) throw new Error(`Missing installers: ${[...expected].join(', ')}`)

const files = []
for (const installer of installers) {
  const hash = createHash('sha256')
  let size = 0
  for await (const chunk of createReadStream(join(directory, installer.name))) {
    size += chunk.length
    hash.update(chunk)
  }
  if (!size) throw new Error(`Empty installer: ${installer.name}`)
  files.push({ ...installer, size, sha256: hash.digest('hex') })
}

const manifest = { schema: 1, version, tag: `v${version}`, files }
const sums = files.map(file => `${file.sha256}  ${file.name}\n`).join('')
const checksumsPath = join(directory, 'SHA256SUMS')
await writeFile(checksumsPath, sums, { flag: 'wx' })
try {
  await writeFile(join(directory, 'roomtone.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' })
} catch (error) {
  await unlink(checksumsPath)
  throw error
}
