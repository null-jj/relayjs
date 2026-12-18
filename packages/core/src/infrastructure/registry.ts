import type { KeyPair } from 'hypercore-crypto'
import type { Bootstrap } from 'hyperswarm'
import type { Readable as StreamxReadable, Writable as StreamxWritable } from 'streamx'
import type { RegistryPort } from '../application/ports.js'
import type { ArtifactManifest } from '../domain/artifact.js'

interface RegistryConfig {
  version: typeof REGISTRY_SCHEMA_VERSION
  registryKey: string
  identity: { publicKey: string; secretKey: string }
  trustedPeers: string[]
}

interface RegistryOptions {
  state: string
  store: Corestore
  drive: Hyperdrive
  identity: KeyPair
  trustedPeers: string[]
  lock: StoreLock
}

import { lstat, open, readFile, rename, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Readable, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import Corestore from 'corestore'
import crypto from 'hypercore-crypto'
import Hyperdrive from 'hyperdrive'
import Hyperswarm from 'hyperswarm'
import type { StoreLock } from './state.js'
import {
  acquireStoreLock,
  CONFIG_FILE,
  isMissing,
  REGISTRY_SCHEMA_VERSION,
  STORE_DIRECTORY,
} from './state.js'

const MAX_MANIFEST_BYTES = 1024 * 1024

export interface ConnectionDiagnostics {
  status: 'offline' | 'discovering' | 'waiting' | 'connected'
  discoveryComplete: boolean
  connectedPeers: string[]
}

export function initRegistry(directory: string) {
  return loadRegistry(directory, 'init')
}

export function joinRegistry(directory: string, registryKey: string) {
  return loadRegistry(directory, 'join', registryKey)
}

export function openRegistry(directory: string) {
  return loadRegistry(directory, 'open')
}

async function loadRegistry(
  directory: string,
  mode: 'init' | 'join' | 'open',
  registryKey?: string,
) {
  if (mode === 'open' && !(await readConfigIfPresent(join(resolve(directory), CONFIG_FILE))))
    throw missingRegistry(resolve(directory))
  const key = mode === 'join' ? hexKey(registryKey, 'registry key') : undefined
  const lock = await acquireStoreLock(directory, { create: true })
  let registry: Registry | undefined
  try {
    const configPath = join(lock.state, CONFIG_FILE)
    const config = await readConfigIfPresent(configPath)
    if (mode === 'init' && config) {
      throw new Error('Registry is already initialized in this state directory')
    }
    if (mode === 'open' && !config) {
      throw missingRegistry(lock.state)
    }
    if (key && config && config.registryKey !== key.toString('hex')) {
      throw new Error('State directory belongs to a different registry')
    }

    registry = await createRegistry(
      lock,
      config ? identityFromConfig(config) : crypto.keyPair(),
      config ? hexKey(config.registryKey, 'registry key') : key,
      config?.trustedPeers,
    )
    if (!config) await writeNewConfig(configPath, configFor(registry))
    return registry
  } catch (error) {
    if (registry) await registry.close().catch(() => {})
    else await lock.release()
    throw error
  }
}

function missingRegistry(state: string): Error {
  return new Error(
    `No registry initialized at ${state}.\n` +
      'Run "pnpm run relay init" to create one, or "pnpm run relay join REGISTRY_KEY" to join an existing registry.\n' +
      'If you use --store, pass the same directory to setup and subsequent commands.',
  )
}

async function createRegistry(
  lock: StoreLock,
  identity: KeyPair,
  key?: Buffer,
  trustedPeers: string[] = [],
) {
  const { state } = lock
  const storage = join(state, STORE_DIRECTORY)
  try {
    if (!(await lstat(storage)).isDirectory()) throw new Error('Invalid registry storage directory')
  } catch (error) {
    if (!isMissing(error)) throw error
  }
  const store = new Corestore(storage)
  let drive: Hyperdrive | undefined

  try {
    drive = new Hyperdrive(store, key)
    await drive.ready()
    return new Registry({ state, store, drive, identity, trustedPeers, lock })
  } catch (error) {
    await drive?.close().catch(() => {})
    await store.close().catch(() => {})
    throw error
  }
}

export class Registry implements RegistryPort {
  readonly state: string
  readonly store: Corestore
  readonly drive: Hyperdrive
  readonly _identity: KeyPair
  readonly key: string
  readonly identity: string
  readonly writable: boolean
  readonly _configPath: string
  readonly _trusted: Set<string>
  _swarm: Hyperswarm | null
  _doneFindingPeer: (() => void) | null
  _initialDiscoveryDone: boolean
  _authenticatedPeer: boolean
  _closed: boolean
  readonly #lock: StoreLock
  #closing: Promise<void> | undefined
  #configWrite: Promise<void> = Promise.resolve()

  constructor({ state, store, drive, identity, trustedPeers, lock }: RegistryOptions) {
    this.state = state
    this.store = store
    this.drive = drive
    this._identity = identity
    this.key = drive.key.toString('hex')
    this.identity = identity.publicKey.toString('hex')
    this.writable = drive.writable
    this._configPath = join(state, CONFIG_FILE)
    this._trusted = new Set(trustedPeers)
    this._swarm = null
    this._doneFindingPeer = null
    this._initialDiscoveryDone = false
    this._authenticatedPeer = false
    this._closed = false
    this.#lock = lock
  }

  async readManifest(name: string, version: string): Promise<unknown> {
    const path = manifestPath(name, version)
    const wait = Boolean(this._swarm && !this.writable)
    const entry = await this.drive.entry(path, { wait })
    if (!entry) return null
    if (entry.value.blob && entry.value.blob.byteLength > MAX_MANIFEST_BYTES) {
      throw new Error('Manifest exceeds the maximum allowed size')
    }
    const data = await this.drive.get(path, { wait })
    if (!data) return null
    if (data.byteLength > MAX_MANIFEST_BYTES)
      throw new Error('Manifest exceeds the maximum allowed size')
    const manifest: unknown = JSON.parse(data.toString('utf8'))
    if (!manifest || Array.isArray(manifest) || typeof manifest !== 'object') {
      throw new Error('Invalid manifest')
    }
    return manifest
  }

  async writeManifest(name: string, version: string, manifest: ArtifactManifest) {
    this._assertWritable()
    const path = manifestPath(name, version)
    if (!manifest || Array.isArray(manifest) || typeof manifest !== 'object') {
      throw new TypeError('Manifest must be an object')
    }
    const data = Buffer.from(JSON.stringify(manifest))
    if (data.byteLength > MAX_MANIFEST_BYTES)
      throw new Error('Manifest exceeds the maximum allowed size')
    await this.drive.put(path, data)
  }

  async writeBlob(id: string, readable: Readable) {
    this._assertWritable()
    const destination = this.drive.createWriteStream(blobPath(id), { dedup: true })
    // Hyperdrive exposes streamx streams. Adapt them before handing the stream
    // to Node's pipeline; passing a streamx Writable directly to pipeline can
    // crash Node in some supported dependency combinations.
    await pipeline(readable, asNodeWritable(destination))
  }

  readBlob(id: string) {
    return asNodeReadable(this.drive.createReadStream(blobPath(id), { wait: true }))
  }

  async listManifests(): Promise<unknown[]> {
    const manifests = []
    const wait = Boolean(this._swarm && !this.writable)
    for await (const entry of this.drive.list('/artifacts', { recursive: true, wait })) {
      const match = /^\/artifacts\/([^/]+)\/([^/]+)\.json$/.exec(entry.key)
      if (match) {
        const manifest = await this.readManifest(match[1], match[2])
        if (manifest) manifests.push(manifest)
      }
    }
    return manifests
  }

  async trust(peerHex: string) {
    this._assertOpen()
    const peer = hexKey(peerHex, 'peer identity').toString('hex')
    this._trusted.add(peer)
    await this._saveTrust()
    // A previous firewall rejection leaves a Hyperswarm PeerInfo banned. Make
    // an explicit trust effective immediately, including in a long-running
    // seed process, and ask the swarm to reconnect to the newly trusted peer.
    const peerInfo = this._swarm?.peers.get(peer)
    peerInfo?.ban(false)
    if (this._swarm) {
      const swarm = this._swarm
      const key = Buffer.from(peer, 'hex')
      swarm.joinPeer(key)
      // An earlier rejected attempt can still own this peer's connection slot.
      void swarm
        .flush()
        .then(() => {
          if (!this._closed && this._swarm === swarm && this._trusted.has(peer)) swarm.joinPeer(key)
        })
        .catch(() => {})
    }
  }

  async untrust(peerHex: string) {
    this._assertOpen()
    const peer = hexKey(peerHex, 'peer identity').toString('hex')
    this._trusted.delete(peer)
    this._swarm?.leavePeer(Buffer.from(peer, 'hex'))
    for (const connection of this._swarm?.connections || []) {
      if (connection.remotePublicKey?.toString('hex') === peer) connection.destroy()
    }
    try {
      await this._saveTrust()
    } catch (cause) {
      throw new Error(
        'Peer blocked for this session, but trust removal could not be saved. Retry before restarting RelayJS.',
        { cause },
      )
    }
  }

  trustedPeers() {
    return [...this._trusted].sort()
  }

  connectionDiagnostics(): ConnectionDiagnostics {
    const peers = new Set<string>()
    for (const connection of this._swarm?.connections ?? []) {
      const peer = connection.remotePublicKey.toString('hex')
      if (this._trusted.has(peer)) peers.add(peer)
    }
    let status: ConnectionDiagnostics['status'] = 'offline'
    if (this._swarm) {
      if (peers.size) status = 'connected'
      else status = this._initialDiscoveryDone ? 'waiting' : 'discovering'
    }
    return {
      status,
      discoveryComplete: Boolean(this._swarm && this._initialDiscoveryDone),
      connectedPeers: [...peers].sort(),
    }
  }

  async connect({ bootstrap }: { bootstrap?: Bootstrap } = {}) {
    this._assertOpen()
    if (this._swarm) return this._swarm

    const swarm = new Hyperswarm({
      keyPair: this._identity,
      bootstrap,
      firewall: (remotePublicKey) => !this._trusted.has(remotePublicKey.toString('hex')),
    })
    swarm.on('connection', (connection) => {
      // Hyperswarm's firewall protects server connections. Repeat the allowlist
      // check here so outgoing connections cannot replicate before authorization.
      if (!this._trusted.has(connection.remotePublicKey.toString('hex'))) {
        connection.destroy()
        return
      }
      this.store.replicate(connection)
      this._authenticatedPeer = true
      this._releaseFindingPeer()
    })
    swarm.on('error', () => {})
    // Keep Hypercore's update request open until an authenticated connection
    // has a replication peer. A fresh reader can otherwise call sync before
    // discovery completes and incorrectly treat an empty local cache as a
    // registry miss.
    const core = this.drive.core
    const onPeer = () => this._releaseFindingPeer()
    core.on('peer-add', onPeer)
    const done = core.findingPeers()
    this._doneFindingPeer = () => {
      core.removeListener('peer-add', onPeer)
      done()
    }
    swarm.join(this.drive.discoveryKey, { server: true, client: true })
    this._swarm = swarm
    swarm.flush().then(
      () => {
        this._initialDiscoveryDone = true
        this._releaseFindingPeer()
      },
      () => {
        // Keep the update pending for an authenticated peer if DHT discovery
        // fails. The caller's timeout and close() own cancellation.
      },
    )
    return swarm
  }

  async sync() {
    this._assertOpen()
    // A caller that has connected is explicitly requesting a fresh view. Let
    // Hypercore wait for the first authenticated replication peer; the CLI
    // owns the deadline and closes us to cancel that wait.
    const wait = Boolean(this._swarm)
    await this.drive.update({ wait })
    return this.drive.version
  }

  close() {
    this.#closing ??= this.#close()
    return this.#closing
  }

  async #close() {
    this._closed = true
    const swarm = this._swarm
    this._swarm = null
    this._doneFindingPeer?.()
    this._doneFindingPeer = null
    if (swarm) await swarm.destroy().catch(() => {})
    await this.drive.close().catch(() => {})
    await this.#configWrite.catch(() => {})
    try {
      await this.store.close()
    } catch (cause) {
      throw new Error(
        'Registry storage could not close safely. Restart RelayJS before using the store.',
        { cause },
      )
    }
    await this.#lock.release()
  }

  _saveTrust() {
    this.#configWrite = this.#configWrite
      .catch(() => {})
      .then(async () => {
        const config = await readConfig(this._configPath)
        config.trustedPeers = this.trustedPeers()
        await writeConfig(this._configPath, config)
      })
    return this.#configWrite
  }

  _assertWritable() {
    this._assertOpen()
    if (!this.writable) throw new Error('Registry is read-only')
  }

  _assertOpen() {
    if (this._closed) throw new Error('Registry is closed')
  }

  _releaseFindingPeer() {
    if (
      !this._initialDiscoveryDone ||
      !this._authenticatedPeer ||
      this.drive.core.peers.length === 0
    )
      return
    this._doneFindingPeer?.()
    this._doneFindingPeer = null
  }
}

