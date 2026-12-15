import { randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tryLock } from 'fs-native-extensions'
import { type DesktopRequest, parseRequest } from './protocol.js'

export interface HistoryEntry {
  id: string
  registryKey: string
  operation: 'publish' | 'fetch' | 'mirror'
  status: 'running' | 'completed' | 'failed' | 'interrupted'
  started: string
  message: string
  request: DesktopRequest
}
export interface DesktopState {
  version: 1
  store: string
  bootstrap: string
  quotaBytes: string
  history: HistoryEntry[]
}
export function defaultState(): DesktopState {
  return { version: 1, store: '', bootstrap: '', quotaBytes: '', history: [] }
}
export function validatePreferences(bootstrap: string, quotaBytes: string) {
  if (
    bootstrap !== '' &&
    bootstrap
      .split(',')
      .some(
        (host) =>
          !/^(?:[a-zA-Z0-9.-]+|\[[0-9a-fA-F:]+\]):\d{1,5}$/.test(host.trim()) ||
          Number(host.trim().slice(host.trim().lastIndexOf(':') + 1)) < 1 ||
          Number(host.trim().slice(host.trim().lastIndexOf(':') + 1)) > 65535,
      )
  )
    throw new Error('Bootstrap nodes must be comma-separated host:port addresses')
  if (quotaBytes && (!/^[1-9]\d*$/.test(quotaBytes) || !Number.isSafeInteger(Number(quotaBytes))))
    throw new Error('Storage budget must be a positive whole number of bytes')
}
export async function readState(directory: string): Promise<DesktopState> {
  let input: unknown
  try {
    input = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8'))
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return defaultState()
    throw new Error('Unable to read saved desktop state; preserve desktop.json before recovery')
  }
  if (!input || typeof input !== 'object' || !('store' in input) || typeof input.store !== 'string')
    throw new Error('Invalid desktop state')
  if (!('version' in input)) return { ...defaultState(), store: input.store }
  if (input.version !== 1) throw new Error('Desktop state requires a different application version')
  if (
    !('bootstrap' in input) ||
    typeof input.bootstrap !== 'string' ||
    !('quotaBytes' in input) ||
    typeof input.quotaBytes !== 'string' ||
    !('history' in input) ||
    !Array.isArray(input.history)
  )
    throw new Error('Invalid desktop preferences')
  validatePreferences(input.bootstrap, input.quotaBytes)
  const history: HistoryEntry[] = []
  const entries: unknown[] = input.history
  for (const value of entries.slice(-100)) {
    if (!value || typeof value !== 'object') throw new Error('Invalid transfer history')
    const id: unknown = Reflect.get(value, 'id')
    const registryKey: unknown = Reflect.get(value, 'registryKey') ?? ''
    const started: unknown = Reflect.get(value, 'started')
    const message: unknown = Reflect.get(value, 'message')
    const status: unknown = Reflect.get(value, 'status')
    const request = parseRequest(Reflect.get(value, 'request'))
    const operation = request.operation
    if (
      typeof registryKey !== 'string' ||
      (registryKey !== '' && !/^[a-f0-9]{64}$/.test(registryKey)) ||
      typeof id !== 'string' ||
      !/^[a-f0-9]{16}$/.test(id) ||
      typeof started !== 'string' ||
      started.length > 50 ||
      typeof message !== 'string' ||
      message.length > 1000 ||
      (status !== 'running' &&
        status !== 'completed' &&
        status !== 'failed' &&
        status !== 'interrupted') ||
      (operation !== 'publish' && operation !== 'fetch' && operation !== 'mirror') ||
      operation !== Reflect.get(value, 'operation')
    )
      throw new Error('Invalid transfer history')
    history.push({
      id,
      registryKey,
      operation,
      started,
      request,
      status: status === 'running' ? 'interrupted' : status,
      message:
        status === 'running'
          ? 'Application stopped before completion; inspect the destination before retrying.'
          : message,
    })
  }
  return {
    version: 1,
    store: input.store,
    bootstrap: input.bootstrap,
    quotaBytes: input.quotaBytes,
    history,
  }
}
export async function writeState(directory: string, state: DesktopState) {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const temporary = join(directory, `desktop.${randomBytes(8).toString('hex')}.tmp`)
  try {
    await writeFile(temporary, JSON.stringify(state), { mode: 0o600, flag: 'wx' })
    await rename(temporary, join(directory, 'desktop.json'))
  } finally {
    await rm(temporary, { force: true })
  }
}

export async function lockDesktopState(directory: string): Promise<() => Promise<void>> {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const path = join(directory, '.desktop.lock')
  const handle = await open(
    path,
    constants.O_RDWR | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0),
    0o600,
  )
  try {
    const file = await handle.stat()
    const entry = await lstat(path)
    if (!file.isFile() || !entry.isFile() || file.dev !== entry.dev || file.ino !== entry.ino)
      throw new Error('Invalid desktop state lock')
    if (!tryLock(handle.fd))
      throw new Error(
        'RelayJS desktop is already using this state directory. Close the other window and retry.',
      )
    return () => handle.close()
  } catch (error) {
    await handle.close()
    throw error
  }
}
