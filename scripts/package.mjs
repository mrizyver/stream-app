import {spawnSync} from 'node:child_process'
import {createRequire} from 'node:module'

const require = createRequire(import.meta.url)
const args = process.argv.slice(2)
// Local macOS directory builds must coexist with the installed release.
const debug = process.platform === 'darwin' && args.includes('--dir') &&
  !args.some(arg => ['--win', '--windows', '--linux', '-w', '-l'].includes(arg))
const config = debug ? ['--config', 'electron-builder.debug.yml'] : []
const result = spawnSync(process.execPath, [require.resolve('electron-builder/cli.js'),
  '--publish', 'never', ...config, ...args], {stdio: 'inherit'})
if (result.error) throw result.error
process.exitCode = result.status ?? 1
