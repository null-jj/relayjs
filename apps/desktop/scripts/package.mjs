import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises'
import { basename, join, relative, resolve, sep } from 'node:path'
import { inspectPackageTree, packageLayout, verifyDesktopPackage } from '../release/install.mjs'
import { archiveExtension, packageName, updateAssetName } from '../release/update.mjs'
import { backendDirectory, build, launcherBinary } from './build.mjs'
import { appDirectory, native, run } from './native.mjs'
import { archiveApplication, signApplication, signingConfiguration } from './signing.mjs'
import { archiveDigest, releaseConfiguration, signedUpdateManifest } from './update-manifest.mjs'

const platforms = { darwin: 'macos', linux: 'linux', win32: 'windows' }
const platform = process.platform
const arch = process.arch
const target = platforms[platform]
if (!target) throw new Error(`Unsupported desktop platform: ${platform}`)
const args = process.argv.slice(2)
if (args.length && (args.length !== 1 || args[0] !== '--release'))
  throw new Error('Usage: package.mjs [--release]')
const trusted = args.includes('--release')
if (trusted) {
  const version = (await readFile(resolve(appDirectory, '../../.node-version'), 'utf8')).trim()
  if (process.versions.node !== version)
    throw new Error(`Trusted desktop packages must use Node.js ${version} from .node-version`)
}
const app = JSON.parse(await readFile(join(appDirectory, 'app.json'), 'utf8'))
const metadata = {
  id: app.id,
  version: app.version,
  platform,
  arch,
  packageFormat: 2,
  storeFormat: 1,
  trusted,
}
const signing = signingConfiguration({ platform, release: trusted })
const release = trusted ? releaseConfiguration({ metadata }) : undefined
// Only this packaging process needs the manifest signing key.
delete process.env.RELAY_DESKTOP_UPDATE_PRIVATE_KEY
const outputRoot = resolve(appDirectory, '../../artifacts/desktop')
const name = packageName(metadata)
const archiveName = name + archiveExtension(platform)
const manifestName = updateAssetName(platform, arch)

async function keepHostPrebuilds(path) {
  for (const dependency of await readdir(path, { withFileTypes: true })) {
    if (!dependency.isDirectory()) continue
    const directory = join(path, dependency.name)
    if (dependency.name === 'prebuilds') {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        if (
          entry.isDirectory() &&
          entry.name !== `${platform}-${arch}` &&
          entry.name !== `${platform}-universal`
        )
          await rm(join(directory, entry.name), { recursive: true })
      }
    } else {
      await keepHostPrebuilds(directory)
    }
  }
}

await build()
await mkdir(outputRoot, { recursive: true })
const workingDirectory = await mkdtemp(join(outputRoot, '.package-'))
const output = join(workingDirectory, platform === 'darwin' ? `${name}.app` : name)
try {
  await native([
    'package',
    '--target',
    target,
    '--output',
    output,
    '--binary',
    launcherBinary,
    '--signing',
    'none',
  ])
  const layout = packageLayout(output, platform)
  await cp(backendDirectory, layout.backend, { recursive: true, verbatimSymlinks: true })
  const suffix = platform === 'win32' ? '.exe' : ''
  await cp(join(appDirectory, `zig-out/bin/relayjs${suffix}`), layout.ui)
  for (const binary of [layout.ui, layout.launcher, layout.node]) await chmod(binary, 0o755)
  await inspectPackageTree(output)
  await keepHostPrebuilds(join(layout.backend, 'node_modules'))
  const coreDist = join(layout.backend, 'node_modules', '@relayjs', 'core', 'dist')
  const coreRuntimeFiles = (await readdir(coreDist, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile() && !/\.d\.[cm]?ts$|\.map$/.test(entry.name))
    .map((entry) => relative(coreDist, join(entry.parentPath, entry.name)).split(sep).join('/'))
    .sort()
  await writeFile(
    join(layout.backend, 'desktop-release.json'),
    JSON.stringify({ ...metadata, coreRuntimeFiles }) + '\n',
  )
  if (release)
    await writeFile(
      join(layout.backend, 'release-config.json'),
      JSON.stringify(release.config) + '\n',
    )
  await verifyDesktopPackage(output, platform, arch)

  const instructions =
    platform === 'win32'
      ? 'Open bin\\relayjs.exe. Keep the bin and resources directories together.'
      : platform === 'darwin'
        ? 'Open the RelayJS app bundle.'
        : 'Run bin/relayjs and keep the bin and resources directories together. GTK 4 is required.'
  const backend = platform === 'darwin' ? 'Contents/Resources/backend' : 'resources/backend'
  const bundledNode = `${backend}/relayjs-node${suffix}`
  const status = trusted
    ? 'The release includes a trusted application update configuration.'
    : 'This is a local build. Application updates are disabled.'
  await writeFile(
    platform === 'darwin' ? join(layout.resources, 'README.txt') : join(output, 'README.txt'),
    `RelayJS desktop\n\n${instructions} Node is included. ${status}\n\n` +
      (trusted
        ? 'Verify the archive before extraction using the signed manifest and an independently trusted key. See docs/releases.md in the RelayJS repository.\n\n'
        : '') +
      'For user-local installation, run this command from the extracted application directory.\n' +
      `  ${bundledNode} ${backend}/release/install.mjs install\n` +
      'Use rollback from an extracted copy to restore the previous installation, or uninstall to remove the installed program and keep your registry data.\n\n' +
      'Start in Registry to create or join a registry. Exchange public device identities and trust each other under Trusted devices. Publish a file, then Start sharing so another trusted device can sync and download it. Closing the application stops sharing. Downloaded registry artifacts are never executed.\n',
  )

  await signApplication({ directory: output, layout, options: signing, run })

  // Hide staging so developer paths cannot mask missing packaged dependencies.
  const hidden = `${backendDirectory}.verification-${process.pid}`
  await rename(backendDirectory, hidden)
  try {
    await run(layout.launcher, ['--smoke-test'], { cwd: output })
  } finally {
    await rename(hidden, backendDirectory)
  }

  const archive = join(workingDirectory, archiveName)
  await archiveApplication({ directory: output, archive, workingDirectory, options: signing, run })
  const digest = await archiveDigest(archive)
  await writeFile(`${archive}.sha256`, `${digest.sha256}  ${archiveName}\n`)
  if (release) {
    await writeFile(
      join(workingDirectory, manifestName),
      signedUpdateManifest({
        metadata,
        archive,
        digest,
        release,
      }),
    )
  }
  const finalOutput = join(outputRoot, basename(output))
  await rm(finalOutput, { recursive: true, force: true })
  await rename(output, finalOutput)
  // Publish the update manifest locally only after its matching archive and checksum exist.
  await rm(join(outputRoot, manifestName), { force: true })
  await rename(archive, join(outputRoot, archiveName))
  await rename(`${archive}.sha256`, join(outputRoot, `${archiveName}.sha256`))
  if (release) await rename(join(workingDirectory, manifestName), join(outputRoot, manifestName))
  console.log(`Packaged ${join(outputRoot, archiveName)}`)
} finally {
  await rm(workingDirectory, { recursive: true, force: true })
}
