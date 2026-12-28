import {fileURLToPath} from 'node:url'

process.chdir(fileURLToPath(new URL('../..', import.meta.url)))
process.env.ROOMTONE_TEST_PORT_OFFSET ??= '2000'
await import('../../scripts/local.mjs')
