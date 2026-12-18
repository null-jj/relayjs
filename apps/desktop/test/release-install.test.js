import assert from 'node:assert/strict'
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import {
  changeDesktopInstallation,
  packageLayout,
  registerDesktopProcess,
} from '../release/install.mjs'

async function fixture(t) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'relayjs-install-test-')))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const stateDirectory = join(directory, 'state')
  const destination = join(directory, 'apps', 'RelayJS')
  const state = join(stateDirectory, 'registry-data')
  await mkdir(stateDirectory)
  await writeFile(state, 'preserved')
  const paths = { destination, stateDirectory }
  const install = (source, options = {}) =>
    changeDesktopInstallation({ action: 'install', source, ...paths, ...options })
  const uninstall = () => changeDesktopInstallation({ action: 'uninstall', ...paths })
  const rollback = (options = {}) =>
    changeDesktopInstallation({ action: 'rollback', ...paths, ...options })
  async function application(version, storeFormat = 1, packageFormat = 2) {
    const root = join(directory, `RelayJS-${version}`)
    const layout = packageLayout(root)
    const core = join(layout.backend, 'node_modules', '@relayjs', 'core')
    const coreRuntimeFiles = [
      'index.js',
      'application/artifacts.js',
      'domain/artifact.js',
      'infrastructure/registry.js',
      'infrastructure/files.js',
      'infrastructure/backup.js',
      'infrastructure/backup-format.js',
      'infrastructure/maintenance.js',
      'infrastructure/state.js',
    ]
    if (packageFormat === 2)
      coreRuntimeFiles.push('infrastructure/windows-permissions.js', 'infrastructure/new-module.js')
    const files = [
      layout.launcher,
      layout.ui,
      layout.node,
      ...[
        'launcher.mjs',
        'package.json',
        'release/install.mjs',
        'release/update.mjs',
        'backend-dist/client.js',
        'backend-dist/dialogs.js',
        'backend-dist/ipc.js',
        'backend-dist/protocol.js',
        'backend-dist/session.js',
        'backend-dist/state.js',
        'backend-dist/transfers.js',
      ].map((name) => join(layout.backend, name)),
      join(core, 'package.json'),
      ...coreRuntimeFiles.map((name) => join(core, 'dist', name)),
    ]
    if (packageFormat === 2) files.push(join(layout.backend, 'release', 'launch-configuration.mjs'))
    if (process.platform === 'darwin') files.push(join(root, 'Contents', 'Info.plist'))
    for (const path of files) {
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, version, { mode: 0o755 })
    }
    await writeFile(
      join(layout.backend, 'desktop-release.json'),
      JSON.stringify({
        id: 'dev.relayjs.desktop',
        version,
        platform: process.platform,
        arch: process.arch,
        packageFormat: packageFormat === 1 ? undefined : packageFormat,
        coreRuntimeFiles: packageFormat === 2 ? coreRuntimeFiles : undefined,
        storeFormat,
      }),
    )
    return root
  }
  return { paths, state, destination, application, install, uninstall, rollback }
}

test('user-local install, upgrade and uninstall preserve the separate state directory', async (t) => {
  const { destination, state, application, install, uninstall } = await fixture(t)
  const previous = await application('1.0.0')
  const next = await application('1.1.0')
  const binary = packageLayout(destination).launcher
  assert.deepEqual(await install(previous), { destination, installed: true })
  assert.equal(await readFile(binary, 'utf8'), '1.0.0')
  await install(next)
  assert.equal(await readFile(binary, 'utf8'), '1.1.0')
  await assert.rejects(install(previous), /older than the installed version/)
  assert.deepEqual(await uninstall(), { destination, installed: false })
  await assert.rejects(lstat(destination), { code: 'ENOENT' })
  assert.equal(await readFile(state, 'utf8'), 'preserved')
  await uninstall()
})

test('a failed replacement restores the working app and leaves installer usable', async (t) => {
  const { destination, application, install, state } = await fixture(t)
  const previous = await application('1.0.0')
  const next = await application('1.1.0')
  await install(previous)
  await assert.rejects(
    install(next, {
      move: async (source, target) => {
        if (target === destination && source !== destination + '.previous')
          throw new Error('simulated failure replacing the staged app')
        await rename(source, target)
      },
    }),
    /simulated failure/,
  )
  const binary = packageLayout(destination).launcher
  assert.equal(await readFile(binary, 'utf8'), '1.0.0')
  assert.equal(await readFile(state, 'utf8'), 'preserved')
  await install(next)
  assert.equal(await readFile(binary, 'utf8'), '1.1.0')
})

