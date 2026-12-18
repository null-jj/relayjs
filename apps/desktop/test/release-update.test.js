import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { createDesktopUpdater, maxArchiveBytes } from '../release/update.mjs'
import {
  archiveDigest,
  releaseConfiguration,
  signedUpdateManifest,
} from '../scripts/update-manifest.mjs'

const { privateKey, publicKey } = generateKeyPairSync('ed25519')
const archive = Buffer.from('a desktop distribution')
const metadata = { version: '1.10.0', platform: 'linux', arch: 'x64', storeFormat: 1 }
const manifestUrl = 'https://releases.example.test/relayjs-desktop-linux-x64.update.json'
const archiveUrl = 'https://assets.example.test/v1.10.0/relayjs-1.10.0-linux-x64.tar.gz'
const sha256 = createHash('sha256').update(archive).digest('hex')
const run = promisify(execFile)

function makeManifest(fields = {}) {
  const payload = Buffer.from(
    JSON.stringify({
      schema: 1,
      ...metadata,
      storeFormat: { min: 1, max: 1 },
      url: archiveUrl,
      bytes: archive.length,
      sha256,
      expiresAt: Date.now() + 60_000,
      ...fields,
    }),
  )
  return JSON.stringify({
    payload: payload.toString('base64'),
    signature: sign(null, payload, privateKey).toString('base64'),
  })
}

async function setup(t) {
  const stateDirectory = await mkdtemp(join(tmpdir(), 'relayjs-update-test-'))
  t.after(() => rm(stateDirectory, { recursive: true, force: true }))
  const configPath = join(stateDirectory, 'release-config.json')
  await writeFile(
    configPath,
    JSON.stringify({
      version: '1.9.0',
      publicKey: publicKey.export({ format: 'pem', type: 'spki' }),
      manifestUrl,
    }),
  )
  const fetches = []
  function updater({
    manifest = makeManifest(),
    asset = () => new Response(archive),
    config = configPath,
    manifestResponse,
  } = {}) {
    return createDesktopUpdater({
      stateDirectory,
      configPath: config,
      platform: 'linux',
      arch: 'x64',
      fetcher(url, options) {
        fetches.push(url.href)
        assert.equal(options.redirect, 'manual')
        if (url.href === manifestUrl) return manifestResponse?.() ?? new Response(manifest)
        if (url.href === archiveUrl || url.hostname === 'cdn.example.test') return asset(url)
        throw new Error(`Unexpected update request ${url}`)
      },
    })
  }
  return { stateDirectory, fetches, updater }
}

test('an Ed25519 signed update stages the exact archive following an HTTPS redirect', async (t) => {
  const { updater, fetches } = await setup(t)
  const redirect = 'https://cdn.example.test/archive'
  const client = updater({
    asset: (url) => (url.href === archiveUrl ? Response.redirect(redirect) : new Response(archive)),
  })
  assert.deepEqual(await client.check(), { available: true, version: '1.10.0' })
  assert.deepEqual(fetches, [manifestUrl])
  const staged = await client.stage()
  assert.equal(staged.version, '1.10.0')
  assert.deepEqual(await readFile(staged.archivePath), archive)
  assert.deepEqual(fetches, [manifestUrl, manifestUrl, archiveUrl, redirect])
})

test('unavailable builds, old versions, bad signatures and incompatible updates never fetch an archive', async (t) => {
  const { updater, fetches, stateDirectory } = await setup(t)
  await assert.rejects(updater({ config: join(stateDirectory, 'missing') }).check(), /unavailable/)
  assert.deepEqual(await updater({ manifest: makeManifest({ version: '1.8.9' }) }).check(), {
    available: false,
  })
  assert.deepEqual(await updater({ manifest: makeManifest({ version: '1.9.0' }) }).check(), {
    available: false,
  })
  const signed = JSON.parse(makeManifest())
  const tampered = JSON.stringify({ ...signed, payload: Buffer.from('{}').toString('base64') })
  for (const [manifest, error] of [
    [tampered, /signature/],
    [JSON.stringify({ version: '1.10.0' }), /signed desktop update/],
    [makeManifest({ expiresAt: 1 }), /expired/],
    [makeManifest({ arch: 'arm64' }), /platform or architecture/],
    [makeManifest({ platform: 'win32' }), /platform or architecture/],
    [makeManifest({ storeFormat: { min: 2, max: 4 } }), /registry store format/],
    [makeManifest({ url: 'http://assets.example.test/archive' }), /HTTPS/],
    [makeManifest({ version: '1.10.0-rc.1' }), /stable numeric/],
    [makeManifest({ bytes: maxArchiveBytes + 1 }), /invalid archive size/],
  ]) {
    await assert.rejects(updater({ manifest }).stage(), error)
  }
  assert.ok(fetches.every((url) => url === manifestUrl))
})

