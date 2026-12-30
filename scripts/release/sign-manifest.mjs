import {createPrivateKey, createPublicKey, sign, verify} from 'node:crypto'
import {readFile, writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {validateManifest} from '../../apps/site/public/release.mjs'

const [directory, tag] = process.argv.slice(2)
const {ROOMTONE_UPDATE_SIGNING_KEY: secret, ROOMTONE_UPDATE_PUBLIC_KEY: publicKey} = process.env
if (!directory || !tag || !secret || !publicKey) throw Error('Expected the release directory, tag and update keys.')
const manifest = await readFile(join(directory, 'roomtone.json'))
if (validateManifest(JSON.parse(manifest)).tag !== tag) throw Error('Release tag mismatch.')
const key = createPrivateKey({key: Buffer.from(secret, 'base64'), type: 'pkcs8', format: 'der'})
const pinned = createPublicKey({key: Buffer.from(publicKey, 'base64'), type: 'spki', format: 'der'})
if (key.asymmetricKeyType !== 'ed25519' || pinned.asymmetricKeyType !== 'ed25519') {
  throw Error('Expected Ed25519 update keys.')
}
const signature = sign(null, manifest, key)
if (!verify(null, manifest, pinned, signature)) throw Error('Update signing key does not match the pinned public key.')
await writeFile(join(directory, 'roomtone.json.sig'), signature, {flag: 'wx'})
