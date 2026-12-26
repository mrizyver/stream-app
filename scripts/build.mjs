import {build} from 'esbuild'
import remote from '../deploy/cloudflare/remote.json' with {type: 'json'}
const server = process.env.ROOMTONE_PACKAGE_SERVER ?? remote.roomServer
if (server && (!server.startsWith('https://') || new URL(server).origin !== server)) {
  throw Error('ROOMTONE_PACKAGE_SERVER must be an HTTPS origin without a trailing slash.')
}
await build({
  define: {packagedRoomServer: JSON.stringify(server ?? '')},
  entryPoints: ['apps/desktop/main/main.ts','apps/desktop/main/preload.ts','apps/desktop/main/pip-preload.ts'],
  outdir:'dist', outExtension:{'.js':'.cjs'}, bundle:true, platform:'node',
  external:['electron'], format:'cjs', target:'node22',
})
