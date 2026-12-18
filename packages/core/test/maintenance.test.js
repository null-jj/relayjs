import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import test from 'node:test'
import { promisify } from 'node:util'
import {
  backupRegistry,
  checkRegistryStorage,
  collectRegistryGarbage,
  createFileAccess,
  fetchArtifact,
  initRegistry,
  inspectRegistryStorage,
  joinRegistry,
  openRegistry,
  publishArtifact,
  restoreRegistry,
} from '@relayjs/core'
import Corestore from 'corestore'
import Hyperdrive from 'hyperdrive'
import { deferCleanup } from '../../../test/helpers/cleanup.js'
import { BACKUP_CHUNK_BYTES, encryptBackup } from '../dist/infrastructure/backup-format.js'

const password = 'a separate recovery password'
const peer = 'c'.repeat(64)
const run = promisify(execFile)

test('Windows rejects shared registry and recovery locations before writing keys', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const { root, directory } = await fixture(t)
  const archive = join(root, 'backup.relay')
  await backupRegistry({ directory, destination: archive, password })
  const shared = join(root, 'shared')
  await mkdir(shared)
  await run('icacls.exe', [shared, '/grant', '*S-1-5-11:(OI)(CI)RX'])
  const destination = join(shared, 'state')
  await assert.rejects(initRegistry(destination), /private Windows directory/)
  await assert.rejects(
    restoreRegistry({ archive, destination, password }),
    /private Windows directory/,
  )
  assert.deepEqual(await readdir(shared), [])

  await run('icacls.exe', [join(directory, 'registry.json'), '/grant', '*S-1-5-11:R'])
  await assert.rejects(openRegistry(directory), /private Windows directory/)
})

async function workspace(t) {
  const directory = await mkdtemp(join(tmpdir(), 'relay-maintenance-'))
  deferCleanup(t, () => rm(directory, { recursive: true, force: true }))
  return directory
}

async function fixture(t) {
  const root = await workspace(t)
  const directory = join(root, 'state')
  const registry = await initRegistry(directory)
  const files = createFileAccess()
  const bytes = Buffer.concat([Buffer.alloc(100_000, 0xf0), Buffer.alloc(200_000, 0x91)])
  const source = join(root, 'build.bin')
  const request = { name: 'build', version: '1', source }
  try {
    await writeFile(source, bytes)
    await registry.trust(peer)
    const manifest = await publishArtifact({ registry, files }, request)
    return {
      root,
      directory,
      key: registry.key,
      identity: registry.identity,
      files,
      bytes,
      request,
      manifest,
    }
  } finally {
    await registry.close()
  }
}

async function snapshotStore(root, name = '.') {
  const path = join(root, name)
  const entry = await lstat(path)
  if (entry.isFile()) {
    const digest = createHash('sha256')
      .update(await readFile(path))
      .digest('hex')
    return [[name, entry.mode, digest]]
  }
  const snapshot = [[name, entry.mode]]
  for (const child of (await readdir(path)).sort()) {
    snapshot.push(...(await snapshotStore(root, join(name, child))))
  }
  return snapshot
}

test('backup validation failure leaves the original database and WAL untouched', async (t) => {
  const { root, directory } = await fixture(t)
  const before = await snapshotStore(directory)
  assert.ok(before.some(([name]) => /\d+\.log$/.test(name)))
  const validating = t.mock.method(Corestore.prototype, 'getAuth', async function () {
    await this.ready()
    // Simulate a native database opener that changes a database file on failure.
    await writeFile(join(this.storage.path, 'db', 'CURRENT'), 'damaged')
    throw new Error('Simulated destructive database open')
  })
  const destination = join(root, 'unverified.relay')
  await assert.rejects(
    backupRegistry({ directory, destination, password }),
    /Simulated destructive database open/,
  )
  assert.equal(validating.mock.callCount(), 1)
  assert.deepEqual(await snapshotStore(directory), before)
  await assert.rejects(lstat(destination), { code: 'ENOENT' })
})

