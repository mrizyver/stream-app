import {clipboard, shell} from 'electron'
import {execFile} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {appendFileSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs'
import {release} from 'node:os'
import {join} from 'node:path'
import {promisify} from 'node:util'

const retention = 7 * 24 * 60 * 60 * 1000

// Keep startup independent of the platform probes. The OS version and kernel
// release are available even if a policy blocks the additional build lookup.
export async function logStartup(log: (event: string, detail: string) => void, appVersion: string) {
  const kernel = release()
  const version = process.getSystemVersion?.() || kernel
  log('startup', `os=${process.platform} version=${version} kernel=${kernel} arch=${process.arch} Roomtone=${appVersion} Electron=${process.versions.electron}`)
  const run = promisify(execFile)
  const options = {windowsHide: true, timeout: 3000, maxBuffer: 64 * 1024}
  try {
    if (process.platform === 'darwin') {
      const {stdout} = await run('/usr/bin/sw_vers', ['-buildVersion'], options)
      const build = stdout.trim()
      if (/^\d+[A-Z]\d+[a-z]?$/.test(build)) log('os build', build)
    } else if (process.platform === 'win32') {
      const reg = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe')
      const key = 'HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion'
      const {stdout} = await run(reg, ['query', key, '/reg:64'], options)
      const display = stdout.match(/^\s*DisplayVersion\s+REG_SZ\s+(\d{2}H[12])\s*$/im)?.[1]
      const build = stdout.match(/^\s*CurrentBuildNumber\s+REG_SZ\s+(\d+)\s*$/im)?.[1]
      const revision = stdout.match(/^\s*UBR\s+REG_DWORD\s+(0x[\da-f]+)\s*$/im)?.[1]
      if (build) log('os build', [display, revision ? build + '.' + Number(revision) : build].filter(Boolean).join(' '))
    }
  } catch {
    // A missing utility or a restricted registry must never prevent a call.
  }
}

function clean(value: string) {
  return value
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/\b(?:https?|wss?|roomtone|file|roomtone-app):\/\/\S+/gi, '[url]')
    .replace(/\b(?:authorization|cookie|password|hostkey|token|invite|secret|credential|api[-_]?key)\s*["']?\s*[:=]\s*(?:bearer\s+)?[^\s,;]+/gi, '[private]')
    .replace(/\bBearer\s+\S+/gi, '[private]')
    .replace(/[a-zA-Z0-9_-]{32,}/g, '[private]')
    .replace(/(?:[A-Za-z]:\\Users\\|\/Users\/|\/home\/)[^\\/]+/gi, '[home]')
    .trim()
}

export function createDiagnostics(dir: string) {
  const file = join(dir, 'roomtone.log')
  let history = ''
  try {
    mkdirSync(dir, {recursive: true, mode: 0o700})
    history = readFileSync(file, 'utf8')
  } catch {
    // A fresh profile or unavailable disk should still support clipboard export.
  }

  function expire() {
    const cutoff = Date.now() - retention
    const retained = history.split('\n').filter(line => Date.parse(line.slice(0, 24)) > cutoff)
    const next = retained.length ? retained.join('\n') + '\n' : ''
    if (next === history) return
    history = next
    try {
      writeFileSync(file, history, {mode: 0o600})
    } catch {
      // Clipboard export still uses the filtered history if the disk is unavailable.
    }
  }
  expire()
  // Prune idle sessions too. Export checks the exact cutoff again.
  setInterval(expire, 60 * 60 * 1000).unref()

  function log(event: string, detail = '') {
    const line = [new Date().toISOString(), clean(event), clean(detail)].filter(Boolean).join(' ') + '\n'
    history += line
    try {
      appendFileSync(file, line, {mode: 0o600})
    } catch {
      // Continue recording in memory when the profile cannot be written.
    }
  }

  function snapshot() {
    expire()
    return history
  }

  function exportFile(downloads: string) {
    const stamp = new Date().toISOString().replaceAll(':', '-').slice(0, 19)
    const path = join(downloads, 'Roomtone-logs-' + stamp + '-' + randomUUID().slice(0, 8) + '.txt')
    mkdirSync(downloads, {recursive: true})
    writeFileSync(path, snapshot(), {flag: 'wx', mode: 0o600})
    shell.showItemInFolder(path)
  }
  return {log, copy: () => clipboard.writeText(snapshot()), exportFile}
}
