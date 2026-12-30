import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import pkg from '../../package.json' with { type: 'json' }
import { publish } from './publish.mjs'

const env = {
  CI_PROJECT_PATH: 'izyver/stream-app',
  CI_COMMIT_SHA: 'a'.repeat(40),
  CI_COMMIT_TAG: 'v' + pkg.version,
  CI_JOB_TOKEN: 'mock-token',
}
const api = 'https://gitlab.com/api/v4/projects/izyver%2Fstream-app'
const downloads = 'https://gitlab.com/izyver/stream-app/-/releases/' + env.CI_COMMIT_TAG + '/downloads/'

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'roomtone-publish-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  for (const suffix of ['mac-arm64.dmg', 'mac-x64.dmg', 'win-x64.exe', 'linux-x64.deb', 'linux-x64.rpm']) {
    await writeFile(join(directory, 'Roomtone-' + pkg.version + '-' + suffix), suffix)
  }
  execFileSync(process.execPath, [fileURLToPath(new URL('manifest.mjs', import.meta.url)), directory])
  const packages = new Map()
  const writes = []
  const verified = new Set()
  const server = { packages, writes, tag: env.CI_COMMIT_SHA, release: null, corrupt: false }
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (!options.method) {
      assert.equal(options.headers, undefined)
      if (url === api + '/repository/tags/' + env.CI_COMMIT_TAG) {
        return Response.json({ commit: { id: server.tag } })
      }
      if (url === api + '/releases/' + env.CI_COMMIT_TAG && server.release) {
        return Response.json(server.release)
      }
      if (url === api + '/releases/' + env.CI_COMMIT_TAG + '/assets/links' && server.release) {
        return Response.json(server.release.assets.links)
      }
      if (packages.has(url)) {
        verified.add(url)
        return new Response(packages.get(url))
      }
      return new Response(null, { status: 404 })
    }
    assert.equal(options.headers['JOB-TOKEN'], env.CI_JOB_TOKEN)
    assert.equal(options.redirect, 'error')
    writes.push(url)
    if (options.method === 'PUT') {
      assert.ok(url.startsWith(api + '/packages/generic/roomtone/' + pkg.version + '/'))
      assert.ok(!packages.has(url))
      const data = await new Response(options.body).arrayBuffer()
      assert.equal(options.headers['Content-Length'], String(data.byteLength))
      packages.set(url, server.corrupt ? 'wrong' : data)
    } else {
      assert.equal(options.method, 'POST')
      assert.equal(url, api + '/releases')
      assert.equal(verified.size, 7)
      const release = JSON.parse(options.body)
      assert.equal(release.tag_name, env.CI_COMMIT_TAG)
      assert.equal(release.assets.links.length, 7)
      for (const link of release.assets.links) {
        assert.ok(packages.has(link.url))
        assert.equal(link.direct_asset_path, '/' + link.name)
        link.direct_asset_url = downloads + link.name
      }
      server.release = { ...release, commit: { id: server.tag } }
    }
    return new Response(null, { status: 201 })
  })
  return { directory, server, run: () => publish([directory, '--publish'], env) }
}

test('all seven files are verified before release and repeated publication is idempotent', async t => {
  const { directory, server, run } = await fixture(t)
  await run()
  assert.equal(server.writes.length, 8)
  assert.deepEqual(server.release.assets.links.map(link => link.name).sort(), (await readdir(directory)).sort())
  await run()
  assert.equal(server.writes.length, 8)
})

test('partial uploads resume without duplicating package files', async t => {
  const { directory, server, run } = await fixture(t)
  const name = 'SHA256SUMS'
  server.packages.set(api + '/packages/generic/roomtone/' + pkg.version + '/' + name, await readFile(join(directory, name)))
  await run()
  assert.equal(server.writes.length, 7)
})

test('a manual CI job requires the approved manifest and verifies the staged packages', async t => {
  const { directory, server } = await fixture(t)
  const staging = join(directory, 'release')
  for (const name of await readdir(directory)) {
    server.packages.set(api + '/packages/generic/roomtone/' + pkg.version + '/' + name, await readFile(join(directory, name)))
  }
  const manifest = await readFile(join(directory, 'roomtone.json'))
  const hash = createHash('sha256').update(manifest).digest('hex')
  const run = value => publish([staging, '--publish'], { ...env, CI: 'true', ROOMTONE_MANIFEST_SHA256: value })
  await assert.rejects(run('0'.repeat(64)), /approved build/)
  assert.equal(server.writes.length, 0)
  await run(hash)
  assert.equal(server.writes.length, 1)
  assert.equal(server.release.tag_name, env.CI_COMMIT_TAG)
})

test('publication requires an explicit flag and matching pipeline and remote tag', async t => {
  const { directory, server, run } = await fixture(t)
  await assert.rejects(publish([directory], env), /Usage/)
  await assert.rejects(publish([directory, '--publish'], { ...env, CI_COMMIT_TAG: 'v99.0.0' }), /pipeline/)
  server.tag = 'b'.repeat(40)
  await assert.rejects(run(), /Remote tag/)
  assert.equal(server.writes.length, 0)
})

test('local tampering blocks uploads', async t => {
  const { directory, server, run } = await fixture(t)
  await writeFile(join(directory, 'SHA256SUMS'), 'wrong')
  await assert.rejects(run(), /SHA256SUMS/)
  assert.equal(server.writes.length, 0)
})

test('a corrupt upload blocks release and retry never overwrites it', async t => {
  const { server, run } = await fixture(t)
  server.corrupt = true
  await assert.rejects(run(), /Artifact mismatch/)
  await assert.rejects(run(), /Artifact mismatch/)
  assert.equal(server.writes.length, 1)
  assert.equal(server.release, null)
})

test('an existing release with conflicting links blocks all writes', async t => {
  const { server, run } = await fixture(t)
  server.release = { commit: { id: server.tag }, assets: { links: [] } }
  await assert.rejects(run(), /conflicts/)
  assert.equal(server.writes.length, 0)
})
