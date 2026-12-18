import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import {
  chmod,
  mkdtemp,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { promisify } from 'node:util'
import {
  createFileAccess,
  fetchArtifact,
  initRegistry,
  listArtifacts,
  openRegistry,
  publishArtifact,
} from '@relayjs/core'
import { MAX_CONFIG_BYTES } from '../dist/infrastructure/state.js'

test('published multi-block artifacts survive restart and export without a network', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'artifact-persistence-'))
  let registry
  t.after(async () => {
    await registry?.close()
    await rm(directory, { recursive: true, force: true })
  })
  registry = await initRegistry(join(directory, 'state'))
  const files = createFileAccess()
  const source = join(directory, 'build.bin')
  const bytes = Buffer.alloc(200_000, 123)
  await writeFile(source, bytes)
  const request = { source, name: 'build', version: '1' }
  const manifest = await publishArtifact({ registry, files }, request)
  await registry.close()
  registry = await openRegistry(join(directory, 'state'))
  assert.equal(registry.writable, true)
  assert.deepEqual(await listArtifacts({ registry }), [manifest])
  await assert.rejects(publishArtifact({ registry, files }, request), /already exists/)
  const destination = join(directory, 'out.bin')
  await fetchArtifact({ registry, files }, { ...request, destination })
  assert.deepEqual(await readFile(destination), bytes)
})

test('failed grants stay unauthorized and revocation supersedes pending grants', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'relay-trust-'))
  const registry = await initRegistry(directory)
  t.after(async () => {
    await registry.close()
    await rm(directory, { recursive: true, force: true })
  })
  const config = join(directory, 'registry.json')
  const moved = join(directory, 'registry.saved')
  const rejected = 'a'.repeat(64)
  const revoked = 'b'.repeat(64)
  const trusted = 'c'.repeat(64)
  await rename(config, moved)
  try {
    await assert.rejects(registry.trust(rejected), { code: 'ENOENT' })
  } finally {
    await rename(moved, config)
  }
  assert.deepEqual(registry.trustedPeers(), [])

  const handle = await open(config, 'r')
  const fileHandle = Object.getPrototypeOf(handle)
  const sync = fileHandle.sync
  await handle.close()
  const staged = Promise.withResolvers()
  const resume = Promise.withResolvers()
  const pausedSync = t.mock.method(fileHandle, 'sync', async function () {
    staged.resolve()
    await resume.promise
    return sync.call(this)
  })
  const granting = assert.rejects(registry.trust(revoked), /superseded by a revocation/)
  await staged.promise
  const revoking = registry.untrust(revoked)
  const otherGrant = registry.trust(trusted)
  resume.resolve()
  assert.deepEqual(registry.trustedPeers(), [])
  await Promise.all([granting, revoking, otherGrant])
  pausedSync.mock.restore()
  assert.deepEqual(registry.trustedPeers(), [trusted])
  assert.deepEqual(JSON.parse(await readFile(config, 'utf8')).trustedPeers, [trusted])

  await Promise.all([registry.untrust(trusted), registry.trust(trusted)])
  assert.deepEqual(registry.trustedPeers(), [trusted])
  assert.deepEqual(JSON.parse(await readFile(config, 'utf8')).trustedPeers, [trusted])
})

test('large legacy trust lists remain readable and an oversized grant leaves them unchanged', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'relay-trust-config-limit-'))
  let registry
  t.after(async () => {
    await registry?.close()
    await rm(directory, { recursive: true, force: true })
  })
  registry = await initRegistry(directory)
  await registry.close()
  const path = join(directory, 'registry.json')
  const config = JSON.parse(await readFile(path, 'utf8'))
  // Each key adds 64 hex characters, two quotes, and (except the first) a comma.
  const configBytes = Buffer.byteLength(JSON.stringify(config))
  const peerCount = Math.floor((MAX_CONFIG_BYTES - configBytes + 1) / 67)
  delete config.role
  config.trustedPeers = Array.from({ length: peerCount }, (_, i) =>
    i.toString(16).padStart(64, '0'),
  )
  await writeFile(path, JSON.stringify(config))
  registry = await openRegistry(directory)
  const persisted = await readFile(path)
  assert.ok(persisted.length <= MAX_CONFIG_BYTES)
  assert.equal(JSON.parse(persisted).role, 'publisher')
  assert.equal(registry.trustedPeers().length, peerCount)

  const extraPeer = 'f'.repeat(64)
  await assert.rejects(registry.trust(extraPeer), /registry config exceeds/i)
  assert.equal(registry.trustedPeers().includes(extraPeer), false)
  assert.ok((await readFile(path)).equals(persisted))
  await registry.close()
  registry = await openRegistry(directory)
  assert.equal(registry.trustedPeers().length, peerCount)
})

test('closing a registry cancels streaming writes and rejects waiting writes', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'relay-closing-writes-'))
  const registry = await initRegistry(directory)
  t.after(async () => {
    await registry.close()
    await rm(directory, { recursive: true, force: true })
  })
  const started = Promise.withResolvers()
  const source = new Readable({ read: () => started.resolve() })
  const writing = assert.rejects(registry.writeBlob('a'.repeat(64), source), {
    name: 'AbortError',
  })
  await started.promise
  const queued = assert.rejects(
    registry.writeBlob('b'.repeat(64), Readable.from(['waiting'])),
    /registry is closed/i,
  )
  await Promise.all([writing, queued, registry.close()])
  assert.equal(source.destroyed, true)
  await (await openRegistry(directory)).close()
})

