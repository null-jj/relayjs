import { randomBytes } from 'node:crypto'
import { realpath, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { ArtifactManifest, Registry } from '@relayjs/core'
import {
  backupRegistry,
  checkRegistryStorage,
  collectRegistryGarbage,
  fetchArtifact,
  initRegistry,
  inspectRegistryStorage,
  joinRegistry,
  listArtifacts,
  mirrorArtifact,
  openRegistry,
  publishArtifact,
  restoreRegistry,
  validateManifest,
} from '@relayjs/core'
import { type DialogProvider, nativeDialog } from './dialogs.js'
import type { DesktopEvent, DesktopRequest } from './protocol.js'
import { offset, parseRequest } from './protocol.js'
import {
  type DesktopState,
  defaultState,
  type HistoryEntry,
  lockDesktopState,
  readState,
  validatePreferences,
  writeState,
} from './state.js'
import { transferFiles } from './transfers.js'

export type { DesktopEvent, DesktopRequest } from './protocol.js'

export interface DesktopUpdater {
  check(options: {
    signal: AbortSignal
  }): Promise<{ available: false } | { available: true; version: string }>
  stage(options: { signal: AbortSignal }): Promise<{ version: string; archivePath: string }>
}
type Emit = (event: DesktopEvent) => void

function trustStoreKey(registry: Registry): string {
  return JSON.stringify([registry.state, registry.identity])
}

export class DesktopSession {
  private registry: Registry | undefined
  private store = ''
  private seeding = false
  private readonly pendingRevocations = new Map<string, Set<string>>()
  private restored = false
  private closed = false
  private tail: Promise<void> = Promise.resolve()
  private readonly directory: string
  private releaseState: (() => Promise<void>) | undefined
  private readonly applicationDirectories: readonly string[]
  private state: DesktopState = defaultState()
  private readonly dialog: DialogProvider
  private readonly updater: DesktopUpdater | undefined
  private readonly bootstrap: Parameters<Registry['connect']>[0]
  private readonly timeoutMs: number | undefined
  constructor({
    stateDirectory,
    bootstrap,
    timeoutMs,
    dialog = nativeDialog,
    updater,
    applicationDirectory,
    protectedApplicationDirectories = [],
  }: {
    stateDirectory: string
    bootstrap?: NonNullable<Parameters<Registry['connect']>[0]>['bootstrap']
    timeoutMs?: number
    dialog?: DialogProvider
    updater?: DesktopUpdater
    applicationDirectory?: string
    protectedApplicationDirectories?: readonly string[]
  }) {
    this.applicationDirectories = [
      ...protectedApplicationDirectories,
      ...(applicationDirectory ? [applicationDirectory] : []),
    ].map((directory) => resolve(directory))
    this.dialog = dialog
    this.updater = updater
    this.directory = resolve(stateDirectory)
    this.bootstrap = { bootstrap }
    this.timeoutMs = timeoutMs
  }
  execute(input: DesktopRequest, emit: Emit, signal?: AbortSignal): Promise<void> {
    const task = this.tail.then(async () => {
      signal?.throwIfAborted()
      if (this.closed) throw new Error('Desktop session is closed')
      let request = parseRequest(input)
      const controller = new AbortController()
      const abort = () => controller.abort(signal?.reason ?? new Error('Operation cancelled'))
      signal?.addEventListener('abort', abort, { once: true })
      if (signal?.aborted) abort()
      const transfer = [
        'publish',
        'fetch',
        'mirror',
        'retry',
        'backup',
        'restore',
        'update_stage',
        'cleanup',
        'cleanup_preview',
      ].includes(request.operation)
      const deadline = this.timeoutMs ?? (transfer ? 30 * 60_000 : 30_000)
      const timer = setTimeout(
        () => controller.abort(new Error('Operation timed out; check peer trust and connectivity')),
        deadline,
      )
      let interrupted: Promise<void> | undefined
      const cancel = () => {
        interrupted = this.registry?.close()
      }
      controller.signal.addEventListener('abort', cancel, { once: true })
      let history: HistoryEntry | undefined
      try {
        controller.signal.throwIfAborted()
        await this.restore(request)
        if (request.operation === 'retry') {
          const previous = this.state.history.find((entry) => entry.id === request.taskId)
          if (!previous || previous.status === 'completed' || previous.status === 'running')
            throw new Error('Select a failed or interrupted transfer to retry')
          if (
            !this.registry ||
            previous.request.store !== this.store ||
            previous.registryKey !== this.registry.key
          )
            throw new Error('Open the original transfer registry before retrying')
          request = parseRequest(previous.request)
        }
        const pathFields: ('store' | 'source' | 'destination')[] = [
          'create',
          'join',
          'open',
          'restore',
          'publish',
          'fetch',
          'mirror',
        ].includes(request.operation)
          ? ['store']
          : []
        if (request.operation === 'publish') pathFields.push('source')
        if (request.operation === 'fetch') pathFields.push('destination')
        for (const field of pathFields) {
          if (request[field] && !isAbsolute(request[field]))
            throw new Error(`Enter an absolute ${field} path`)
        }
        if (['publish', 'fetch', 'mirror'].includes(request.operation)) {
          const operation = request.operation
          if (operation !== 'publish' && operation !== 'fetch' && operation !== 'mirror')
            throw new Error('Invalid transfer')
          if (!this.registry) throw new Error('Create, Join, or Open a registry first')
          if (request.store && resolve(request.store) !== this.store)
            throw new Error('Open this store before running an operation')
          history = {
            id: randomBytes(8).toString('hex'),
            registryKey: this.registry.key,
            operation,
            status: 'running',
            started: new Date().toISOString(),
            message: 'In progress',
            request: { ...request, store: this.store },
          }
          this.state.history = [...this.state.history.slice(-99), history]
          await writeState(this.directory, this.state)
        }
        await this.run(request, emit, controller.signal)
        controller.signal.throwIfAborted()
        if (history) {
          history.status = 'completed'
          history.message = 'Completed'
          await writeState(this.directory, this.state)
        }
        emit({ kind: 'done', message: 'Ready' })
      } catch (error) {
        if (history) {
          history.status = controller.signal.aborted ? 'interrupted' : 'failed'
          history.message = controller.signal.aborted
            ? 'Cancelled or timed out; inspect the destination before retrying.'
            : 'Transfer failed; inspect the destination before retrying.'
          // Preserve the original failure and finish cancellation even if the disk is full.
          await writeState(this.directory, this.state).catch(() => {})
        }
        if (controller.signal.aborted) {
          await interrupted
          await this.registry?.close()
          const restartSeed = this.seeding
          this.registry = undefined
          this.seeding = false
          // Closing Hypercore releases pending reads; reopen only after the
          // interrupted operation settled so the next request cannot race it.
          if (this.store) this.registry = await openRegistry(this.store).catch(() => undefined)
          if (
            restartSeed &&
            this.registry &&
            !this.closed &&
            !this.pendingRevocations.has(trustStoreKey(this.registry))
          ) {
            await this.connect(this.registry)
            this.seeding = true
          }
          throw controller.signal.reason
        }
        throw error
      } finally {
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
        controller.signal.removeEventListener('abort', cancel)
      }
    })
    this.tail = task.catch(() => {})
    return task
  }
  private async restore(request: DesktopRequest) {
    if (this.restored) return
    this.releaseState ??= await lockDesktopState(this.directory)
    this.state = await readState(this.directory)
    if (request.store && ['create', 'join', 'open'].includes(request.operation)) {
      if (!isAbsolute(request.store)) throw new Error('Enter an absolute store path')
      await this.safeWritePath(request.store)
      this.restored = true
      return
    }
    if (this.state.store && !isAbsolute(this.state.store))
      throw new Error('Saved registry path must be absolute; preserve desktop.json before recovery')
    if (this.state.store) await this.safeWritePath(this.state.store)
    this.store = this.state.store ? resolve(this.state.store) : ''
    await writeState(this.directory, this.state)
    this.restored = true
    if (this.store) this.registry = await openRegistry(this.store)
  }
  private async save(store: string) {
    const next = { ...this.state, store }
    await writeState(this.directory, next)
    this.state = next
  }
  private async select(request: DesktopRequest) {
    const store = resolve(request.store || this.store || join(this.directory, 'registry'))
    await this.safeWritePath(store)
    if (this.registry && store === this.store) {
      if (request.operation === 'create')
        throw new Error('Registry is already initialized; use Open')
      if (request.operation === 'join' && request.registryKey.toLowerCase() !== this.registry.key)
        throw new Error('Store belongs to another registry; choose a new store')
      return
    }
    const candidate =
      request.operation === 'create'
        ? await initRegistry(store)
        : request.operation === 'join'
          ? await joinRegistry(store, request.registryKey)
          : await openRegistry(store)
    try {
      await this.save(store)
    } catch (error) {
      await candidate.close()
      throw error
    }
    await this.registry?.close()
    this.registry = candidate
    this.store = store
    this.seeding = false
  }
  private async connect(registry: Registry) {
    if (this.pendingRevocations.has(trustStoreKey(registry)))
      throw new Error('Retry removing peer trust before sharing this registry again')
    const bootstrap = this.state.bootstrap
      ? this.state.bootstrap.split(',').map((host) => host.trim())
      : this.bootstrap?.bootstrap
    const swarm = await registry.connect({ bootstrap })
    // Known trusted identities can connect directly while topic discovery is
    // still announcing, including after a temporary reader is reopened.
    for (const peer of registry.trustedPeers()) swarm.joinPeer(Buffer.from(peer, 'hex'))
  }
  private clearSavedRevocations(registry: Registry) {
    const key = trustStoreKey(registry)
    const pending = this.pendingRevocations.get(key)
    if (!pending) return
    const trusted = new Set(registry.trustedPeers())
    for (const peer of pending) {
      if (!trusted.has(peer)) pending.delete(peer)
    }
    if (pending.size === 0) this.pendingRevocations.delete(key)
  }
  private async withConnection(
    registry: Registry,
    signal: AbortSignal,
    action: () => Promise<unknown>,
  ) {
    await this.connect(registry)
    try {
      await action()
      // Updating the remote head alone does not cache its Hyperbee index or
      // manifest blocks. Read them before disconnecting for the snapshot.
      await listArtifacts({ registry })
    } finally {
      if (!this.seeding) {
        await registry.close()
        if (!signal.aborted && !this.closed && this.registry === registry)
          this.registry = await openRegistry(this.store)
      }
    }
  }
  private async run(request: DesktopRequest, emit: Emit, signal: AbortSignal) {
    await this.restore(request)
    signal.throwIfAborted()
    const independent = await this.tools(request, emit, signal)
    if (independent) return
    if (['create', 'join', 'open'].includes(request.operation)) await this.select(request)
    else if (request.operation === 'close') {
      await this.registry?.close()
      this.registry = undefined
      this.seeding = false
    } else if (request.store && resolve(request.store) !== this.store) {
      throw new Error('Open this store before running an operation')
    }
    const registry = this.registry
    const transfer = transferFiles(emit, signal)
    const ports = registry ? { registry, files: transfer.files } : undefined
    if (
      !['status', 'create', 'join', 'open', 'close'].includes(request.operation) &&
      (!registry || !ports)
    )
      throw new Error('Create, Join, or Open a registry first')
    if (registry && ports) {
      if (['publish', 'fetch', 'mirror'].includes(request.operation)) {
        const bytes = request.operation === 'publish' ? (await stat(request.source)).size : 0
        await checkRegistryStorage(this.store, {
          additionalBytes: bytes,
          maxBytes: this.state.quotaBytes ? Number(this.state.quotaBytes) : undefined,
        })
        transfer.start()
      }
      switch (request.operation) {
        case 'trust':
          if (this.pendingRevocations.get(trustStoreKey(registry))?.has(request.peer.toLowerCase()))
            throw new Error('Retry removing trust for this peer before trusting it again')
          await registry.trust(request.peer)
          this.clearSavedRevocations(registry)
          break
        case 'untrust': {
          const peer = request.peer.toLowerCase()
          if (registry.trustedPeers().includes(peer)) {
            const key = trustStoreKey(registry)
            const pending = this.pendingRevocations.get(key) ?? new Set<string>()
            pending.add(peer)
            this.pendingRevocations.set(key, pending)
          }
          await registry.untrust(peer)
          this.clearSavedRevocations(registry)
          break
        }
        case 'publish':
          await publishArtifact(ports, request)
          transfer.complete()
          break
        case 'fetch':
        case 'mirror':
          {
            const perform = async () => {
              if (request.operation === 'fetch') await this.safeWritePath(request.destination)
              let manifest = await registry.readManifest(request.name, request.version)
              if (!manifest && !registry.writable) {
                await registry.sync()
                manifest = await registry.readManifest(request.name, request.version)
              }
              if (manifest) {
                const size = validateManifest(manifest).size
                await checkRegistryStorage(this.store, {
                  additionalBytes: size,
                  maxBytes: this.state.quotaBytes ? Number(this.state.quotaBytes) : undefined,
                })
                if (request.operation === 'fetch')
                  await checkRegistryStorage(dirname(resolve(request.destination)), {
                    additionalBytes: size,
                  })
              }
              if (request.operation === 'fetch') await fetchArtifact(ports, { ...request, signal })
              else await mirrorArtifact(ports, { ...request, signal })
            }
            if (registry.writable) await perform()
            else await this.withConnection(registry, signal, perform)
            transfer.complete()
          }
          break
        case 'refresh':
          if (!registry.writable) await this.withConnection(registry, signal, () => registry.sync())
          break
        case 'seed_start':
          await this.connect(registry)
          this.seeding = true
          break
        case 'seed_stop':
          await registry.close()
          this.registry = await openRegistry(this.store)
          this.seeding = false
          break
        case 'status':
        case 'create':
        case 'join':
        case 'open':
        case 'close':
          break
      }
    }
    signal.throwIfAborted()
    await this.snapshot(request, emit)
  }
  private async cachedArtifacts(registry: Registry): Promise<ArtifactManifest[]> {
    const artifacts: ArtifactManifest[] = []
    // A seeded reader must show its cache immediately. Core's normal listing
    // waits for remote metadata while connected, which can be offline.
    for await (const entry of registry.drive.list('/artifacts', { recursive: true, wait: false })) {
      if (!/^\/artifacts\/[^/]+\/[^/]+\.json$/.test(entry.key)) continue
      if (entry.value.blob && entry.value.blob.byteLength > 1024 * 1024)
        throw new Error('Manifest exceeds the maximum allowed size')
      const bytes = await registry.drive.get(entry.key, { wait: false })
      if (!bytes) continue
      if (bytes.byteLength > 1024 * 1024)
        throw new Error('Manifest exceeds the maximum allowed size')
      const input: unknown = JSON.parse(bytes.toString('utf8'))
      artifacts.push(validateManifest(input))
    }
    return artifacts
  }
  private async snapshot(request: DesktopRequest, emit: Emit) {
    const registry = this.registry
    const artifacts = registry
      ? this.seeding && !registry.writable
        ? await this.cachedArtifacts(registry)
        : await listArtifacts({ registry })
      : []
    const peers = registry?.trustedPeers() ?? []
    const artifactOffset = Math.min(
      offset(request.artifactOffset),
      Math.max(0, Math.floor((artifacts.length - 1) / 25) * 25),
    )
    const peerOffset = Math.min(
      offset(request.peerOffset),
      Math.max(0, Math.floor((peers.length - 1) / 25) * 25),
    )
    emit({
      kind: 'state',
      store: this.store,
      registryKey: registry?.key ?? '',
      identity: registry?.identity ?? '',
      writable: registry?.writable ?? false,
      seeding: this.seeding,
      artifactTotal: artifacts.length,
      peerTotal: peers.length,
      artifactOffset,
      peerOffset,
    })
    for (const artifact of artifacts.slice(artifactOffset, artifactOffset + 25))
      emit({
        kind: 'artifact',
        name: artifact.name,
        version: artifact.version,
        filename: artifact.filename,
        size: artifact.size,
        sha256: artifact.sha256,
      })
    for (const key of peers.slice(peerOffset, peerOffset + 25)) emit({ kind: 'peer', key })
    emit({
      kind: 'preferences',
      bootstrap: this.state.bootstrap,
      quotaBytes: this.state.quotaBytes,
    })
  }
  private async maintenance<T>(action: () => Promise<T>): Promise<T> {
    const reopen = !!this.registry
    const sharing = this.seeding
    await this.registry?.close()
    this.registry = undefined
    this.seeding = false
    try {
      return await action()
    } finally {
      if (reopen && !this.closed) {
        this.registry = await openRegistry(this.store)
        if (sharing && !this.pendingRevocations.has(trustStoreKey(this.registry))) {
          await this.connect(this.registry)
          this.seeding = true
        }
      }
    }
  }
  private async tools(request: DesktopRequest, emit: Emit, signal: AbortSignal): Promise<boolean> {
    switch (request.operation) {
      case 'choose_store':
      case 'choose_source':
      case 'choose_destination': {
        const field =
          request.operation === 'choose_store'
            ? 'store'
            : request.operation === 'choose_source'
              ? 'source'
              : 'destination'
        const value = await this.dialog(
          field === 'store' ? 'folder' : field === 'source' ? 'open' : 'save',
          signal,
        )
        if (value) emit({ kind: 'field', field, value })
        return true
      }
      case 'history':
        emit({
          kind: 'detail',
          message:
            'Latest 20 transfers. Retry is explicit; existing output files remain protected.',
        })
        for (const entry of this.state.history.slice(-20).reverse())
          emit({
            kind: 'history',
            id: entry.id,
            operation: entry.operation,
            status: entry.status,
            started: entry.started,
            message: entry.message,
          })
        return true
      case 'preferences': {
        const bootstrap = request.bootstrap ?? ''
        const quotaBytes = request.quotaBytes ?? ''
        validatePreferences(bootstrap, quotaBytes)
        if (bootstrap !== this.state.bootstrap && this.seeding)
          throw new Error('Stop sharing before changing discovery settings')
        const next = { ...this.state, bootstrap, quotaBytes }
        await writeState(this.directory, next)
        this.state = next
        emit({ kind: 'preferences', bootstrap, quotaBytes })
        emit({
          kind: 'detail',
          message: 'Settings saved. Storage budgets are preflight checks, not filesystem quotas.',
        })
        return true
      }
      case 'diagnostics': {
        const stats = this.registry ? await inspectRegistryStorage(this.store) : undefined
        const connection = this.registry?.connectionDiagnostics()
        emit({
          kind: 'detail',
          message: connection
            ? `${connection.status}; ${connection.connectedPeers.length} connected trusted devices. Store uses ${stats?.usedBytes} bytes; ${stats?.availableBytes} bytes available. Both devices must trust each other; keep the publisher sharing and check UDP/firewall reachability.`
            : 'Open or create a registry first. Join requires a registry key and mutual device trust.',
        })
        return true
      }
      case 'backup': {
        if (!this.registry) throw new Error('Open a registry before creating a backup')
        const destination = await this.dialog('save', signal)
        if (!destination) return true
        await this.safeWritePath(destination)
        const password = await this.dialog('password', signal)
        if (!password) return true
        const result = await this.maintenance(() =>
          backupRegistry({ directory: this.store, destination, password, signal }),
        )
        emit({
          kind: 'detail',
          message: `Encrypted backup saved (${result.files} files). Keep the passphrase separately; it cannot be recovered.`,
        })
        return true
      }
      case 'restore': {
        if (!request.store || resolve(request.store) === this.store)
          throw new Error('Enter a new, nonexistent registry directory before restoring')
        await this.safeWritePath(request.store)
        const archive = await this.dialog('open', signal)
        if (!archive) return true
        const password = await this.dialog('password', signal)
        if (!password) return true
        await restoreRegistry({ archive, destination: resolve(request.store), password, signal })
        emit({
          kind: 'detail',
          message: 'Recovery completed. Open the recovered directory to use it.',
        })
        return true
      }
      case 'cleanup_preview':
      case 'cleanup': {
        if (!this.registry) throw new Error('Open a publisher registry before cleaning storage')
        const result = await this.maintenance(() =>
          collectRegistryGarbage(this.store, { dryRun: request.operation !== 'cleanup', signal }),
        )
        emit({
          kind: 'detail',
          message: `${result.dryRun ? 'Preview' : 'Cleanup'}: ${result.orphanBlobs.length} orphan blobs, ${result.orphanBytes} logical bytes. Database disk space may be reclaimed later.`,
        })
        return true
      }
      case 'update_check':
      case 'update_stage': {
        if (!this.updater) throw new Error('Application updates are not configured for this build')
        const result =
          request.operation === 'update_check'
            ? await this.updater.check({ signal })
            : await this.updater.stage({ signal })
        emit({
          kind: 'detail',
          message:
            'archivePath' in result
              ? `Verified update ${result.version} staged at ${result.archivePath}. Close the app and run its installer to apply.`
              : result.available
                ? `Update ${result.version} is available. Download to verify and stage it.`
                : 'This application is up to date.',
        })
        return true
      }
      default:
        return false
    }
  }
  private async safeWritePath(path: string): Promise<void> {
    if (this.applicationDirectories.length === 0) return
    const target = await canonicalPath(path)
    for (const directory of this.applicationDirectories) {
      const application = await canonicalPath(directory)
      const child = relative(application, target)
      if (!child || (!isAbsolute(child) && child !== '..' && !child.startsWith('..' + sep)))
        throw new Error(
          'Keep registry data and output files outside the application installation directory',
        )
    }
  }
  async close() {
    this.closed = true
    await this.registry?.close()
    await this.tail
    await this.registry?.close()
    this.registry = undefined
    await this.releaseState?.()
    this.releaseState = undefined
  }
}

async function canonicalPath(path: string): Promise<string> {
  let existing = resolve(path)
  const suffix: string[] = []
  while (true) {
    try {
      return resolve(await realpath(existing), ...suffix)
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
      const parent = dirname(existing)
      if (parent === existing) throw error
      suffix.unshift(basename(existing))
      existing = parent
    }
  }
}
