import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { validateManifest } from '../../apps/site/public/release.mjs'
import pkg from '../../package.json' with { type: 'json' }

const project = 'izyver/stream-app'
const api = 'https://gitlab.com/api/v4/projects/' + encodeURIComponent(project)
const metadata = ['roomtone.json', 'SHA256SUMS']

async function digest(stream) {
  const hash = createHash('sha256')
  let size = 0
  for await (const chunk of stream) {
    size += chunk.length
    hash.update(chunk)
  }
  return { size, sha256: hash.digest('hex') }
}

function verify(expected, actual) {
  if (expected.size !== actual.size || expected.sha256 !== actual.sha256) {
    throw new Error('Artifact mismatch: ' + expected.name)
  }
}

async function readArtifacts(directory) {
  const raw = JSON.parse(await readFile(join(directory, 'roomtone.json'), 'utf8'))
  const manifest = validateManifest(raw)
  if (manifest.version !== pkg.version) throw new Error('Manifest version differs from package.json')
  const expected = new Set([...manifest.files.map(file => file.name), ...metadata])
  const entries = await readdir(directory, { withFileTypes: true })
  if (entries.length !== expected.size || entries.some(entry => !entry.isFile() || !expected.has(entry.name))) {
    throw new Error('Expected only the manifest installers and two metadata files')
  }
  // The download page orders installers by platform. SHA256SUMS follows the original manifest order.
  const sums = raw.files.map(file => file.sha256 + '  ' + file.name + '\n').join('')
  if (await readFile(join(directory, 'SHA256SUMS'), 'utf8') !== sums) {
    throw new Error('SHA256SUMS disagrees with roomtone.json')
  }
  const files = []
  for (const name of expected) {
    const path = join(directory, name)
    const actual = await digest(createReadStream(path))
    const installer = manifest.files.find(file => file.name === name)
    if (installer) verify(installer, actual)
    const url = api + '/packages/generic/roomtone/' + manifest.version + '/' + name
    files.push({ name, path, url, ...actual })
  }
  return files
}

async function get(url) {
  // Public reads never carry the job token, including redirects to object storage.
  const response = await fetch(url, { signal: AbortSignal.timeout(300_000) })
  if (response.status === 404) return null
  if (response.status !== 200) throw new Error('GitLab read failed: HTTP ' + response.status)
  return response
}

async function write(url, options, token) {
  const response = await fetch(url, {
    ...options,
    headers: { ...options.headers, 'JOB-TOKEN': token },
    redirect: 'error',
    signal: AbortSignal.timeout(300_000),
  })
  if (response.status !== 201) throw new Error('GitLab write failed: HTTP ' + response.status)
  await response.body?.cancel()
}

export async function publish(args, env) {
  const [directory, flag] = args
  if (args.length !== 2 || !directory || flag !== '--publish') {
    throw new Error('Usage: node scripts/release/publish.mjs <artifact-directory> --publish')
  }
  const tag = 'v' + pkg.version
  const { CI_PROJECT_PATH, CI_COMMIT_SHA, CI_COMMIT_TAG, CI_JOB_TOKEN } = env
  if (CI_PROJECT_PATH !== project || CI_COMMIT_TAG !== tag ||
      !/^[0-9a-f]{40}$/.test(CI_COMMIT_SHA) || !CI_JOB_TOKEN) {
    throw new Error('Publication requires the matching GitLab tag pipeline and job token')
  }
  const remoteTag = await get(api + '/repository/tags/' + tag)
  if (!remoteTag || (await remoteTag.json()).commit.id !== CI_COMMIT_SHA) {
    throw new Error('Remote tag does not match the pipeline commit')
  }
  if (env.CI) await fetchStaged(directory, env.ROOMTONE_MANIFEST_SHA256)
  const files = await readArtifacts(directory)
  const releaseUrl = api + '/releases/' + tag
  const downloads = 'https://gitlab.com/' + project + '/-/releases/' + tag + '/downloads/'
  const existing = await get(releaseUrl)
  const links = files.map(({ name, url }) => ({
    name, url, direct_asset_path: '/' + name, link_type: 'package',
  }))
  if (existing) {
    const release = await existing.json()
    const assets = await get(releaseUrl + '/assets/links')
    const current = await assets?.json()
    if (release.commit.id !== CI_COMMIT_SHA || current?.length !== links.length ||
        !links.every(link => current.some(asset => asset.name === link.name &&
          asset.url === link.url && asset.direct_asset_url === downloads + link.name))) {
      throw new Error('Existing release conflicts with this build')
    }
  }
  const missing = []
  for (const file of files) {
    const response = await get(file.url)
    if (response) verify(file, await digest(response.body))
    else missing.push(file)
  }
  if (existing && missing.length) throw new Error('Existing release has missing packages')
  for (const file of missing) {
    await write(file.url, {
      method: 'PUT',
      headers: { 'Content-Length': String(file.size), 'Content-Type': 'application/octet-stream' },
      body: createReadStream(file.path),
      duplex: 'half',
    }, CI_JOB_TOKEN)
    const response = await get(file.url)
    if (!response) throw new Error('Uploaded package is unavailable: ' + file.name)
    verify(file, await digest(response.body))
  }
  if (existing) return
  await write(api + '/releases', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      tag_name: tag,
      name: 'Roomtone ' + tag,
      description: 'Test build. macOS uses ad hoc signing without notarization. Windows is unsigned. See SHA256SUMS for file checksums.',
      assets: { links },
    }),
  }, CI_JOB_TOKEN)
}

// A manual GitLab job can verify the locally built set staged after approval.
async function fetchStaged(directory, expectedHash) {
  if (!/^[a-f0-9]{64}$/.test(expectedHash)) throw new Error('Provide the reviewed ROOMTONE_MANIFEST_SHA256')
  const registry = api + '/packages/generic/roomtone/' + pkg.version + '/'
  const response = await get(registry + 'roomtone.json')
  if (!response) throw new Error('Missing staged manifest')
  const data = Buffer.from(await response.arrayBuffer())
  if (createHash('sha256').update(data).digest('hex') !== expectedHash) {
    throw new Error('Staged manifest does not match the approved build')
  }
  const manifest = validateManifest(JSON.parse(data))
  if (manifest.version !== pkg.version) throw new Error('Wrong staged version')
  await mkdir(directory)
  await writeFile(join(directory, 'roomtone.json'), data)
  for (const name of ['SHA256SUMS', ...manifest.files.map(file => file.name)]) {
    const file = await get(registry + name)
    if (!file) throw new Error('Missing staged file: ' + name)
    await writeFile(join(directory, name), file.body)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await publish(process.argv.slice(2), process.env)
}
