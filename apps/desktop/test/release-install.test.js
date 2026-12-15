import assert from 'node:assert/strict'
import {
  lstat,
  mkdir,
  mkdtemp,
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
  async function application(version, storeFormat = 1) {
    const root = join(directory, `RelayJS-${version}`)
    const layout = packageLayout(root)
    await mkdir(layout.backend, { recursive: true })
    await mkdir(dirname(layout.launcher), { recursive: true })
    for (const path of [layout.launcher, layout.ui, layout.node]) await writeFile(path, version)
    await writeFile(
      join(layout.backend, 'desktop-release.json'),
      JSON.stringify({
        id: 'dev.relayjs.desktop',
        version,
        platform: process.platform,
        arch: process.arch,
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
  await install(await application('1.0.0'))
  await install(await application('1.1.0'))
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

test('installation rejects link escapes and application directories that overlap state', async (t) => {
  const { paths, application, install, state } = await fixture(t)
  const source = await application('1.0.0')
  await assert.rejects(
    install(source, { destination: join(paths.stateDirectory, 'nested') }),
    /separate/,
  )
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
