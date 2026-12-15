import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { basename } from 'node:path'
import {
  ed25519PublicKey,
  httpsUrl,
  updateAssetName,
  verifyManifest,
  versionParts,
} from '../release/update.mjs'

function directoryUrl(value) {
  const url = httpsUrl(value)
  if (url.search) throw new Error('Desktop update base URLs must not contain a query')
  if (!url.pathname.endsWith('/')) url.pathname += '/'
  return url
}

export function releaseConfiguration({ metadata, env = process.env }) {
  try {
    versionParts(metadata.version)
    const privateKey = createPrivateKey(env.RELAY_DESKTOP_UPDATE_PRIVATE_KEY || '')
    const publicKey = ed25519PublicKey(env.RELAY_DESKTOP_UPDATE_PUBLIC_KEY)
    if (
      privateKey.asymmetricKeyType !== 'ed25519' ||
      !createPublicKey(privateKey).equals(publicKey)
    )
      throw new Error('Desktop update signing key does not match the pinned Ed25519 public key')
    const assetBase = directoryUrl(env.RELAY_DESKTOP_UPDATE_ASSET_BASE_URL)
    const manifestName = updateAssetName(metadata.platform, metadata.arch)
    const manifestUrl = new URL(
      manifestName,
      directoryUrl(env.RELAY_DESKTOP_UPDATE_MANIFEST_BASE_URL),
    ).href
    return {
      privateKey,
      publicKey,
      assetBase,
      manifestName,
      config: {
        version: metadata.version,
        publicKey: publicKey.export({ format: 'pem', type: 'spki' }),
        manifestUrl,
      },
    }
  } catch (cause) {
    throw new Error(
      'Trusted desktop releases require valid RELAY_DESKTOP_UPDATE_PRIVATE_KEY, RELAY_DESKTOP_UPDATE_PUBLIC_KEY, RELAY_DESKTOP_UPDATE_ASSET_BASE_URL, and RELAY_DESKTOP_UPDATE_MANIFEST_BASE_URL',
      { cause },
    )
  }
}

export async function archiveDigest(archive) {
  const hash = createHash('sha256')
  let bytes = 0
  for await (const chunk of createReadStream(archive)) {
    bytes += chunk.length
    hash.update(chunk)
  }
  return { bytes, sha256: hash.digest('hex') }
}

export function signedUpdateManifest({ metadata, archive, digest, release, now = Date.now() }) {
  const payload = Buffer.from(
    JSON.stringify({
      schema: 1,
      version: metadata.version,
      platform: metadata.platform,
      arch: metadata.arch,
      storeFormat: { min: metadata.storeFormat, max: metadata.storeFormat },
      expiresAt: now + 90 * 24 * 60 * 60 * 1000,
      url: new URL(encodeURIComponent(basename(archive)), release.assetBase).href,
      ...digest,
    }),
  )
  const signature = sign(null, payload, release.privateKey)
  const manifest = Buffer.from(
    JSON.stringify({
      payload: payload.toString('base64'),
      signature: signature.toString('base64'),
    }) + '\n',
  )
  verifyManifest(manifest, release.publicKey, { ...metadata, now })
  return manifest
}
