import { createHash, createPublicKey, verify } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable, Transform, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

export const maxArchiveBytes = 1024 * 1024 * 1024
const maxManifestBytes = 16 * 1024
const maxRedirects = 5

export function httpsUrl(value) {
  if (typeof value !== 'string') throw new Error('Desktop update URL must use HTTPS')
  const url = new URL(value)
  if (url.protocol !== 'https:' || url.username || url.password || url.hash)
    throw new Error('Desktop update URL must use HTTPS without credentials or a fragment')
  return url
}

export function ed25519PublicKey(pem) {
  if (typeof pem !== 'string' || !pem.startsWith('-----BEGIN PUBLIC KEY-----'))
    throw new Error('A pinned Ed25519 public key is required for desktop updates')
  const key = createPublicKey(pem)
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('Desktop update key must be Ed25519')
  return key
}

export function versionParts(value) {
  if (
    typeof value !== 'string' ||
    !/^(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$/.test(value)
  )
    throw new Error('Desktop updates require a stable numeric major.minor.patch version')
  return value.split('.').map(Number)
}

export function compareVersions(left, right) {
  const a = versionParts(left)
  const b = versionParts(right)
  for (let index = 0; index < a.length; index++) {
    if (a[index] !== b[index]) return Math.sign(a[index] - b[index])
  }
  return 0
}

export function updateAssetName(platform, arch) {
  return `relayjs-desktop-${platform}-${arch}.update.json`
}

export function archiveExtension(platform) {
  return platform === 'linux' ? '.tar.gz' : '.zip'
}

const targets = { darwin: 'macos', linux: 'linux', win32: 'windows' }

export function packageName({ version, platform, arch }) {
  return `relayjs-${version}-${targets[platform]}-${arch}`
}

export function verifyManifest(
  bytes,
  publicKey,
  { platform, arch, storeFormat, now = Date.now() },
) {
  if (bytes.length > maxManifestBytes)
    throw new Error('Desktop update manifest exceeds the size limit')
  const envelope = JSON.parse(bytes.toString('utf8'))
  if (!envelope || typeof envelope.payload !== 'string' || typeof envelope.signature !== 'string')
    throw new Error('Invalid signed desktop update envelope')
  const payload = Buffer.from(envelope.payload, 'base64')
  const signature = Buffer.from(envelope.signature, 'base64')
  if (signature.length !== 64 || !verify(null, payload, publicKey, signature))
    throw new Error('Desktop update signature is invalid')
  const item = JSON.parse(payload.toString('utf8'))
  if (item?.schema !== 1 || item.platform !== platform || item.arch !== arch)
    throw new Error('Desktop update targets a different platform or architecture')
  versionParts(item.version)
  httpsUrl(item.url)
  if (
    !Number.isSafeInteger(item.bytes) ||
    item.bytes < 1 ||
    item.bytes > maxArchiveBytes ||
    typeof item.sha256 !== 'string' ||
    !/^[0-9a-f]{64}$/.test(item.sha256)
  )
    throw new Error('Desktop update has invalid archive size or hash')
  if (!Number.isSafeInteger(item.expiresAt) || item.expiresAt <= now)
    throw new Error('Desktop update manifest has expired')
  const format = item.storeFormat
  if (
    !format ||
    !Number.isSafeInteger(format.min) ||
    !Number.isSafeInteger(format.max) ||
    format.min < 1 ||
    !(format.min <= storeFormat && storeFormat <= format.max)
  )
    throw new Error('Desktop update is incompatible with the current registry store format')
  return item
}

async function fetchHttps(fetcher, value, { signal, timeout }) {
  let url = httpsUrl(value)
  const deadline = AbortSignal.timeout(timeout)
  const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline
  for (let redirects = 0; redirects <= maxRedirects; redirects++) {
    const response = await fetcher(url, { signal: requestSignal, redirect: 'manual' })
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location')
      await response.body?.cancel()
      if (!location) throw new Error('Desktop update redirect has no location')
      url = httpsUrl(new URL(location, url).href)
      continue
    }
    if (!response.ok || !response.body) {
      await response.body?.cancel()
      throw new Error(`Desktop update request failed (HTTP ${response.status})`)
    }
    return response
  }
  throw new Error('Desktop update exceeded the HTTPS redirect limit')
}

