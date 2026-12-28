import {readFileSync, writeFileSync} from 'node:fs'

const root = new URL('../../', import.meta.url)
const files = ['package.json', 'package-lock.json', 'apps/web/package.json']
const [desktop, lock, web] = files.map(file => JSON.parse(readFileSync(new URL(file, root), 'utf8')))
const [argument] = process.argv.slice(2)
const check = argument === '--check'
const version = check ? desktop.version : argument
if (process.argv.length !== 3 || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) {
  throw Error('Use npm run version:deploy -- <major.minor.patch> with the approved version.')
}
if (check) {
  if ([lock.version, lock.packages[''].version, web.version].some(value => value !== version)) {
    throw Error('Desktop and web versions differ. Run npm run version:deploy with the approved version.')
  }
} else {
  desktop.version = lock.version = lock.packages[''].version = web.version = version
  for (const [index, manifest] of [desktop, lock, web].entries()) {
    writeFileSync(new URL(files[index], root), JSON.stringify(manifest, null, 2) + '\n')
  }
}
console.log('Roomtone desktop and web v' + version)
