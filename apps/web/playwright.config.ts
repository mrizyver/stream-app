import {webOrigin, webPort} from './tests/ports'
import {defineConfig} from '@playwright/test'

export default defineConfig({
  testDir: './tests',
  testMatch: '**/*.pw.ts',
  workers: 1,
  timeout: 90000,
  use: {
    actionTimeout: 8000,
    baseURL: webOrigin,
    launchOptions: {channel: 'chrome', args: [
      '--mute-audio', '--use-fake-device-for-media-stream',
      ...(process.env.ROOMTONE_WEB_UDP === '1' ? ['--disable-features=WebRtcHideLocalIpsWithMdns'] : []),
    ]},
    viewport: {width: 1280, height: 800},
    reducedMotion: 'reduce',
  },
  projects: [{name: 'chrome'}],
  testIgnore: [
    ...(process.env.ROOMTONE_WEB_TAB === '1' ? [] : ['**/real-tab.pw.ts']),
    ...(process.env.ROOMTONE_WEB_DESKTOP === '1' ? [] : ['**/mixed-client.pw.ts']),
    ...(process.env.ROOMTONE_WEB_UDP === '1' ? [] : ['**/udp.pw.ts']),
  ],
  webServer: [
    {command: 'vite --host 127.0.0.1 --port ' + webPort + ' --strictPort', env: {ROOMTONE_WEB_TEST: '1'}, port: webPort, reuseExistingServer: false},
  ],
})