test('installation and removal refuse a running application', async (t) => {
  const { paths, application, install, uninstall, rollback } = await fixture(t)
  const previous = await application('1.0.0')
  await install(previous)
  const release = await registerDesktopProcess(paths.stateDirectory)
  try {
    await assert.rejects(install(previous), /Close all RelayJS windows/)
    await assert.rejects(uninstall(), /Close all RelayJS windows/)
    await assert.rejects(rollback(), /Close all RelayJS windows/)
  } finally {
    await release()
  }
  await uninstall()
})

test('rollback restores the last successful application after consecutive upgrades', async (t) => {
  const { destination, state, application, install, rollback, uninstall } = await fixture(t)
  const binary = packageLayout(destination).launcher
  await assert.rejects(rollback(), /No previous RelayJS installation/)
  await install(await application('1.0.0', 1, 1))
  await install(await application('1.1.0', 1, 1))
  await install(await application('1.2.0'))
  await assert.rejects(install(await application('2.0.0', 2)), /different registry store format/)
  await rollback()
  assert.equal(await readFile(binary, 'utf8'), '1.1.0')
  await rollback()
  assert.equal(await readFile(binary, 'utf8'), '1.2.0')
  await uninstall()
  await assert.rejects(lstat(destination + '.previous'), { code: 'ENOENT' })
  assert.equal(await readFile(state, 'utf8'), 'preserved')
})

test('fresh install repairs a damaged current app and keeps a usable rollback', async (t) => {
  const { destination, state, application, install, rollback } = await fixture(t)
  const { ui, node } = packageLayout(destination)
  await install(await application('1.0.0'))
  await install(await application('1.1.0'))
  await rm(ui)
  await rm(node)
  const next = await application('1.2.0')
  const previousNode = packageLayout(destination + '.previous').node

  await assert.rejects(
    install(next, {
      move: async (source, target) => {
        if (target === destination && source.endsWith('replacement'))
          throw new Error('simulated repair failure')
        await rename(source, target)
      },
    }),
    /simulated repair failure/,
  )
  await assert.rejects(lstat(ui), { code: 'ENOENT' })
  assert.equal(await readFile(previousNode, 'utf8'), '1.0.0')

  await install(next)
  assert.equal(await readFile(ui, 'utf8'), '1.2.0')
  assert.equal(await readFile(node, 'utf8'), '1.2.0')
  await rollback()
  assert.equal(await readFile(node, 'utf8'), '1.0.0')
  assert.equal(await readFile(state, 'utf8'), 'preserved')
})

test('rollback can restore a complete legacy app over a damaged current app', async (t) => {
  const { destination, state, application, install, rollback } = await fixture(t)
  const { ui, node } = packageLayout(destination)
  await install(await application('1.0.0', 1, 1))
  await install(await application('1.1.0'))
  await rm(ui)
  await rm(node)
  await rollback()
  assert.equal(await readFile(ui, 'utf8'), '1.0.0')
  assert.equal(await readFile(node, 'utf8'), '1.0.0')
  await assert.rejects(rollback(), /Incomplete RelayJS desktop application/)
  assert.equal(await readFile(node, 'utf8'), '1.0.0')
  assert.equal(await readFile(state, 'utf8'), 'preserved')
})

test('a damaged core runtime cannot displace the healthy previous installation', async (t) => {
  const { destination, application, install, rollback } = await fixture(t)
  const { launcher, backend } = packageLayout(destination)
  const registry = join(backend, 'node_modules/@relayjs/core/dist/infrastructure/registry.js')
  await install(await application('1.0.0'))
  await install(await application('1.1.0'))
  await rm(registry)
  await install(await application('1.2.0'))
  assert.equal(await readFile(registry, 'utf8'), '1.2.0')
  await rollback()
  assert.equal(await readFile(launcher, 'utf8'), '1.0.0')
  assert.equal(await readFile(registry, 'utf8'), '1.0.0')
})