async function limitResponse(response, limit) {
  const contentLength = response.headers.get('content-length')
  if (contentLength !== null && (!/^\d+$/.test(contentLength) || Number(contentLength) > limit)) {
    await response.body.cancel()
    throw new Error('Desktop update response exceeds the size limit')
  }
  return Readable.fromWeb(response.body)
}

async function readUpdateManifest(fetcher, url, signal) {
  const response = await fetchHttps(fetcher, url, { signal, timeout: 30_000 })
  return readManifest(await limitResponse(response, maxManifestBytes))
}

async function readManifest(stream) {
  let length = 0
  const chunks = []
  for await (const chunk of stream) {
    length += chunk.length
    if (length > maxManifestBytes) throw new Error('Desktop update manifest exceeds the size limit')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, length)
}

function checkArchive(item) {
  const hash = createHash('sha256')
  let length = 0
  return new Transform({
    transform(chunk, _, done) {
      length += chunk.length
      if (length > item.bytes)
        return done(new Error('Desktop update archive exceeds the signed size'))
      hash.update(chunk)
      done(null, chunk)
    },
    flush(done) {
      if (length !== item.bytes || hash.digest('hex') !== item.sha256)
        return done(new Error('Desktop update archive does not match the signed size and hash'))
      done()
    },
  })
}

async function downloadArchive(fetcher, item, destination, signal) {
  const response = await fetchHttps(fetcher, item.url, { signal, timeout: 15 * 60_000 })
  await pipeline(
    await limitResponse(response, item.bytes),
    checkArchive(item),
    createWriteStream(destination, { flags: 'wx', mode: 0o600 }),
    { signal },
  )
}

export async function verifyDesktopArchive({
  archive,
  manifest,
  publicKey,
  version,
  platform = process.platform,
  arch = process.arch,
  storeFormat = 1,
}) {
  const bytes = await readManifest(createReadStream(manifest))
  const item = verifyManifest(bytes, publicKey, { platform, arch, storeFormat })
  if (item.version !== version)
    throw new Error('Desktop archive is for a different release version')
  await pipeline(
    createReadStream(archive),
    checkArchive(item),
    new Writable({
      write(_chunk, _encoding, done) {
        done()
      },
    }),
  )
  return item
}

export function createDesktopUpdater({
  stateDirectory,
  configPath,
  storeFormat = 1,
  fetcher = fetch,
  platform = process.platform,
  arch = process.arch,
}) {
  async function latest(signal) {
    const config = JSON.parse(
      await readFile(configPath, 'utf8').catch((error) => {
        if (error.code === 'ENOENT')
          throw new Error('Application updates are unavailable in this build')
        throw error
      }),
    )
    const publicKey = ed25519PublicKey(config.publicKey)
    versionParts(config.version)
    const manifestBytes = await readUpdateManifest(fetcher, config.manifestUrl, signal)
    const item = verifyManifest(manifestBytes, publicKey, { platform, arch, storeFormat })
    if (compareVersions(item.version, config.version) <= 0) return undefined
    return { item, manifestBytes }
  }

  return {
    async check({ signal } = {}) {
      const next = await latest(signal)
      return next ? { available: true, version: next.item.version } : { available: false }
    },
    async stage({ signal } = {}) {
      const next = await latest(signal)
      if (!next) throw new Error('There is no newer desktop application update')
      const { item, manifestBytes } = next
      const updates = join(stateDirectory, 'updates')
      await mkdir(updates, { recursive: true, mode: 0o700 })
      const directory = await mkdtemp(join(updates, `${item.version}-`))
      const pending = join(directory, 'download.part')
      const archivePath = join(directory, packageName(item) + archiveExtension(platform))
      try {
        await downloadArchive(fetcher, item, pending, signal)
        await writeFile(join(directory, 'manifest.json'), manifestBytes, {
          flag: 'wx',
          mode: 0o600,
        })
        await rename(pending, archivePath)
        return { version: item.version, archivePath }
      } catch (error) {
        await rm(directory, { recursive: true, force: true })
        throw error
      }
    },
  }
}
