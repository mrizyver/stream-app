export const versionHeader = 'X-Roomtone-Version'
export type VersionPolicy = {latestVersion?: string; minimumVersion?: string}
export type UpdateOffer = {version: string; required: boolean}

export function isVersion(value: unknown): value is string {
  return typeof value === 'string' && /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/.test(value)
}

export function meetsMinimum(version: unknown, minimum: string): boolean {
  if (!isVersion(version)) return false
  const actual = version.split('.').map(Number)
  const required = minimum.split('.').map(Number)
  for (let i = 0; i < required.length; i++) {
    if (actual[i] !== required[i]) return actual[i] > required[i]
  }
  return true
}

export function updateOffer(current: string, policy: VersionPolicy): UpdateOffer | undefined {
  const {minimumVersion, latestVersion} = policy
  const required = isVersion(minimumVersion) && !meetsMinimum(current, minimumVersion)
  if (isVersion(latestVersion) && !meetsMinimum(current, latestVersion) &&
      (!minimumVersion || meetsMinimum(latestVersion, minimumVersion))) {
    return {version: latestVersion, required}
  }
  if (required) return {version: minimumVersion, required}
}
