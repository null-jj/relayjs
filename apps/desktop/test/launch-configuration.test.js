import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { initRegistry } from '@relayjs/core'
import { deferCleanup } from '../../../test/helpers/cleanup.js'
import { DesktopSession } from '../backend-dist/session.js'
import { defaultState } from '../backend-dist/state.js'
import { userDesktopPaths } from '../release/install.mjs'
import {
  developmentLaunchArguments,
  launcherConfiguration,
} from '../release/launch-configuration.mjs'

for (const platform of ['linux', 'darwin', 'win32']) {
  test(`${platform} launch protects installed and previous copies while development uses isolated state`, () => {
    const home = resolve('test-home')
    const env = {}
    const appDirectory = resolve('workspace/apps/desktop')
    const resources = join(appDirectory, '.native/backend')
    const installed = userDesktopPaths(platform, env, home)
    const normal = launcherConfiguration({ resources, args: [], platform, env, home })
    assert.equal(normal.stateDirectory, installed.stateDirectory)
    assert.ok(normal.protectedApplicationDirectories.includes(installed.destination))
    assert.ok(normal.protectedApplicationDirectories.includes(installed.destination + '.previous'))
    const args = developmentLaunchArguments(appDirectory, resources, platform)
    const development = launcherConfiguration({
      resources,
      args: args.slice(1),
      platform,
      env,
      home,
    })
    assert.equal(development.stateDirectory, resolve('workspace/.relayjs/desktop-development'))
    assert.notEqual(development.stateDirectory, normal.stateDirectory)
    assert.deepEqual(
      development.protectedApplicationDirectories,
      normal.protectedApplicationDirectories,
    )
    assert.match(development.uiBinary, /zig-out/)
  })
}

test('development startup leaves a saved, open production registry untouched', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'relay-launch-test-'))
  deferCleanup(t, () => rm(directory, { recursive: true, force: true }))
  const installed = userDesktopPaths(process.platform, {}, directory)
  const registry = await initRegistry(join(directory, 'production-registry'))
  deferCleanup(t, () => registry.close())
  await mkdir(installed.stateDirectory, { recursive: true })
  const original = JSON.stringify({ ...defaultState(), store: registry.state, quotaBytes: '12345' })
  const saved = join(installed.stateDirectory, 'desktop.json')
  await writeFile(saved, original)
  const appDirectory = join(directory, 'checkout/apps/desktop')
  const resources = join(appDirectory, '.native/backend')
  const config = launcherConfiguration({
    resources,
    args: developmentLaunchArguments(appDirectory, resources).slice(1),
    env: {},
    home: directory,
  })
  const session = new DesktopSession(config)
  deferCleanup(t, () => session.close())
  const events = []
  await session.execute(
    {
      operation: 'status',
      store: '',
      registryKey: '',
      peer: '',
      source: '',
      name: '',
      version: '',
      destination: '',
      artifactOffset: '',
      peerOffset: '',
    },
    (event) => events.push(event),
  )
  assert.equal(events.find((event) => event.kind === 'state').registryKey, '')
  assert.equal(await readFile(saved, 'utf8'), original)
  assert.equal(
    JSON.parse(await readFile(join(config.stateDirectory, 'desktop.json'), 'utf8')).store,
    '',
  )
})

test('launcher rejects ambiguous or relative overrides', () => {
  const resources = resolve('app/resources/backend')
  for (const args of [
    ['--state-directory'],
    ['--ui', 'relative'],
    ['--unknown'],
    ['--smoke-test', '--smoke-test'],
    ['--state-directory', resources, '--state-directory', resources],
  ]) {
    assert.throws(() => launcherConfiguration({ resources, args }))
  }
})
