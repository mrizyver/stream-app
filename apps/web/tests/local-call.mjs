import {createRoomService} from '../../../services/rooms/index.ts'
import {mkdtemp, writeFile, rm} from 'node:fs/promises'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
if (process.env.GITHUB_ACTIONS) throw Error('Use the separate runner workflow for GitHub Actions.')
const service = createRoomService({dbPath: ':memory:'})
const temp = await mkdtemp(join(tmpdir(), 'roomtone-web-check-'))
const children = []
try {
  service.listen(0, '127.0.0.1')
  await once(service, 'listening')
  const origin = 'http://127.0.0.1:' + service.address().port
  const room = await fetch(origin + '/rooms', {
    method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({transport: 'p2p'}),
  })
  if (!room.ok) throw Error('Could not create the isolated room')
  const {invite} = await room.json()
  await writeFile(join(temp, 'invite'), invite, {mode: 0o600})
  const env = {...process.env, RUNNER_TEMP: temp, ROOMTONE_TEST_SERVER: origin}
  const jobs = ['presenter', 'viewer'].map(role => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'tests/runner-call.ts', role], {env, stdio: 'inherit'})
    children.push(child)
    return once(child, 'exit').then(([code]) => {
      if (code === 0) return
      process.exitCode = 1
      // An early launch failure must not leave the other client waiting.
      for (const other of children) if (other !== child && other.exitCode === null) other.kill()
    })
  })
  await Promise.all(jobs)
} finally {
  for (const child of children) if (child.exitCode === null) child.kill()
  await new Promise(resolve => service.close(resolve))
  await rm(temp, {recursive: true, force: true})
}
