import { constants, createWriteStream } from 'node:fs'
import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  opendir,
  readdir,
  realpath,
  rename,
  rm,
} from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { BACKUP_CHUNK_BYTES, BackupReader, decryptBackup, encryptBackup } from './backup-format.js'
import { openRegistry, readConfig } from './registry.js'
import { acquireStoreLock, CONFIG_FILE, isMissing, LOCK_FILE, STORE_DIRECTORY } from './state.js'
import { assertPrivateWindowsDirectory } from './windows-permissions.js'

interface BackupOptions {
  destination: string
  password: string
  signal?: AbortSignal
}

export interface RegistryBackupStats {
  files: number
  bytes: number
}

const FILE = 1
const DIRECTORY = 2
const RECORD_BYTES = 11
const MAX_PATH_BYTES = 4096
const MAX_CONFIG_BYTES = 16 * 1024 * 1024
// Corestore binds this marker to the filesystem's inode and platform. It
// contains no signing material and is recreated when opening the staged store.
const DEVICE_MARKER = `${STORE_DIRECTORY}/CORESTORE`
const DATABASE_POINTER = `${STORE_DIRECTORY}/db/CURRENT`

export async function backupRegistry({
  directory,
  destination,
  password,
  signal,
}: BackupOptions & { directory: string }): Promise<RegistryBackupStats> {
  validatePassword(password)
  signal?.throwIfAborted()
  const target = await newDestination(destination)
  const lock = await acquireStoreLock(directory)
  let staging: string | undefined
  try {
    const path = relative(lock.state, target)
    if (!isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`)) {
      throw new Error('Backup destination must be outside the registry store')
    }
    const config = join(lock.state, CONFIG_FILE)
    const entry = await lstat(config)
    if (!entry.isFile() || entry.size > MAX_CONFIG_BYTES)
      throw new Error('Invalid registry config file')
    await readConfig(config)
    await assertDatabasePresent(lock.state)

    staging = await mkdtemp(join(dirname(target), '.relay-backup-'))
    const temporary = join(staging, 'backup')
    const stats = { files: 0, bytes: 0 }
    const records = storeRecords(lock.state, stats, signal)
    await pipeline(
      encryptBackup(records, password),
      createWriteStream(temporary, { flags: 'wx', mode: 0o600 }),
      { signal },
    )
    const handle = await open(temporary, 'r+')
    try {
      await handle.sync()
    } finally {
      await handle.close()
    }
    signal?.throwIfAborted()
    await link(temporary, target)
    return stats
  } finally {
    try {
      if (staging) await rm(staging, { recursive: true, force: true })
    } finally {
      await lock.release()
    }
  }
}

export async function restoreRegistry({
  archive,
  destination,
  password,
  signal,
}: BackupOptions & { archive: string }): Promise<RegistryBackupStats> {
  validatePassword(password)
  signal?.throwIfAborted()
  const target = await newDestination(destination)
  await assertPrivateWindowsDirectory(dirname(target))
  const staging = await mkdtemp(join(dirname(target), '.relay-restore-'))
  try {
    const handle = await openRegularFile(resolve(archive))
    const input = handle.createReadStream({ highWaterMark: BACKUP_CHUNK_BYTES, signal })
    const reader = new BackupReader(decryptBackup(input, password))
    let stats: RegistryBackupStats
    try {
      stats = await unpackRecords(reader, staging, signal)
    } finally {
      try {
        await reader.close()
      } finally {
        input.destroy()
        await handle.close()
      }
    }

    await assertDatabasePresent(staging)
    const restored = await openRegistry(staging)
    await restored.close()
    signal?.throwIfAborted()
    await installRestoredStore(staging, target)
    return stats
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

async function* storeRecords(state: string, stats: RegistryBackupStats, signal?: AbortSignal) {
  yield* recordFor(state, CONFIG_FILE, stats, signal)
  yield* recordFor(state, STORE_DIRECTORY, stats, signal)
}

async function* recordFor(
  root: string,
  name: string,
  stats: RegistryBackupStats,
  signal?: AbortSignal,
): AsyncGenerator<Buffer> {
  signal?.throwIfAborted()
  const path = archivePath(root, name)
  const entry = await lstat(path)
  if (entry.isDirectory()) {
    yield encodeRecord(DIRECTORY, name, 0)
    for await (const child of await opendir(path)) {
      const relativeName = `${name}/${child.name}`
      if (relativeName !== DEVICE_MARKER) yield* recordFor(root, relativeName, stats, signal)
    }
    return
  }
  const handle = await openRegularFile(path)
  try {
    const { size } = await handle.stat()
    yield encodeRecord(FILE, name, size)
    let bytes = 0
    for await (const chunk of handle.createReadStream({
      highWaterMark: BACKUP_CHUNK_BYTES,
      signal,
    })) {
      bytes += chunk.length
      if (bytes > size) throw new Error(`Registry file changed during backup: ${name}`)
      yield chunk
    }
    if (bytes !== size) throw new Error(`Registry file changed during backup: ${name}`)
    stats.files++
    stats.bytes += size
  } finally {
    await handle.close()
  }
}

function encodeRecord(kind: number, name: string, size: number) {
  const header = Buffer.alloc(RECORD_BYTES + name.length)
  header.writeUInt8(kind, 0)
  header.writeUInt16BE(name.length, 1)
  header.writeBigUInt64BE(BigInt(size), 3)
  header.write(name, RECORD_BYTES, 'ascii')
  return header
}

async function unpackRecords(reader: BackupReader, staging: string, signal?: AbortSignal) {
  const stats = { files: 0, bytes: 0 }
  let hasConfig = false
  let hasStore = false
  for (
    let header = await reader.read(RECORD_BYTES, true);
    header;
    header = await reader.read(RECORD_BYTES, true)
  ) {
    signal?.throwIfAborted()
    const kind = header.readUInt8(0)
    const nameLength = header.readUInt16BE(1)
    const size = Number(header.readBigUInt64BE(3))
    if (nameLength > MAX_PATH_BYTES || !Number.isSafeInteger(size)) {
      throw new Error('Invalid backup record size')
    }
    const name = (await reader.read(nameLength)).toString('latin1')
    const path = archivePath(staging, name)
    if (name === CONFIG_FILE && size > MAX_CONFIG_BYTES)
      throw new Error('Invalid registry config size')
    if (kind === DIRECTORY && size === 0 && name !== CONFIG_FILE) {
      await mkdir(path, { mode: 0o700 })
      if (name === STORE_DIRECTORY) hasStore = true
    } else if (kind === FILE && name !== STORE_DIRECTORY) {
      await pipeline(
        readFileRecord(reader, size),
        createWriteStream(path, { flags: 'wx', mode: 0o600 }),
        { signal },
      )
      if (name === CONFIG_FILE) hasConfig = true
      stats.files++
      stats.bytes += size
    } else {
      throw new Error('Invalid backup record type')
    }
  }
  if (!hasConfig || !hasStore) throw new Error('Backup is missing required registry files')
  return stats
}

async function* readFileRecord(reader: BackupReader, size: number) {
  for (let remaining = size; remaining > 0; ) {
    const chunk = await reader.read(Math.min(remaining, BACKUP_CHUNK_BYTES))
    remaining -= chunk.length
    yield chunk
  }
}

function archivePath(root: string, name: string) {
  const parts = name.split('/')
  const portable = parts.every(
    (part) =>
      /^[a-zA-Z0-9._-]{1,255}$/.test(part) &&
      !part.endsWith('.') &&
      !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part),
  )
  if (
    !portable ||
    name.length > MAX_PATH_BYTES ||
    name.toUpperCase() === DEVICE_MARKER.toUpperCase() ||
    (name !== CONFIG_FILE && parts[0] !== STORE_DIRECTORY)
  ) {
    throw new Error('Invalid path in registry backup')
  }
  return join(root, ...parts)
}

async function assertDatabasePresent(state: string) {
  if (
    !(await lstat(join(state, STORE_DIRECTORY))).isDirectory() ||
    !(await lstat(join(state, STORE_DIRECTORY, 'db'))).isDirectory() ||
    !(await lstat(join(state, DATABASE_POINTER))).isFile()
  ) {
    throw new Error('Invalid registry storage directory')
  }
}

async function installRestoredStore(staging: string, target: string) {
  // Reserve the directory only after authenticating and opening the staged
  // copy. Install the config last so other RelayJS processes only open it
  // after both the database and the registry config are ready.
  await mkdir(target, { mode: 0o700 })
  const lock = await acquireStoreLock(target)
  try {
    if ((await readdir(target)).some((entry) => entry !== LOCK_FILE)) {
      throw new Error('Destination already contains files; choose a new path')
    }
    const stagedStore = join(staging, STORE_DIRECTORY)
    const installedStore = join(target, STORE_DIRECTORY)
    await rename(stagedStore, installedStore)
    try {
      await link(join(staging, CONFIG_FILE), join(target, CONFIG_FILE))
    } catch (error) {
      await rename(installedStore, stagedStore)
      throw error
    }
  } catch (cause) {
    throw new Error(
      `Could not install the restored registry at ${target}; inspect the destination before retrying`,
      { cause },
    )
  } finally {
    await lock.release()
  }
}

async function openRegularFile(path: string) {
  const handle = await open(
    path,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | constants.O_NONBLOCK,
  )
  try {
    const entry = await lstat(path)
    const file = await handle.stat()
    if (!entry.isFile() || !file.isFile() || entry.dev !== file.dev || entry.ino !== file.ino) {
      throw new Error('Registry backup requires regular files')
    }
    return handle
  } catch (error) {
    await handle.close()
    throw error
  }
}

async function newDestination(destination: string) {
  if (!destination) throw new Error('A new destination path is required')
  const requested = resolve(destination)
  try {
    await lstat(requested)
  } catch (error) {
    if (!isMissing(error)) throw error
    return join(await realpath(dirname(requested)), basename(requested))
  }
  throw new Error('Destination already exists; choose a new path')
}

function validatePassword(password: string) {
  if (
    typeof password !== 'string' ||
    Buffer.byteLength(password) > 1024 ||
    [...password].length < 12
  ) {
    throw new Error(
      'A backup password must contain at least 12 characters and at most 1024 UTF-8 bytes',
    )
  }
}
