export const releases: string
export type Installer = {platform: string; arch: string; name: string; size: number; sha256: string}
export function validateManifest(input: unknown): {version: string; tag: string; files: Installer[]}