function configFor(registry: Registry): RegistryConfig {
  return {
    version: REGISTRY_SCHEMA_VERSION,
    registryKey: registry.key,
    identity: {
      publicKey: registry._identity.publicKey.toString('hex'),
      secretKey: registry._identity.secretKey.toString('hex'),
    },
    trustedPeers: [],
  }
}

function identityFromConfig(config: RegistryConfig) {
  const publicKey = hexKey(config?.identity?.publicKey, 'identity public key')
  const secretKey = Buffer.from(config?.identity?.secretKey || '', 'hex')
  if (secretKey.length !== 64) throw new Error('Invalid identity secret key in registry config')
  return { publicKey, secretKey }
}

async function readConfigIfPresent(path: string) {
  try {
    return await readConfig(path)
  } catch (error) {
    if (isMissing(error)) return null
    throw error
  }
}

export async function readConfig(path: string): Promise<RegistryConfig> {
  const data = await readFile(path, 'utf8')
  let input: unknown
  try {
    input = JSON.parse(data)
  } catch {
    throw new Error('Invalid registry config')
  }
  if (!input || typeof input !== 'object') throw new Error('Invalid registry config')
  const config = input as Record<string, unknown>
  if (typeof config.version === 'number' && config.version > REGISTRY_SCHEMA_VERSION) {
    throw new Error(`Unsupported registry schema version ${config.version}; update RelayJS`)
  }
  if (
    config.version !== REGISTRY_SCHEMA_VERSION ||
    !Array.isArray(config.trustedPeers) ||
    !config.identity ||
    typeof config.identity !== 'object'
  ) {
    throw new Error('Invalid registry config')
  }
  const identity = config.identity as Record<string, unknown>
  const registryKey = hexKey(config.registryKey, 'registry key').toString('hex')
  const publicKey = hexKey(identity.publicKey, 'identity public key').toString('hex')
  if (typeof identity.secretKey !== 'string' || !/^[a-fA-F0-9]{128}$/.test(identity.secretKey)) {
    throw new Error('Invalid identity secret key in registry config')
  }
  const trustedPeers = config.trustedPeers.map((peer) =>
    hexKey(peer, 'trusted peer identity').toString('hex'),
  )
  return {
    version: REGISTRY_SCHEMA_VERSION,
    registryKey,
    identity: { publicKey, secretKey: identity.secretKey },
    trustedPeers,
  }
}

