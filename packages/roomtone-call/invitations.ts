export const webOrigin = 'https://roomtone-web-9eu.pages.dev'
export const roomServiceOrigin = 'https://roomtone-rooms.desktop-call.workers.dev'
export const downloadUrl = 'https://roomtone-downloads.pages.dev/'

export const invitationPattern = /^[A-Za-z0-9_-]{32}$/

export function isInvitationCode(value: unknown): value is string {
  return typeof value === 'string' && invitationPattern.test(value)
}

export function parseInvite(raw: string, ...configuredOrigins: (string | undefined)[]): string {
  const input = raw.trim()
  const prefixes = ['roomtone://join/']
  for (const origin of [webOrigin, roomServiceOrigin, ...configuredOrigins]) {
    if (!origin || !/^(?:https:\/\/[^/]+|http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?)$/.test(origin)) continue
    prefixes.push(origin + '/join#', origin + '/join?client=web#')
  }
  const prefix = prefixes.find(value => input.startsWith(value))
  const code = prefix ? input.slice(prefix.length) : input
  if (!isInvitationCode(code)) throw Error('Enter a Roomtone invitation link or code.')
  return code
}