test('concurrent publishers keep one immutable version and intact blobs', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'relay-concurrent-publish-'))
  const registry = await initRegistry(join(directory, 'state'))
  t.after(async () => {
    await registry.close()
    await rm(directory, { recursive: true, force: true })
  })
  const sources = [join(directory, 'first.bin'), join(directory, 'second.bin')]
  const payloads = [Buffer.alloc(200_000, 0x01), Buffer.alloc(200_000, 0x02)]
  await Promise.all(sources.map((source, index) => writeFile(source, payloads[index])))
  const ports = { registry, files: createFileAccess() }
  const name = 'build'
  for (const [version, indices] of [
    ['same', [0, 0]],
    ['different', [0, 1]],
  ]) {
    const results = await Promise.allSettled(
      indices.map((index) => publishArtifact(ports, { source: sources[index], name, version })),
    )
    const winner = results.findIndex((result) => result.status === 'fulfilled')
    assert.notEqual(winner, -1)
    assert.equal(results[1 - winner].status, 'rejected')
    assert.match(results[1 - winner].reason.message, /already exists/)
    assert.deepEqual(await registry.readManifest(name, version), results[winner].value)
    const destination = join(directory, version)
    await fetchArtifact(ports, { name, version, destination })
    assert.deepEqual(await readFile(destination), payloads[indices[winner]])
  }
  await Promise.all(
    sources.map((source, index) =>
      publishArtifact(ports, { source, name, version: `parallel-${index}` }),
    ),
  )
  for (const [index, payload] of payloads.entries()) {
    const version = `parallel-${index}`
    const destination = join(directory, version)
    await fetchArtifact(ports, { name, version, destination })
    assert.deepEqual(await readFile(destination), payload)
  }
})

test('a missing blob rejects fetch without an uncaught stream error', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'relay-missing-blob-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const core = new URL('../dist/index.js', import.meta.url).href
  const child = `
    import assert from 'node:assert/strict'
    import { createFileAccess, fetchArtifact, initRegistry } from ${JSON.stringify(core)}
    const registry = await initRegistry(process.argv[1])
    try {
      const name = 'missing'
      const version = '1'
      await registry.writeManifest(name, version, {
        schema: 1, name, version, filename: 'missing.bin', size: 1, sha256: 'a'.repeat(64),
      })
      await assert.rejects(fetchArtifact(
        { registry, files: createFileAccess() },
        { name, version, destination: process.argv[2] },
      ), /Blob does not exist/)
      console.log('fetch rejected')
    } finally {
      await registry.close()
    }
  `
  const destination = join(directory, 'nested', 'downloads', 'output.bin')
  const { stdout, stderr } = await promisify(execFile)(
    process.execPath,
    ['--input-type=module', '-e', child, join(directory, 'state'), destination],
    { timeout: 10_000 },
  )
  assert.equal(stdout.trim(), 'fetch rejected')
  assert.equal(stderr, '')
  await assert.rejects(stat(destination), { code: 'ENOENT' })
})

test('failed initialization leaves existing unrelated directories alone', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'relay-unrelated-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  if (process.platform !== 'win32') await chmod(directory, 0o755)
  const mode = (await stat(directory)).mode
  const file = join(directory, 'registry.json')
  await writeFile(file, 'unrelated config')
  await assert.rejects(initRegistry(directory), /invalid registry config/i)
  assert.equal((await stat(directory)).mode, mode)
  assert.deepEqual(await readdir(directory), ['registry.json'])
  await rename(file, join(directory, 'unrelated.txt'))
  await assert.rejects(initRegistry(directory), /directory.*empty/i)
  assert.equal((await stat(directory)).mode, mode)
  assert.deepEqual(await readdir(directory), ['unrelated.txt'])
})

test('setup protects signing files while keeping an existing directory unchanged on failure', {
  skip: process.platform === 'win32',
}, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'relay-init-permissions-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await chmod(directory, 0o775)
  await assert.rejects(initRegistry(directory), /must not be writable by other users/i)
  assert.deepEqual(await readdir(directory), [])

  await chmod(directory, 0o755)
  const probe = await open(directory, 'r')
  const fileHandle = Object.getPrototypeOf(probe)
  await probe.close()
  const failedSync = t.mock.method(fileHandle, 'sync', async () => {
    assert.equal((await stat(directory)).mode & 0o777, 0o755)
    assert.equal((await stat(join(directory, 'store'))).mode & 0o777, 0o700)
    assert.equal((await stat(join(directory, 'registry.json'))).mode & 0o777, 0o600)
    throw new Error('Could not sync new config')
  })
  await assert.rejects(initRegistry(directory), /Could not sync new config/)
  failedSync.mock.restore()
  assert.equal((await stat(directory)).mode & 0o777, 0o755)
  assert.deepEqual(await readdir(directory), ['.relay.lock'])

  const registry = await initRegistry(directory)
  await registry.close()
  assert.equal((await stat(directory)).mode & 0o777, 0o700)
})