async function writeNewConfig(path: string, config: RegistryConfig) {
  const handle = await open(path, 'wx', 0o600)
  try {
    await handle.writeFile(JSON.stringify(config, null, 2) + '\n', 'utf8')
    await handle.chmod(0o600)
  } finally {
    await handle.close()
  }
}

async function writeConfig(path: string, config: RegistryConfig) {
  const temporary = `${path}.${process.pid}.${crypto.randomBytes(8).toString('hex')}.tmp`
  const handle = await open(temporary, 'wx', 0o600)
  try {
    try {
      await handle.writeFile(JSON.stringify(config, null, 2) + '\n', 'utf8')
      await handle.chmod(0o600)
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(temporary, path)
  } finally {
    await rm(temporary, { force: true })
  }
}

function manifestPath(name: string, version: string) {
  return `/artifacts/${pathPart(name, 'artifact name')}/${pathPart(version, 'artifact version')}.json`
}

function blobPath(id: string) {
  return `/blobs/${hexDigest(id)}`
}

function pathPart(value: unknown, label: string) {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.includes('/') ||
    value.includes('\\') ||
    value.includes('\0') ||
    value === '.' ||
    value === '..'
  ) {
    throw new TypeError(`Invalid ${label}`)
  }
  return value
}

function hexDigest(value: unknown) {
  if (typeof value !== 'string' || !/^[a-fA-F0-9]{64}$/.test(value))
    throw new TypeError('Invalid blob id')
  return value.toLowerCase()
}