test('encrypted backup restores the original writable publisher and artifact data', async (t) => {
  const { root, directory, key, identity, files, bytes, request, manifest } = await fixture(t)
  const archive = join(root, 'backup.relay')
  await assert.rejects(
    backupRegistry({ directory, destination: archive, password: 'short' }),
    /at least 12 characters/,
  )
  const destination = join(root, 'restored')
  await assert.rejects(
    restoreRegistry({ archive, destination, password: 'short' }),
    /at least 12 characters/,
  )
  const backedUp = await backupRegistry({ directory, destination: archive, password })
  assert.ok(backedUp.files > 1)
  assert.ok(backedUp.bytes >= bytes.length)
  const encrypted = await readFile(archive)
  assert.equal(encrypted.includes(Buffer.from('registry.json')), false)
  assert.equal(encrypted.includes(Buffer.from(identity)), false)
  assert.equal(encrypted.includes(bytes.subarray(0, 4096)), false)
  assert.deepEqual(await restoreRegistry({ archive, destination, password }), backedUp)
  if (process.platform !== 'win32') {
    assert.equal((await stat(archive)).mode & 0o777, 0o600)
    assert.equal((await stat(destination)).mode & 0o777, 0o700)
    assert.equal((await stat(join(destination, 'registry.json'))).mode & 0o777, 0o600)
    assert.equal((await stat(join(destination, 'store'))).mode & 0o777, 0o700)
  }

  const registry = await openRegistry(destination)
  try {
    assert.equal(registry.key, key)
    assert.equal(registry.identity, identity)
    assert.equal(registry.writable, true)
    assert.deepEqual(registry.trustedPeers(), [peer])
    const output = join(root, 'recovered.bin')
    assert.deepEqual(
      await fetchArtifact({ registry, files }, { ...request, destination: output }),
      manifest,
    )
    assert.deepEqual(await readFile(output), bytes)
    const { version } = await publishArtifact({ registry, files }, { ...request, version: '2' })
    assert.equal(version, '2')
  } finally {
    await registry.close()
  }
})

test('backup and restore reject corrupt, unsupported, or occupied paths without publishing partial files', async (t) => {
  const { root, directory } = await fixture(t)
  const archive = join(root, 'backup.relay')
  await assert.rejects(
    backupRegistry({ directory, destination: join(directory, 'inside.relay'), password }),
    /outside the registry/,
  )
  await backupRegistry({ directory, destination: archive, password })
  const original = await readFile(archive)
  await assert.rejects(
    backupRegistry({ directory, destination: archive, password }),
    /already exists/,
  )
  assert.deepEqual(await readFile(archive), original)
  await assert.rejects(
    restoreRegistry({ archive, destination: directory, password }),
    /already exists/,
  )

  const destination = join(root, 'restored')
  await assert.rejects(
    restoreRegistry({ archive, destination, password: 'incorrect password' }),
    /authentication failed/,
  )
  await assert.rejects(lstat(destination), { code: 'ENOENT' })

  const tampered = Buffer.from(original)
  tampered[tampered.length - 40] ^= 0xff
  const future = Buffer.from(original)
  future[8] = 2
  const corruptions = [
    ['tampered', tampered, /authentication failed|invalid backup frame/i],
    ['truncated', original.subarray(0, -19), /truncated/i],
    ['trailing', Buffer.concat([original, Buffer.from('extra')]), /unexpected data/i],
    ['future', future, /unsupported backup format version 2/i],
  ]
  for (const [name, data, error] of corruptions) {
    const path = join(root, `${name}.relay`)
    await writeFile(path, data)
    await assert.rejects(restoreRegistry({ archive: path, destination, password }), error)
    await assert.rejects(lstat(destination), { code: 'ENOENT' })
  }
  assert.ok((await readdir(root)).every((name) => !name.startsWith('.relay-')))
})

