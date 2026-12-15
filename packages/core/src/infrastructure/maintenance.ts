import { lstat, opendir, statfs } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import type { BlobId, Hyperblobs } from 'hyperdrive'
import { validateManifest } from '../domain/artifact.js'
import { openRegistry } from './registry.js'
import { CONFIG_FILE, isMissing, STORE_DIRECTORY } from './state.js'

export interface RegistryStorageStats {
  usedBytes: number
  availableBytes: number
}

export interface RegistryStorageBudget {
  additionalBytes: number
  maxBytes?: number
  minimumFreeBytes?: number
}

export interface RegistryGarbageReport {
  dryRun: boolean
  orphanBlobs: { sha256: string; size: number }[]
  orphanBytes: number
}

interface BlockRange {
  start: number
  end: number
}

export async function inspectRegistryStorage(directory: string): Promise<RegistryStorageStats> {
  const state = resolve(directory)
  const [config, store, space] = await Promise.all([
    diskUsage(join(state, CONFIG_FILE)),
    diskUsage(join(state, STORE_DIRECTORY)),
    availableSpace(join(state, STORE_DIRECTORY)),
  ])
  return { usedBytes: config + store, availableBytes: space }
}

export async function checkRegistryStorage(
  directory: string,
  { additionalBytes, maxBytes, minimumFreeBytes = 0 }: RegistryStorageBudget,
): Promise<RegistryStorageStats> {
  assertByteCount(additionalBytes, 'Additional bytes')
  assertByteCount(minimumFreeBytes, 'Minimum free bytes')
  if (maxBytes !== undefined) assertByteCount(maxBytes, 'Store budget')
  const stats = await inspectRegistryStorage(directory)
  if (maxBytes !== undefined && additionalBytes > maxBytes - stats.usedBytes) {
    throw new Error(
      `Registry store budget exceeded (${stats.usedBytes} used + ${additionalBytes} requested, limit ${maxBytes} bytes)`,
    )
  }
  if (additionalBytes > stats.availableBytes - minimumFreeBytes) {
    throw new Error(
      `Insufficient disk space for the registry (${stats.availableBytes} available, ${additionalBytes} requested, ${minimumFreeBytes} reserved bytes)`,
    )
  }
  return stats
}

export async function collectRegistryGarbage(
  directory: string,
  { dryRun = true, signal }: { dryRun?: boolean; signal?: AbortSignal } = {},
): Promise<RegistryGarbageReport> {
  signal?.throwIfAborted()
  if (typeof dryRun !== 'boolean') throw new TypeError('dryRun must be true or false')
  const registry = await openRegistry(directory)
  try {
    if (!registry.writable) throw new Error('Orphan cleanup requires the registry publisher store')
    const options = { recursive: true, wait: false }
    const referenced = new Set<string>()
    for await (const entry of registry.drive.list('/artifacts', options)) {
      signal?.throwIfAborted()
      const match = /^\/artifacts\/([^/]+)\/([^/]+)\.json$/.exec(entry.key)
      if (!match) throw new Error(`Unexpected manifest path during orphan cleanup: ${entry.key}`)
      const [, name, version] = match
      const manifest = validateManifest(await registry.readManifest(name, version), {
        name,
        version,
      })
      referenced.add(manifest.sha256)
    }

    const blobs = await registry.drive.getBlobs()
    const orphans = new Map<string, BlobId>()
    const protectedBlocks: BlockRange[] = []
    let allProtectedBlocksKnown = true
    for await (const entry of registry.drive.list('/', options)) {
      signal?.throwIfAborted()
      const sha256 = /^\/blobs\/([a-f0-9]{64})$/.exec(entry.key)?.[1]
      const blob = entry.value.blob
      if (!blob) continue
      if (sha256 && !referenced.has(sha256)) {
        orphans.set(sha256, blob)
      } else if (!dryRun && allProtectedBlocksKnown) {
        const ranges = await blobRanges(blobs, blob)
        if (ranges) for (const range of ranges) protectedBlocks.push(range)
        else allProtectedBlocksKnown = false
      }
    }

    const protectedRanges = mergeRanges(protectedBlocks)
    const orphanBlobs: RegistryGarbageReport['orphanBlobs'] = []
    const clearableBlocks: BlockRange[] = []
    for (const [sha256, blob] of orphans) {
      signal?.throwIfAborted()
      const path = `/blobs/${sha256}`
      // Hyperdrive reports the size of its block map in byteLength for deduped
      // blobs. Ask Hyperblobs for the payload length while the data is present.
      const size = (await registry.drive.has(path)) ? await blobs.getByteLength(blob) : 0
      orphanBlobs.push({ sha256, size })
      signal?.throwIfAborted()
      if (!dryRun) {
        // A low-level drive writer can alias any block range. Preserve shared
        // or unverifiable data even when the orphan entry itself can be removed.
        const ranges = allProtectedBlocksKnown ? await blobRanges(blobs, blob) : undefined
        if (ranges && !ranges.some((range) => overlaps(protectedRanges, range))) {
          for (const range of ranges) clearableBlocks.push(range)
        }
      }
    }
    signal?.throwIfAborted()
    if (!dryRun) {
      // Remove names before reclaiming blocks. Cancellation can defer reclamation,
      // but must never leave a deduplication entry pointing at cleared content.
      for (const sha256 of orphans.keys()) {
        signal?.throwIfAborted()
        await registry.drive.del(`/blobs/${sha256}`)
      }
      for (const { start, end } of mergeRanges(clearableBlocks)) {
        signal?.throwIfAborted()
        await blobs.core.clear(start, end)
      }
    }
    return {
      dryRun,
      orphanBlobs,
      orphanBytes: orphanBlobs.reduce((bytes, blob) => bytes + blob.size, 0),
    }
  } finally {
    await registry.close()
  }
}