function hexKey(value: unknown, label: string) {
  if (typeof value !== 'string' || !/^[a-fA-F0-9]{64}$/.test(value))
    throw new TypeError(`Invalid ${label}`)
  return Buffer.from(value, 'hex')
}

function asNodeWritable(stream: StreamxWritable) {
  let output: Writable
  let finished = false
  const fail = (error: Error) => {
    if (!output.destroyed) output.destroy(error)
  }
  output = new Writable({
    write(chunk, _encoding, callback) {
      if (stream.write(chunk)) return callback()
      stream.once('drain', callback)
    },
    final(callback) {
      const done = (error?: Error | null) => {
        stream.removeListener('finish', done)
        finished = !error
        callback(error)
      }
      stream.once('finish', done)
      stream.end(undefined)
    },
    destroy(error, callback) {
      stream.destroy(error ?? undefined)
      callback(error)
    },
  })
  stream.on('error', fail)
  stream.on('close', () => {
    if (!finished && !output.destroyed)
      fail(new Error('Hyperdrive blob stream closed before finishing'))
  })
  return output
}

function asNodeReadable(stream: StreamxReadable) {
  let ended = false
  const output = new Readable({
    read() {
      stream.resume()
    },
    destroy(error, callback) {
      stream.destroy(error ?? undefined)
      callback(error)
    },
  })
  stream.on('data', (chunk) => {
    if (!output.push(chunk)) stream.pause()
  })
  stream.on('end', () => {
    ended = true
    output.push(null)
  })
  stream.on('error', (error) => output.destroy(error))
  stream.on('close', () => {
    if (!ended && !output.destroyed)
      output.destroy(new Error('Hyperdrive blob stream closed before ending'))
  })
  return output
}
