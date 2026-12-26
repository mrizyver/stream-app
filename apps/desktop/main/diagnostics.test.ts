import {afterEach, expect, it, vi} from 'vitest'
import {mkdtempSync, readFileSync, rmSync, statSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createDiagnostics, logStartup} from './diagnostics'

const writeText = vi.hoisted(() => vi.fn())
const showItemInFolder = vi.hoisted(() => vi.fn())
const execFile = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', () => ({execFile}))
vi.mock('electron', () => ({clipboard: {writeText}, shell: {showItemInFolder}}))

const dir = mkdtempSync(join(tmpdir(), 'roomtone-diagnostics-'))
const file = join(dir, 'roomtone.log')
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  execFile.mockReset()
  vi.useRealTimers()
  writeText.mockClear()
  showItemInFolder.mockClear()
  rmSync(dir, {recursive: true, force: true})
})

it('records the Windows release and full build in copies and exports without dumping registry values', async () => {
  vi.stubGlobal('process', {...process, platform: 'win32', getSystemVersion: () => '10.0.26100'})
  execFile.mockImplementation((_file, _args, _options, done) => done(null, {
    stdout: '    DisplayVersion    REG_SZ    24H2\r\n    CurrentBuildNumber    REG_SZ    26100\r\n' +
      '    UBR    REG_DWORD    0x1234\r\n    RegisteredOwner    REG_SZ    Private Name\r\n',
  }))
  const diagnostics = createDiagnostics(dir)
  await logStartup(diagnostics.log, '1.2.3')
  diagnostics.copy()
  diagnostics.exportFile(join(dir, 'Downloads'))
  const saved = readFileSync(file, 'utf8')
  expect(saved).toContain('startup os=win32 version=10.0.26100')
  expect(saved).toContain('Roomtone=1.2.3')
  expect(saved).toContain('os build 24H2 26100.4660')
  expect(saved).not.toContain('Private Name')
  expect(writeText).toHaveBeenCalledWith(saved)
  expect(readFileSync(showItemInFolder.mock.calls[0][0], 'utf8')).toEqual(saved)
})

it('keeps the macOS product version when a build lookup fails', async () => {
  vi.stubGlobal('process', {...process, platform: 'darwin', getSystemVersion: () => '26.6.2'})
  execFile.mockImplementation((_file, _args, _options, done) => done(Error('Unavailable')))
  const log = vi.fn()
  await logStartup(log, '1.2.3')
  expect(log).toHaveBeenCalledExactlyOnceWith('startup', expect.stringContaining('os=darwin version=26.6.2'))
})

it('reveals separate seven-day snapshots without changing the clipboard or overwriting exports', () => {
  const diagnostics = createDiagnostics(dir)
  const downloads = join(dir, 'Downloads')
  diagnostics.log('error', 'invite=' + 'a'.repeat(32))
  diagnostics.exportFile(downloads)
  const first = showItemInFolder.mock.calls[0][0]
  diagnostics.log('source', 'stream started')
  diagnostics.exportFile(downloads)
  const second = showItemInFolder.mock.calls[1][0]
  expect(first).not.toBe(second)
  expect(readFileSync(first, 'utf8')).toContain('[private]')
  expect(readFileSync(first, 'utf8')).not.toContain('stream started')
  expect(readFileSync(second, 'utf8')).toEqual(readFileSync(file, 'utf8'))
  expect(writeText).not.toHaveBeenCalled()
})

it('redacts private data before storage and copies the history across restarts', () => {
  const secret = 'a'.repeat(32)
  createDiagnostics(dir).log('capture failed', 'Access denied\nroomtone://join/' + secret +
    ' hostKey=private token=private https://example.com/join#' + secret + ' /Users/private/audio')
  const saved = readFileSync(file, 'utf8')
  expect(saved).toContain('capture failed Access denied')
  expect(saved).not.toContain(secret)
  expect(saved).not.toContain('example.com')
  expect(saved).not.toContain('/Users/')
  expect(saved.trim().split('\n')).toHaveLength(1)
  createDiagnostics(dir).copy()
  expect(writeText).toHaveBeenCalledWith(saved)
})

it('copies all entries across restarts even when the log exceeds the old size limit', () => {
  const diagnostics = createDiagnostics(dir)
  for (let i = 0; i < 400; i++) diagnostics.log('capture', i + ' ' + '音'.repeat(180))
  expect(statSync(file).size).toBeGreaterThan(128 * 1024)
  const lines = readFileSync(file, 'utf8').trim().split('\n')
  expect(lines.at(-1)).toContain('capture 399')
  expect(lines).toHaveLength(400)
  expect(lines.every(line => line.includes(' capture '))).toBe(true)
  createDiagnostics(dir).copy()
  expect(writeText).toHaveBeenCalledWith(readFileSync(file, 'utf8'))
})

it('expires only entries at least seven days old, including while the app stays open', () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-01T10:00:00Z'))
  const diagnostics = createDiagnostics(dir)
  diagnostics.log('expired')
  vi.advanceTimersByTime(1)
  diagnostics.log('retained')
  vi.advanceTimersByTime(7 * 24 * 60 * 60 * 1000 - 1)
  expect(readFileSync(file, 'utf8')).not.toContain('expired')
  diagnostics.copy()
  expect(writeText).toHaveBeenLastCalledWith('2026-12-01T10:00:00.001Z retained\n')
  vi.advanceTimersByTime(1)
  createDiagnostics(dir).copy()
  expect(writeText).toHaveBeenLastCalledWith('')
  expect(readFileSync(file, 'utf8')).toBe('')
})