async function blobRanges(blobs: Hyperblobs, blob: BlobId) {
  const { blockOffset: start, blockLength } = blob
  const end = start + blockLength
  if (!blockLength) return []
  if (!blob.blockMap) return [{ start, end }]
  if (!(await blobs.core.has(start, end))) return undefined
  const map = await blobs.getBlockMap(blob)
  if (!map) return undefined
  return [{ start, end }, ...map.blocks.map(({ index }) => ({ start: index, end: index + 1 }))]
}

function mergeRanges(ranges: BlockRange[]) {
  const merged: BlockRange[] = []
  for (const range of ranges.sort((a, b) => a.start - b.start)) {
    const previous = merged.at(-1)
    if (previous && range.start <= previous.end) previous.end = Math.max(previous.end, range.end)
    else merged.push(range)
  }
  return merged
}

function overlaps(sorted: BlockRange[], { start, end }: BlockRange) {
  let low = 0
  let high = sorted.length
  while (low < high) {
    const mid = Math.floor((low + high) / 2)
    if (sorted[mid].start < end) low = mid + 1
    else high = mid
  }
  return low > 0 && sorted[low - 1].end > start
}

async function diskUsage(path: string): Promise<number> {
  try {
    const entry = await lstat(path)
    if (entry.isFile()) return entry.size
    if (!entry.isDirectory()) throw new Error(`Unsupported registry storage entry: ${path}`)
    let bytes = 0
    for await (const child of await opendir(path)) bytes += await diskUsage(join(path, child.name))
    return bytes
  } catch (error) {
    // RocksDB may move or compact files while a registry is open.
    if (isMissing(error)) return 0
    throw error
  }
}

async function availableSpace(path: string): Promise<number> {
  try {
    const stats = await statfs(path, { bigint: true })
    const bytes = stats.bavail * stats.bsize
    return Number(bytes > BigInt(Number.MAX_SAFE_INTEGER) ? BigInt(Number.MAX_SAFE_INTEGER) : bytes)
  } catch (error) {
    const parent = dirname(path)
    if (isMissing(error) && parent !== path) return availableSpace(parent)
    throw error
  }
}

function assertByteCount(value: number, label: string) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${label} must be a nonnegative integer number of bytes`)
  }
}
