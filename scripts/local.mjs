import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'

// Playwright sets FORCE_COLOR even when its caller requested plain text.
if ('NO_COLOR' in process.env) delete process.env.FORCE_COLOR

const serverOnly = process.argv.includes('--server-only')
const host = '127.0.0.1'
const offset = Number(process.env.ROOMTONE_TEST_PORT_OFFSET ?? 0)
if (!Number.isInteger(offset) || offset < 0 || offset > 65535 - 8787 || (offset && !serverOnly)) {
  throw Error('Invalid ROOMTONE_TEST_PORT_OFFSET for local test servers.')
}
const roomPort = 8787 + offset
const address = `http://${host}:${roomPort}`

const children = new Set()
const shutdown = new AbortController()
function stop(code) {
  if (shutdown.signal.aborted) return
  process.exitCode = code
  shutdown.abort()
  for (const child of children) child.kill('SIGTERM')
  const timer = setTimeout(() => {
    for (const child of children) child.kill('SIGKILL')
  }, 4000)
  timer.unref()
}
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => stop(0))

function launch(command, args, env, isApp = false) {
  const child = spawn(command, args, { env, stdio: 'inherit' })
  children.add(child)
  child.once('error', error => {
    console.error(error.message)
    stop(1)
  })
  child.once('close', code => {
    children.delete(child)
    stop(isApp && code === 0 ? 0 : 1)
  })
  return child
}

async function waitFor(url, status) {
  const deadline = Date.now() + 15000
  while (Date.now() < deadline) {
    shutdown.signal.throwIfAborted()
    const response = await fetch(url, {
      signal: AbortSignal.any([shutdown.signal, AbortSignal.timeout(1000)]),
    }).catch(() => undefined)
    await response?.body?.cancel()
    shutdown.signal.throwIfAborted()
    if (response?.status === status) return
    await delay(100, undefined, { signal: shutdown.signal })
  }
  throw Error(`Timed out waiting for ${url}`)
}

async function checkPort() {
  // A stale local server must never satisfy the readiness probe for a new run.
  const probe = createServer()
  await new Promise((resolve, reject) => {
    probe.once('error', reject)
    probe.listen(roomPort, host, () => probe.close(resolve))
  })
}

async function main() {
  if (!serverOnly) {
    const { build } = await import('vite')
    await build()
    await import('./build.mjs')
  }
  await checkPort()
  shutdown.signal.throwIfAborted()
  // Keep service credentials and server overrides out of Electron's environment.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !key.startsWith('LIVEKIT_') && !['NODE_IP', 'UDP_PORT', 'REDIS_HOST', 'ROOM_DB_PATH'].includes(key)))
  launch(process.execPath, ['--import', 'tsx', 'services/rooms/main.ts'], {
    ...env, HOST: host, PORT: String(roomPort), ROOM_DB_PATH: ':memory:',
  })
  await waitFor(address, 405)
  console.log(`Roomtone ready at ${address}`)
  if (!serverOnly) {
    const electron = createRequire(import.meta.url)('electron')
    launch(electron, ['.'], { ...env, ROOMTONE_SERVER: address }, true)
  }
}

main().catch(error => {
  if (!shutdown.signal.aborted) console.error(error.message)
  stop(1)
})
