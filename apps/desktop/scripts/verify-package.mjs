import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { packageLayout } from '../release/install.mjs'
import {
  archiveExtension,
  ed25519PublicKey,
  packageName,
  updateAssetName,
  verifyDesktopArchive,
} from '../release/update.mjs'
import { extractDesktopPackage } from './extract-package.mjs'
import { appDirectory } from './native.mjs'
import { verifyApplicationSignatures } from './signing.mjs'
import { archiveDigest } from './update-manifest.mjs'

const exec = promisify(execFile)
const platform = process.platform
const arch = process.arch
const app = JSON.parse(await readFile(join(appDirectory, 'app.json'), 'utf8'))
const name = packageName({ platform, arch, version: app.version })
const archive = resolve(appDirectory, '../../artifacts/desktop', name + archiveExtension(platform))
const trustedKey = process.argv.includes('--release')
  ? ed25519PublicKey(process.env.RELAY_DESKTOP_UPDATE_PUBLIC_KEY)
  : undefined
const digest = trustedKey
  ? await verifyDesktopArchive({
      archive,
      manifest: resolve(archive, '..', updateAssetName(platform, arch)),
      publicKey: trustedKey,
      version: app.version,
    })
  : await archiveDigest(archive)
if ('url' in digest) assert.equal(new URL(digest.url).pathname.split('/').at(-1), basename(archive))
const checksum = (await readFile(`${archive}.sha256`, 'utf8')).split(/\s+/)[0]
assert.equal(digest.sha256, checksum, 'Desktop archive checksum mismatch')
const directory = await mkdtemp(join(tmpdir(), 'relayjs-package-check-'))
try {
  const packageDirectory = await extractDesktopPackage(
    archive,
    directory,
    name + (platform === 'darwin' ? '.app' : ''),
  )
  const layout = packageLayout(packageDirectory, platform)
  const runtime = JSON.parse(await readFile(join(layout.backend, 'runtime.json'), 'utf8'))
  const metadata = JSON.parse(await readFile(join(layout.backend, 'desktop-release.json'), 'utf8'))
  assert.equal(runtime.platform, platform)
  assert.equal(runtime.arch, arch)
  assert.equal(metadata.id, app.id)
  assert.equal(metadata.version, app.version)
  assert.equal(metadata.platform, platform)
  assert.equal(metadata.arch, arch)
  assert.equal(metadata.storeFormat, 1)
  assert.equal(metadata.trusted, Boolean(trustedKey))
  if (trustedKey) {
    const nodeVersion = (
      await readFile(resolve(appDirectory, '../../.node-version'), 'utf8')
    ).trim()
    assert.equal(runtime.node, `v${nodeVersion}`)
    const config = JSON.parse(await readFile(join(layout.backend, 'release-config.json'), 'utf8'))
    assert.ok(trustedKey.equals(ed25519PublicKey(config.publicKey)))
    assert.equal(config.version, app.version)
  }
  await verifyApplicationSignatures({
    directory: packageDirectory,
    layout,
    platform,
    trusted: metadata.trusted,
    signtool: process.env.RELAY_DESKTOP_WINDOWS_SIGNTOOL,
    run: exec,
  })
  const result = await exec(layout.node, [join(layout.backend, 'launcher.mjs'), '--smoke-test'], {
    cwd: directory,
    timeout: 30_000,
  })
  assert.match(result.stdout, /PASS: bundled Node/)
  await exec(layout.launcher, ['--smoke-test'], { cwd: directory, timeout: 30_000 })
  console.log(
    'PASS: desktop archive checksum, extraction, signing policy, bundled Node, native launcher, and binary publish/fetch',
  )
} finally {
  await rm(directory, { recursive: true, force: true })
}
