import { readFile } from 'node:fs/promises'
import { ed25519PublicKey, verifyDesktopArchive } from '../release/update.mjs'

const [archive, manifest, key, version, ...extra] = process.argv.slice(2)
try {
  if (!archive || !manifest || !key || !version || extra.length)
    throw new Error(
      'Usage: node verify-archive.mjs ARCHIVE SIGNED_MANIFEST TRUSTED_PUBLIC_KEY VERSION',
    )
  const publicKey = ed25519PublicKey(await readFile(key, 'utf8'))
  await verifyDesktopArchive({ archive, manifest, publicKey, version })
  console.log(`Verified RelayJS desktop ${version} for ${process.platform}/${process.arch}`)
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