test('legacy core packages must contain the Windows permissions module when referenced', async (t) => {
  const { destination, application, install } = await fixture(t)
  const legacy = await application('1.0.0', 1, 1)
  const core = join(packageLayout(legacy).backend, 'node_modules/@relayjs/core/dist/infrastructure')
  for (const quote of ["'", '"']) {
    await writeFile(join(core, 'state.js'), `import ${quote}./windows-permissions.js${quote}\n`)
    await assert.rejects(install(legacy), /Incomplete.*windows-permissions\.js/)
  }
  await writeFile(join(core, 'windows-permissions.js'), 'export {}\n')
  await install(legacy)
  assert.equal(await readFile(packageLayout(destination).launcher, 'utf8'), '1.0.0')
})

test('incomplete replacements are refused before moving the current or previous app', async (t) => {
  const { destination, application, install, rollback } = await fixture(t)
  const { backend, launcher } = packageLayout(destination)
  await install(await application('1.0.0'))
  await install(await application('1.1.0'))
  const next = await application('1.2.0')
  const nextBackend = packageLayout(next).backend
  const previousBackend = packageLayout(destination + '.previous').backend
  for (const path of [
    'launcher.mjs',
    'backend-dist/ipc.js',
    'backend-dist/session.js',
    'backend-dist/client.js',
    'node_modules/@relayjs/core/dist/index.js',
    'node_modules/@relayjs/core/dist/infrastructure/registry.js',
    'node_modules/@relayjs/core/dist/infrastructure/state.js',
    'node_modules/@relayjs/core/dist/infrastructure/new-module.js',
    'release/launch-configuration.mjs',
  ]) {
    await rm(join(nextBackend, path))
    await assert.rejects(install(next), /Incomplete RelayJS desktop application/)
    assert.equal(await readFile(launcher, 'utf8'), '1.1.0')
    assert.equal(await readFile(join(previousBackend, 'launcher.mjs'), 'utf8'), '1.0.0')
    await writeFile(join(nextBackend, path), '1.2.0')
  }
  await rm(join(previousBackend, 'backend-dist', 'session.js'))
  await assert.rejects(rollback(), /Incomplete RelayJS desktop application.*session\.js/)
  assert.equal(await readFile(join(backend, 'backend-dist', 'session.js'), 'utf8'), '1.1.0')
})

test('format 2 requires a safe core inventory and regular nonempty runtime files', async (t) => {
  const { destination, paths, application, install } = await fixture(t)
  await install(await application('1.0.0'))
  const next = await application('1.1.0')
  const backend = packageLayout(next).backend
  const path = join(backend, 'desktop-release.json')
  const metadata = JSON.parse(await readFile(path, 'utf8'))
  for (const coreRuntimeFiles of [
    undefined,
    metadata.coreRuntimeFiles.slice(1),
    ...['index.js', '../other.js', '/other.js', 'C:other.js', 'infrastructure\\other.js'].map(
      (entry) => [...metadata.coreRuntimeFiles, entry],
    ),
  ]) {
    await writeFile(path, JSON.stringify({ ...metadata, coreRuntimeFiles }))
    await assert.rejects(install(next), /Incomplete.*core inventory/)
  }
  await writeFile(path, JSON.stringify(metadata))

  const file = join(backend, 'node_modules/@relayjs/core/dist/infrastructure/new-module.js')
  await writeFile(file, '')
  await assert.rejects(install(next), /Incomplete.*new-module\.js/)
  await rm(file)
  await symlink(paths.stateDirectory, file, 'junction')
  await assert.rejects(install(next), /Unexpected link/)
  assert.equal(await readFile(packageLayout(destination).launcher, 'utf8'), '1.0.0')
})

test('repair refuses an unknown package format or a tree without ownership metadata', async (t) => {
  const { destination, application, install, uninstall, rollback } = await fixture(t)
  const previous = destination + '.previous'
  await install(await application('1.0.0'))
  await install(await application('1.1.0'))
  const next = await application('1.2.0')
  await assert.rejects(install(await application('1.3.0', 1, 3)), /Unsupported.*package format/)
  for (const root of [destination, previous]) {
    const path = join(packageLayout(root).backend, 'desktop-release.json')
    const metadata = await readFile(path)
    await rm(path)
    await assert.rejects(install(next), /Expected RelayJS desktop release metadata/)
    await assert.rejects(rollback(), /Expected RelayJS desktop release metadata/)
    await assert.rejects(uninstall(), /Expected RelayJS desktop release metadata/)
    await writeFile(path, metadata)
  }
})

