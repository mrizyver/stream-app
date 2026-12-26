import { releases, validateManifest } from '../../public/release.mjs'

const project = 'https://gitlab.com/api/v4/projects/izyver%2Fstream-app'
const latest = project + '/releases/permalink/latest'

export async function onRequestGet({ request, waitUntil }) {
  const key = new Request(new URL('/api/release', request.url))
  const cache = caches.default
  const cached = await cache.match(key)
  if (cached) return cached

  const headers = { 'Cache-Control': 'no-store' }
  try {
    const options = { signal: AbortSignal.timeout(6000), cf: { cacheTtl: 0 } }
    const response = await fetch(latest, options)
    if (response.status === 404) {
      return Response.json({ error: 'missing' }, { status: 404, headers })
    }
    if (!response.ok) throw new Error('Upstream error')
    const release = await response.json()
    const tag = release.tag_name
    if (typeof tag !== 'string' || tag.length > 65 || !/^v\d+\.\d+\.\d+$/.test(tag)) {
      throw new Error('Invalid release tag')
    }
    const registry = project + '/packages/generic/roomtone/' + tag.slice(1) + '/'
    const metadata = await fetch(registry + 'roomtone.json', options)
    if (!metadata.ok) throw new Error('Missing manifest')
    const manifest = validateManifest(await metadata.json())
    const names = ['roomtone.json', 'SHA256SUMS', ...manifest.files.map(file => file.name)]
    const links = release.assets.links
    if (manifest.tag !== tag || !names.every(name => links.some(link =>
      link.name === name && link.url === registry + name &&
      link.direct_asset_url === releases + '/' + tag + '/downloads/' + name
    ))) {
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