test('oversized, truncated, tampered, or downgraded downloads leave no staged archive', async (t) => {
  const { updater, stateDirectory, fetches } = await setup(t)
  const stream = (data) =>
    new ReadableStream({
      start(controller) {
        controller.enqueue(data)
        controller.close()
      },
    })
  await assert.rejects(
    updater({
      manifestResponse: () => new Response(stream(new Uint8Array(17_000))),
    }).check(),
    /manifest exceeds the size limit/,
  )
  for (const [asset, error] of [
    [() => new Response('x', { headers: { 'content-length': '999' } }), /size limit/],
    [() => new Response(stream(Buffer.alloc(archive.length + 1))), /exceeds the signed size/],
    [() => new Response(archive.subarray(1)), /signed size and hash/],
    [() => new Response(Buffer.alloc(archive.length)), /signed size and hash/],
    [() => Response.redirect('http://assets.example.test/archive'), /HTTPS/],
  ]) {
    await assert.rejects(updater({ asset }).stage(), error)
    assert.deepEqual(await readdir(join(stateDirectory, 'updates')), [])
  }
  assert.ok(fetches.every((url) => url.startsWith('https://')))
})

test('release signing pins the matching public key and signs the final archive digest', async (t) => {
  const { stateDirectory, updater } = await setup(t)
  const path = join(stateDirectory, 'relayjs-1.10.0-linux-x64.tar.gz')
  await writeFile(path, archive)
  const env = {
    RELAY_DESKTOP_UPDATE_PUBLIC_KEY: publicKey.export({ format: 'pem', type: 'spki' }),
    RELAY_DESKTOP_UPDATE_PRIVATE_KEY: privateKey.export({ format: 'pem', type: 'pkcs8' }),
    RELAY_DESKTOP_UPDATE_ASSET_BASE_URL: 'https://assets.example.test/v1.10.0',
    RELAY_DESKTOP_UPDATE_MANIFEST_BASE_URL: 'https://releases.example.test',
  }
  const release = releaseConfiguration({ metadata, env })
  assert.equal(release.config.manifestUrl, manifestUrl)
  const other = generateKeyPairSync('ed25519').publicKey.export({ format: 'pem', type: 'spki' })
  assert.throws(
    () =>
      releaseConfiguration({
        metadata,
        env: { ...env, RELAY_DESKTOP_UPDATE_PUBLIC_KEY: other },
      }),
    /valid RELAY_DESKTOP_UPDATE_PRIVATE_KEY/,
  )
  const digest = await archiveDigest(path)
  const manifest = signedUpdateManifest({ metadata, archive: path, digest, release })
  const staged = await updater({ manifest }).stage()
  assert.deepEqual(await readFile(staged.archivePath), archive)
})

test('first-install verifier authenticates the exact archive with the separately supplied key', async (t) => {
  const { stateDirectory } = await setup(t)
  const verifier = fileURLToPath(new URL('../scripts/verify-archive.mjs', import.meta.url))
  const localArchive = join(stateDirectory, 'archive')
  const manifest = join(stateDirectory, 'signed.json')
  const key = join(stateDirectory, 'trusted.pem')
  await writeFile(localArchive, archive)
  await writeFile(manifest, makeManifest({ platform: process.platform, arch: process.arch }))
  await writeFile(key, publicKey.export({ format: 'pem', type: 'spki' }))
  const verify = (version = metadata.version) =>
    run(process.execPath, [verifier, localArchive, manifest, key, version])
  assert.match((await verify()).stdout, /Verified RelayJS desktop 1\.10\.0/)
  await assert.rejects(verify('1.11.0'), /different release version/)
  await writeFile(localArchive, Buffer.alloc(archive.length))
  await assert.rejects(verify(), /signed size and hash/)
  await writeFile(
    key,
    generateKeyPairSync('ed25519').publicKey.export({ format: 'pem', type: 'spki' }),
  )
  await assert.rejects(verify(), /signature is invalid/)
})
