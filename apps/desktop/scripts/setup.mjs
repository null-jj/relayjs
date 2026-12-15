import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, readFile, rename, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { pathToFileURL } from 'node:url'

const require = createRequire(new URL('../package.json', import.meta.url))
const sdk = dirname(require.resolve('@native-sdk/cli/package.json'))
const scripts = join(sdk, 'packages/core/scripts')
const manifest = JSON.parse(await readFile(join(scripts, 'scriptc-toolchain.json'), 'utf8'))
const { installScriptc } = await import(pathToFileURL(join(scripts, 'install_scriptc.mjs')).href)
const { installedRelease } = await import(
  pathToFileURL(join(scripts, 'scriptc_toolchain.mjs')).href
)
const origin = pathToFileURL(join(sdk, 'packages/core/package.json'))
try {
  installedRelease(origin)
  console.log('Native SDK compiler is ready')
  process.exit(0)
} catch {
  /* Install the SDK's pinned toolchain below. */
}

const cache = join(homedir(), '.native', 'downloads', 'relayjs')
await mkdir(cache, { recursive: true })
const assets = [...Object.values(manifest.releases), ...Object.values(manifest.packages)]
const paths = new Map()
for (const asset of assets) {
  if (!asset.url.startsWith('https://')) throw new Error('Compiler assets must use HTTPS')
  const path = join(cache, createHash('sha256').update(asset.url).digest('hex') + '.tgz')
  paths.set(asset.url, path)
}
async function verify(asset, path) {
  const hash = createHash(asset.sha256 ? 'sha256' : 'sha512')
  let bytes = 0
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk)
    bytes += chunk.length
  }
  const actual = hash.digest(asset.sha256 ? 'hex' : 'base64')
  const expected = asset.sha256 ?? asset.integrity?.replace(/^sha512-/, '')
  if (!expected || actual !== expected || (asset.bytes !== undefined && bytes !== asset.bytes)) {
    throw new Error(`Compiler asset checksum or size mismatch: ${asset.url}`)
  }
}
async function acquire(asset) {
  const path = paths.get(asset.url)
  try {
    await verify(asset, path)
    return
  } catch {
    /* Missing or corrupt cache entries are replaced. */
  }
  const pending = `${path}.${process.pid}.tmp`
  console.log(`Downloading ${new URL(asset.url).pathname.split('/').at(-1)}`)
  try {
    const response = await fetch(asset.url, { signal: AbortSignal.timeout(15 * 60_000) })
    if (!response.ok || !response.body)
      throw new Error(`Compiler download failed: HTTP ${response.status}`)
    await pipeline(
      Readable.fromWeb(response.body),
      createWriteStream(pending, { mode: 0o600, flags: 'wx' }),
    )
    await verify(asset, pending)
    await rename(pending, path)
  } finally {
    await rm(pending, { force: true })
  }
}
// Cache successful downloads between attempts; the upstream installer otherwise restarts all downloads.
for (let index = 0; index < assets.length; index += 3) {
  await Promise.all(assets.slice(index, index + 3).map(acquire))
}
await installScriptc(origin, {
  fetch: async (url) => {
    const path = paths.get(String(url))
    if (!path) throw new Error('Installer requested an asset outside the pinned manifest')
    return new Response(Readable.toWeb(createReadStream(path)))
  },
})
console.log('Native SDK compiler is ready')
