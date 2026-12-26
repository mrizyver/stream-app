import {spawn} from 'node:child_process'
import electron from 'electron'
import remote from '../deploy/cloudflare/remote.json' with {type: 'json'}

const child = spawn(electron, ['.', ...process.argv.slice(2)], {
  stdio: 'inherit',
  env: {...process.env, ROOMTONE_SERVER: remote.roomServer},
})
child.once('exit', code => { process.exitCode = code ?? 1 })