test('restore refuses a path traversal even in an authenticated archive', async (t) => {
  const root = await workspace(t)
  const archive = join(root, 'malicious.relay')
  const destination = join(root, 'restored')
  const name = Buffer.from('store/../../outside')
  const record = Buffer.alloc(11 + name.length)
  record.writeUInt8(1, 0)
  record.writeUInt16BE(name.length, 1)
  name.copy(record, 11)
  await pipeline(encryptBackup(Readable.from([record]), password), createWriteStream(archive))
  await assert.rejects(restoreRegistry({ archive, destination, password }), /invalid path/i)
  await assert.rejects(lstat(destination), { code: 'ENOENT' })
  await assert.rejects(lstat(join(root, 'outside')), { code: 'ENOENT' })
})

test('registry ownership excludes another process and maintenance while the session is open', async (t) => {
  const root = await workspace(t)
  const directory = join(root, 'state')
  const registry = await initRegistry(directory)
  try {
    await assert.rejects(openRegistry(directory), /store is in use/i)
    await assert.rejects(collectRegistryGarbage(directory), /store is in use/i)
    await assert.rejects(
      backupRegistry({ directory, destination: join(root, 'backup.relay'), password }),
      /store is in use/i,
    )
    const module = new URL('../dist/index.js', import.meta.url).href
    const child = `
      import { openRegistry } from ${JSON.stringify(module)}
      import assert from 'node:assert/strict'
      await assert.rejects(openRegistry(process.argv[1]), /store is in use/i)
    `
    await run(process.execPath, ['--input-type=module', '-e', child, directory], { timeout: 5000 })
  } finally {
    await Promise.all([registry.close(), registry.close()])
  }
  const reopened = await openRegistry(directory)
  try {
    assert.equal(reopened.writable, true)
  } finally {
    await reopened.close()
  }
})

test('all registry entry points reject a newer store schema without changing it', async (t) => {
  const { root, directory, key } = await fixture(t)
  const configPath = join(directory, 'registry.json')
  const config = JSON.parse(await readFile(configPath, 'utf8'))
  const future = JSON.stringify({ ...config, version: 2 })
  await writeFile(configPath, future)
  for (const open of [openRegistry, initRegistry, (path) => joinRegistry(path, key)]) {
    await assert.rejects(open(directory), /unsupported registry schema version 2/i)
  }
  await assert.rejects(
    backupRegistry({ directory, destination: join(root, 'future.relay'), password }),
    /unsupported registry schema version 2/i,
  )
  assert.equal(await readFile(configPath, 'utf8'), future)
  await writeFile(configPath, JSON.stringify(config))
  const reopened = await openRegistry(directory)
  await reopened.close()
})

test('reader and legacy publisher and reader stores recover with their original role', async (t) => {
  const { root, directory: publisher, key } = await fixture(t)
  const directory = join(root, 'reader')
  await (await joinRegistry(directory, key)).close()
  for (const [suffix, source, writable, legacy] of [
    ['reader', directory, false, false],
    ['legacy-reader', directory, false, true],
    ['legacy-publisher', publisher, true, true],
  ]) {
    const configPath = join(source, 'registry.json')
    const config = JSON.parse(await readFile(configPath, 'utf8'))
    const role = writable ? 'publisher' : 'reader'
    if (legacy) {
      delete config.role
      await writeFile(configPath, JSON.stringify(config))
    }
    const before = await snapshotStore(source)
    const archive = join(root, `${suffix}.relay`)
    await backupRegistry({ directory: source, destination: archive, password })
    assert.deepEqual(await snapshotStore(source), before)
    const destination = join(root, `${suffix}-restored`)
    await restoreRegistry({ archive, destination, password })
    const recovered = await openRegistry(destination)
    try {
      assert.equal(recovered.key, key)
      assert.equal(recovered.writable, writable)
      const persisted = await readFile(join(destination, 'registry.json'), 'utf8')
      assert.equal(JSON.parse(persisted).role, role)
    } finally {
      await recovered.close()
    }
  }
})

