import { releases, validateManifest } from '../../public/release.mjs'

const latest = 'https://api.github.com/repos/mrizyver/stream-app/releases/latest'

export async function onRequestGet({ request, waitUntil }) {
  const key = new Request(new URL('/api/release', request.url))
  const cache = caches.default
  const cached = await cache.match(key)
  if (cached) return cached

  const headers = { 'Cache-Control': 'no-store' }
  try {
    const options = { signal: AbortSignal.timeout(6000), cf: { cacheTtl: 0 } }
    const response = await fetch(latest, {
      ...options,
      headers: { 'User-Agent': 'Roomtone-downloads', Accept: 'application/vnd.github+json' },
    })
    if (response.status === 404) {
      return Response.json({ error: 'missing' }, { status: 404, headers })
    }
    if (!response.ok) throw new Error('Upstream error')
    const release = await response.json()
    const tag = release.tag_name
    if (typeof tag !== 'string' || tag.length > 65 || !/^v\d+\.\d+\.\d+$/.test(tag)) {
      throw new Error('Invalid release tag')
    }
    const base = releases + '/download/' + tag + '/'
    const hasAsset = (name, file) => release.assets.some(asset =>
      asset.name === name && asset.state === 'uploaded' &&
      asset.browser_download_url === base + name &&
      (!file || (asset.size === file.size && (!asset.digest || asset.digest === 'sha256:' + file.sha256)))
    )
    if (!hasAsset('roomtone.json') || !hasAsset('SHA256SUMS')) {
      throw new Error('Missing release metadata')
    }
    const metadata = await fetch(base + 'roomtone.json', options)
    if (!metadata.ok) throw new Error('Missing manifest')
    const manifest = validateManifest(await metadata.json())
    if (manifest.tag !== tag || !manifest.files.every(file => hasAsset(file.name, file))) {
      throw new Error('Release links do not match the manifest')
    }
    const result = Response.json(manifest, { headers })
    const copy = result.clone()
    copy.headers.set('Cache-Control', 'public, max-age=60')
    waitUntil(cache.put(key, copy))
    return result
  } catch {
    return Response.json({ error: 'unavailable' }, { status: 503, headers })
  }
}
