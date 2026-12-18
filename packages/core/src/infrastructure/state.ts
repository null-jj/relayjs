import { constants } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import { lstat, mkdir, open, realpath, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { tryLock } from 'fs-native-extensions'
import { assertPrivateWindowsDirectory } from './windows-permissions.js'

export const CONFIG_FILE = 'registry.json'
export const MAX_CONFIG_BYTES = 16 * 1024 * 1024
export const STORE_DIRECTORY = 'store'
export const REGISTRY_SCHEMA_VERSION = 1
export const LOCK_FILE = '.relay.lock'

// An unclosed Registry must keep its descriptor even if its caller drops it.
const heldLocks = new Set<FileHandle>()

export interface StoreLock {
  state: string
  release(): Promise<void>
}

export function isMissing(error: unknown) {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

export async function acquireStoreLock(
  directory: string,
  { create = false } = {},
): Promise<StoreLock> {
  const requested = resolve(directory)
  await assertPrivateWindowsDirectory(requested, true)
  if (create) await mkdir(requested, { recursive: true, mode: 0o700 })
  const state = await realpath(requested)
  if (process.platform !== 'win32' && (await stat(state)).mode & 0o022) {
    throw new Error('Registry state directory must not be writable by other users')
  }
  const path = join(state, LOCK_FILE)
  const handle = await open(
    path,
    constants.O_RDWR | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0),
    0o600,
  )
  try {
    const file = await handle.stat()
    const entry = await lstat(path)
    if (!file.isFile() || !entry.isFile() || file.dev !== entry.dev || file.ino !== entry.ino) {
      throw new Error('Invalid registry lock file')
    }
    if (!tryLock(handle.fd)) {
      throw new Error(
        `Registry store is in use at ${state}. Close the other RelayJS session and retry.`,
      )
    }
    // Keep the lock file in place so every process locks the same inode.
    heldLocks.add(handle)
    return {
      state,
      async release() {
        await handle.close()
        heldLocks.delete(handle)
      },
    }
  } catch (error) {
    await handle.close()
    throw error
  }
}