test('opening or backing up an existing config rejects missing registry storage', async (t) => {
  const { root, directory, key } = await fixture(t)
  await rm(join(directory, 'store'), { recursive: true })
  await assert.rejects(openRegistry(directory), /missing|invalid registry storage/i)
  await assert.rejects(joinRegistry(directory, key), /missing|invalid registry storage/i)
  await assert.rejects(
    backupRegistry({ directory, destination: join(root, 'missing.relay'), password }),
    /missing|invalid registry storage/i,
  )
  await assert.rejects(lstat(join(directory, 'store')), { code: 'ENOENT' })
})

test('backup and restore reject a publisher database after loss of its fresh WAL', async (t) => {
  for (const legacy of [false, true]) {
    const { root, directory } = await fixture(t)
    if (legacy) {
      const configPath = join(directory, 'registry.json')
      const config = JSON.parse(await readFile(configPath, 'utf8'))
      delete config.role
      await writeFile(configPath, JSON.stringify(config))
    }
    const database = join(directory, 'store', 'db')
    const logs = (await readdir(database)).filter((entry) => /^\d+\.log$/.test(entry))
    assert.equal(logs.length, 1, 'a fresh registry has a single WAL')
    await rm(join(database, logs[0]))

    // Assemble an authenticated archive from the damaged files independently of
    // backupRegistry so restore validates it even after backup starts rejecting it.
    async function* records(name) {
      const path = join(directory, name)
      const entry = await lstat(path)
      const header = Buffer.alloc(11 + name.length)
      header.writeUInt8(entry.isDirectory() ? 2 : 1, 0)
      header.writeUInt16BE(name.length, 1)
      header.writeBigUInt64BE(BigInt(entry.isDirectory() ? 0 : entry.size), 3)
      header.write(name, 11, 'ascii')
      yield header
      if (entry.isFile()) {
        const bytes = await readFile(path)
        for (let offset = 0; offset < bytes.length; offset += BACKUP_CHUNK_BYTES) {
          yield bytes.subarray(offset, offset + BACKUP_CHUNK_BYTES)
        }
      } else {
        for (const child of await readdir(path)) {
          if (child !== 'CORESTORE') yield* records(`${name}/${child}`)
        }
      }
    }
    async function* archiveRecords() {
      yield* records('registry.json')
      yield* records('store')
    }
    const archive = join(root, 'damaged.relay')
    await pipeline(encryptBackup(archiveRecords(), password), createWriteStream(archive))
    const destination = join(root, 'restored')
    const backupDestination = join(root, 'backup.relay')
    const damage = /missing registry core|registry publisher/i
    await Promise.all([
      assert.rejects(restoreRegistry({ archive, destination, password }), damage),
      assert.rejects(
        backupRegistry({ directory, destination: backupDestination, password }),
        damage,
      ),
    ])
    await assert.rejects(lstat(destination), { code: 'ENOENT' })
    await assert.rejects(lstat(backupDestination), { code: 'ENOENT' })
    await assert.rejects(openRegistry(directory), damage)
  }
})

test('orphan cleanup defaults to dry-run and keeps content referenced by manifests', async (t) => {
  const { root, directory, files, request, manifest, bytes } = await fixture(t)
  const orphan = 'a'.repeat(64)
  const alias = 'b'.repeat(64)
  const orphanAlias = 'd'.repeat(64)
  let registry = await openRegistry(directory)
  try {
    await registry.writeBlob(orphan, Readable.from([Buffer.from('orphan data')]))
    const entry = await registry.drive.entry(`/blobs/${manifest.sha256}`)
    await registry.drive.putEntry(`/blobs/${alias}`, { blob: entry.value.blob })
    const orphanEntry = await registry.drive.entry(`/blobs/${orphan}`)
    await registry.drive.putEntry(`/blobs/${orphanAlias}`, { blob: orphanEntry.value.blob })
  } finally {
    await registry.close()
  }
  const report = {
    orphanBlobs: [
      { sha256: orphan, size: 11 },
      { sha256: alias, size: bytes.length },
      { sha256: orphanAlias, size: 11 },
    ],
    orphanBytes: bytes.length + 22,
  }
  assert.deepEqual(await collectRegistryGarbage(directory), { ...report, dryRun: true })
  registry = await openRegistry(directory)
  try {
    assert.equal(await registry.drive.has(`/blobs/${orphan}`), true)
    assert.equal(await registry.drive.has(`/blobs/${manifest.sha256}`), true)
  } finally {
    await registry.close()
  }
  assert.deepEqual(await collectRegistryGarbage(directory, { dryRun: false }), {
    ...report,
    dryRun: false,
  })
  assert.deepEqual(await collectRegistryGarbage(directory), {
    dryRun: true,
    orphanBlobs: [],
    orphanBytes: 0,
  })
  registry = await openRegistry(directory)
  try {
    assert.equal(await registry.drive.exists(`/blobs/${orphan}`), false)
    assert.equal(await registry.drive.exists(`/blobs/${alias}`), false)
    assert.equal(await registry.drive.exists(`/blobs/${orphanAlias}`), false)
    const destination = join(root, 'download.bin')
    await fetchArtifact({ registry, files }, { ...request, destination })
    assert.deepEqual(await readFile(destination), bytes)
  } finally {
    await registry.close()
  }
})

