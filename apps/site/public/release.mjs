export const releases = 'https://github.com/mrizyver/stream-app/releases'

export const targets = [
  ['mac', 'arm64', 'dmg'],
  ['mac', 'x64', 'dmg'],
  ['linux', 'x64', 'deb'],
  ['linux', 'x64', 'rpm'],
  ['win', 'x64', 'exe'],
]

export function validateManifest(input) {
  const { schema, version, tag, files } = input
  // Existing releases have just the Apple silicon DMG. New releases require both.
  const expected = schema === 1 ? targets.filter(([platform, arch]) => platform !== 'mac' || arch !== 'x64') : targets
  if (![1, 2].includes(schema) || typeof version !== 'string' || version.length > 64 ||
      !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version) ||
      tag !== 'v' + version || !Array.isArray(files) || files.length !== expected.length) {
    throw new Error('Invalid release')
  }
  const installers = expected.map(([platform, arch, ext]) => {
    const name = `Roomtone-${version}-${platform}-${arch}.${ext}`
    const file = files.find(item => item.name === name)
    if (!file || file.platform !== platform || file.arch !== arch ||
        !Number.isSafeInteger(file.size) || file.size < 1 ||
        typeof file.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(file.sha256)) {
      throw new Error('Invalid installer')
    }
    return { platform, arch, name, size: file.size, sha256: file.sha256 }
  })
  return { schema, version, tag, files: installers }
}