test('a failed recovery keeps the staging directory and separate state available', async (t) => {
  const { destination, state, application, install } = await fixture(t)
  await install(await application('1.0.0'))
  await install(await application('1.1.0'))
  const next = await application('1.2.0')
  await assert.rejects(
    install(next, {
      move: async (source, target) => {
        if (target === destination) throw new Error('simulated move failure')
        await rename(source, target)
      },
    }),
    /Recovery files remain/,
  )
  const parent = dirname(destination)
  const staging = (await readdir(parent)).find((name) => name.startsWith('.relayjs-install-'))
  assert.ok(staging)
  const retired = packageLayout(join(parent, staging, 'previous')).launcher
  assert.equal(await readFile(retired, 'utf8'), '1.0.0')
  assert.equal(await readFile(packageLayout(destination + '.previous').launcher, 'utf8'), '1.1.0')
  assert.equal(await readFile(state, 'utf8'), 'preserved')
})

test('installation rejects link escapes and application directories that overlap state', async (t) => {
  const { paths, application, install, state } = await fixture(t)
  const source = await application('1.0.0')
  await assert.rejects(
    install(source, { destination: join(paths.stateDirectory, 'nested') }),
    /separate/,
  )
  const alias = `${source}-alias`
  await symlink(source, alias, 'junction')
  await assert.rejects(install(alias), /Expected a RelayJS application directory/)
  await symlink(paths.stateDirectory, join(source, 'linked-directory'), 'junction')
  await assert.rejects(install(source), /Unexpected link/)
  assert.equal(await readFile(state, 'utf8'), 'preserved')
  await assert.rejects(lstat(paths.destination), { code: 'ENOENT' })
})

test('upgrade and uninstall refuse registry data stored inside an application', async (t) => {
  const { destination, application, install, uninstall } = await fixture(t)
  await install(await application('1.0.0'))
  const data = join(destination, 'bin', 'my-registry')
  await mkdir(join(data, 'store'), { recursive: true })
  await writeFile(join(data, '.relay.lock'), '')
  await writeFile(join(data, 'registry.json'), 'private key fixture')
  await assert.rejects(uninstall(), /Registry data found/)
  await assert.rejects(install(await application('1.1.0')), /Registry data found/)
  assert.equal(await readFile(join(data, 'registry.json'), 'utf8'), 'private key fixture')
})

test('registry data and links in the previous app block installation, rollback and removal', async (t) => {
  const { destination, paths, state, application, install, uninstall, rollback } = await fixture(t)
  await install(await application('1.0.0'))
  await install(await application('1.1.0'))
  const next = await application('1.2.0')
  const previous = destination + '.previous'
  const data = join(previous, 'my-registry')
  await mkdir(join(data, 'store'), { recursive: true })
  await writeFile(join(data, 'registry.json'), 'private key fixture')
  await assert.rejects(install(next), /Registry data found/)
  await assert.rejects(rollback(), /Registry data found/)
  await assert.rejects(uninstall(), /Registry data found/)
  assert.equal(await readFile(join(data, 'registry.json'), 'utf8'), 'private key fixture')
  await rm(data, { recursive: true })
  await symlink(paths.stateDirectory, join(previous, 'linked-directory'), 'junction')
  await assert.rejects(install(next), /Unexpected link/)
  await assert.rejects(rollback(), /Unexpected link/)
  await assert.rejects(uninstall(), /Unexpected link/)
  assert.equal(await readFile(state, 'utf8'), 'preserved')
})

test('upgrade and uninstall protect an encrypted backup previously saved inside the app', async (t) => {
  const { destination, application, install, uninstall, rollback } = await fixture(t)
  await install(await application('1.0.0'))
  await install(await application('1.1.0'))
  const previous = destination + '.previous'
  const archive = join(previous, 'files', 'saved-data.bin')
  const contents = Buffer.concat([Buffer.from('RELAYBKP'), Buffer.alloc(65_536, 0xa3)])
  await mkdir(dirname(archive))
  await writeFile(archive, contents)

  await assert.rejects(install(await application('1.2.0')), /Encrypted registry backup found/)
  await assert.rejects(uninstall(), /Encrypted registry backup found/)
  await assert.rejects(rollback(), /Encrypted registry backup found/)
  assert.deepEqual(await readFile(archive), contents)
  assert.equal(await readFile(packageLayout(destination).launcher, 'utf8'), '1.1.0')
})