test('storage estimates and budget checks can run while the registry is open', async (t) => {
  const root = await workspace(t)
  const directory = join(root, 'state')
  assert.equal((await inspectRegistryStorage(directory)).usedBytes, 0)
  const registry = await initRegistry(directory)
  try {
    const stats = await checkRegistryStorage(directory, { additionalBytes: 1 })
    assert.ok(stats.usedBytes > 0)
    assert.ok(stats.availableBytes > 0)
    await assert.rejects(
      checkRegistryStorage(directory, { additionalBytes: 1, maxBytes: 0 }),
      /budget exceeded/i,
    )
    await assert.rejects(
      checkRegistryStorage(directory, { additionalBytes: Number.MAX_SAFE_INTEGER }),
      /insufficient disk space/i,
    )
    await assert.rejects(
      checkRegistryStorage(directory, { additionalBytes: -1 }),
      /nonnegative integer/i,
    )
  } finally {
    await registry.close()
  }
})

test('orphan cleanup honours cancellation during its scan before deleting content', async (t) => {
  const root = await workspace(t)
  const directory = join(root, 'registry')
  const registry = await initRegistry(directory)
  const digest = 'e'.repeat(64)
  await registry.writeBlob(digest, Readable.from([Buffer.from('orphan')]))
  await registry.close()
  const controller = new AbortController()
  const check = controller.signal.throwIfAborted.bind(controller.signal)
  let checks = 0
  controller.signal.throwIfAborted = () => {
    if (++checks === 3) controller.abort(new Error('Cancelled cleanup'))
    check()
  }
  await assert.rejects(
    collectRegistryGarbage(directory, { dryRun: false, signal: controller.signal }),
    /Cancelled cleanup/,
  )
  const report = await collectRegistryGarbage(directory)
  assert.equal(report.orphanBlobs.length, 1)
})

test('cancellation after an orphan mutation cannot leave a dangling deduplication entry', {
  timeout: 5000,
}, async (t) => {
  const root = await workspace(t)
  const directory = join(root, 'registry')
  let registry = await initRegistry(directory)
  deferCleanup(t, () => registry.close())
  const digest = 'f'.repeat(64)
  const bytes = Buffer.from('republish after cancellation')
  await registry.writeBlob(digest, Readable.from([bytes]))
  await registry.close()
  const controller = new AbortController()
  const original = Hyperdrive.prototype.del
  Hyperdrive.prototype.del = async function (...args) {
    const result = await original.apply(this, args)
    controller.abort(new Error('Cancelled after first mutation'))
    return result
  }
  try {
    await assert.rejects(
      collectRegistryGarbage(directory, { dryRun: false, signal: controller.signal }),
      /Cancelled after first mutation/,
    )
  } finally {
    Hyperdrive.prototype.del = original
  }
  registry = await openRegistry(directory)
  await registry.writeBlob(digest, Readable.from([bytes]))
  const chunks = []
  for await (const chunk of registry.readBlob(digest)) chunks.push(chunk)
  assert.deepEqual(Buffer.concat(chunks), bytes)
})
