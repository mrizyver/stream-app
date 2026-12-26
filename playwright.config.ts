import {defineConfig} from '@playwright/test'

export default defineConfig({
  testDir: './tests',
  timeout: 150000,
  workers: 1,
  webServer: {
    command: 'node scripts/local.mjs --server-only',
    env: {ROOMTONE_TEST_PORT_OFFSET: '1000'},
    port: 9787,
    gracefulShutdown: {signal: 'SIGTERM', timeout: 5000},
  },
})
