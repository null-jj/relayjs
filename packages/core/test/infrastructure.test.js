import assert from 'node:assert/strict'
import { mkdtemp, readFile, rename, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import createTestnet from '@hyperswarm/testnet'
import { initRegistry, joinRegistry, openRegistry } from '@relayjs/core'
import { Writable as StreamxWritable } from 'streamx'
import { deferCleanup } from '../../../test/helpers/cleanup.js'

async function stateDirectory(t, prefix = 'pear-registry-') {
  const directory = await mkdtemp(join(tmpdir(), prefix))
  deferCleanup(t, () => rm(directory, { recursive: true, force: true }))
  return directory
}

function link(left, right) {
  const outgoing = left.store.replicate(true)
  const incoming = right.store.replicate(false)
  outgoing.pipe(incoming).pipe(outgoing)
  return () => {
    outgoing.destroy()
    incoming.destroy()
  }
}

async function streamText(stream) {
  let text = ''
  for await (const chunk of stream) text += chunk
  return text
}

function within(promise, milliseconds = 5_000) {
  let timer
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out after ${milliseconds}ms`)), milliseconds)
    }),
  ]).finally(() => clearTimeout(timer))
}

async function eventually(predicate, milliseconds = 5_000) {
  const started = Date.now()
  while (Date.now() - started < milliseconds) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(`Condition was not met after ${milliseconds}ms`)
}

test('persists registry identity and trusted peers with restrictive config permissions', async (t) => {
  const directory = await stateDirectory(t)
  const registry = await initRegistry(directory)
  deferCleanup(t, () => registry.close())
  const identity = registry.identity
  const peer = 'a'.repeat(64)

  await registry.trust(peer)
  await registry.close()

  const reopened = await openRegistry(directory)
  deferCleanup(t, () => reopened.close())
  assert.equal(reopened.identity, identity)
  assert.deepEqual(reopened.trustedPeers(), [peer])
  await reopened.untrust(peer)
  await reopened.close()

  const config = JSON.parse(await readFile(join(directory, 'registry.json'), 'utf8'))
  assert.deepEqual(config.trustedPeers, [])
  if (process.platform !== 'win32') {
    assert.equal((await stat(directory)).mode & 0o777, 0o700)
    assert.equal((await stat(join(directory, 'registry.json'))).mode & 0o777, 0o600)
  }
  await assert.rejects(initRegistry(directory), /already initialized/)
})

test('trust retries a settled connection unless trust is revoked or the registry closes', async (t) => {
  for (const action of ['retry', 'untrust', 'close']) {
    const registry = await initRegistry(await stateDirectory(t, `pear-trust-${action}-`))
    deferCleanup(t, () => registry.close())
    const peer = 'a'.repeat(64)
    const attempts = []
    let settle
    const pending = new Promise((resolve) => {
      settle = resolve
    })
    registry._swarm = {
      peers: new Map(),
      connections: new Set(),
      joinPeer: (key) => attempts.push(key.toString('hex')),
      leavePeer() {},
      flush: () => pending,
      async destroy() {},
    }
    await registry.trust(peer)
    assert.deepEqual(attempts, [peer])
    if (action === 'untrust') await registry.untrust(peer)
    if (action === 'close') await registry.close()
    settle()
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(attempts, action === 'retry' ? [peer, peer] : [peer])
  }
})

test('replicates blobs and manifests through exposed Corestore transports after the original publisher closes', async (t) => {
  const publisherDirectory = await stateDirectory(t, 'pear-publisher-')
  const replicaDirectory = await stateDirectory(t, 'pear-replica-')
  const downloaderDirectory = await stateDirectory(t, 'pear-downloader-')
  const blob = 'artifact payload '.repeat(4096)
  const digest = 'b'.repeat(64)

  const publisher = await initRegistry(publisherDirectory)
  deferCleanup(t, () => publisher.close())
  const replica = await joinRegistry(replicaDirectory, publisher.key)
  deferCleanup(t, () => replica.close())

  await publisher.writeBlob(digest, Readable.from([blob]))
  await publisher.writeManifest('demo', '1.0.0', { name: 'demo', version: '1.0.0', sha256: digest })

  const unlinkPublisher = link(publisher, replica)
  deferCleanup(t, unlinkPublisher)
  await replica.drive.update({ wait: true })
  await replica.connect({ bootstrap: [] })
  assert.deepEqual(await replica.readManifest('demo', '1.0.0'), {
    name: 'demo',
    version: '1.0.0',
    sha256: digest,
  })
  assert.equal(await streamText(replica.readBlob(digest)), blob)

  await publisher.close()
  const downloader = await joinRegistry(downloaderDirectory, replica.key)
  deferCleanup(t, () => downloader.close())
  const unlinkReplica = link(replica, downloader)
  deferCleanup(t, unlinkReplica)
  await downloader.drive.update({ wait: true })
  await downloader.connect({ bootstrap: [] })

  assert.deepEqual(await downloader.listManifests(), [
    { name: 'demo', version: '1.0.0', sha256: digest },
  ])
  assert.equal(await streamText(downloader.readBlob(digest)), blob)
})

test('Hyperswarm requires mutual trust before it replicates and untrust disconnects a live peer', {
  timeout: 15_000,
}, async (t) => {
  const directory = await stateDirectory(t, 'pear-swarm-')
  const network = await createTestnet(3)
  deferCleanup(t, () => network.destroy())
  const publisher = await initRegistry(join(directory, 'publisher'))
  deferCleanup(t, () => publisher.close())
  const reader = await joinRegistry(join(directory, 'reader'), publisher.key)
  deferCleanup(t, () => reader.close())
  assert.deepEqual(reader.connectionDiagnostics(), {
    status: 'offline',
    discoveryComplete: false,
    connectedPeers: [],
  })

  await publisher.writeManifest('private', '1', { name: 'private', version: '1' })
  // Publisher's inbound firewall permits this peer, but the reader does not
  // trust the publisher. Its outbound handler must therefore destroy the
  // connection before Corestore replication starts.
  await publisher.trust(reader.identity)
  await publisher.connect({ bootstrap: network.bootstrap })
  await reader.connect({ bootstrap: network.bootstrap })
  publisher._swarm.joinPeer(Buffer.from(reader.identity, 'hex'))
  reader._swarm.joinPeer(Buffer.from(publisher.identity, 'hex'))
  await eventually(() => reader._swarm.stats.bannedPeers > 0)
  // Reader's server firewall rejected the publisher; no data reaches the
  // reader before it also grants trust.
  assert.equal(reader._swarm.peers.get(publisher.identity)?.banned, true)
  assert.equal(reader.drive.core.length, 0)

  await reader.trust(publisher.identity)
  await within(reader.sync())
  assert.deepEqual(await reader.readManifest('private', '1'), { name: 'private', version: '1' })
  assert.ok(publisher._swarm.connections.size > 0)
  assert.ok(reader._swarm.connections.size > 0)
  await eventually(() => reader.connectionDiagnostics().discoveryComplete)
  assert.deepEqual(reader.connectionDiagnostics(), {
    status: 'connected',
    discoveryComplete: true,
    connectedPeers: [publisher.identity],
  })

  const config = join(reader.state, 'registry.json')
  const movedConfig = join(reader.state, 'registry.saved')
  await rename(config, movedConfig)
  try {
    await assert.rejects(reader.untrust(publisher.identity), /trust removal could not be saved/)
    await eventually(
      () => reader._swarm.connections.size === 0 && publisher._swarm.connections.size === 0,
    )
  } finally {
    await rename(movedConfig, config)
  }
  await reader.untrust(publisher.identity)
  assert.equal(reader._swarm.connections.size, 0)
  assert.equal(publisher._swarm.connections.size, 0)
  assert.deepEqual(reader.connectionDiagnostics().connectedPeers, [])
  await reader.close()
  const reopened = await openRegistry(join(directory, 'reader'))
  deferCleanup(t, () => reopened.close())
  assert.deepEqual(reopened.trustedPeers(), [])
})

test('Node stream adapters reject Hyperdrive write errors and premature closes', async (t) => {
  const registry = await initRegistry(await stateDirectory(t, 'pear-stream-errors-'))
  deferCleanup(t, () => registry.close())
  const original = registry.drive.createWriteStream.bind(registry.drive)
  deferCleanup(t, () => {
    registry.drive.createWriteStream = original
  })

  const diskFull = new Error('ENOSPC')
  registry.drive.createWriteStream = () =>
    new StreamxWritable({
      write(_data, callback) {
        callback(diskFull)
      },
    })
  await assert.rejects(registry.writeBlob('c'.repeat(64), Readable.from(['data'])), /ENOSPC/)

  registry.drive.createWriteStream = () =>
    new StreamxWritable({
      write(_data, callback) {
        this.destroy()
        callback(null)
      },
    })
  await assert.rejects(
    registry.writeBlob('d'.repeat(64), Readable.from(['data'])),
    /closed before finishing/,
  )
})
