export const operations = [
  'status',
  'create',
  'join',
  'open',
  'close',
  'refresh',
  'trust',
  'untrust',
  'publish',
  'fetch',
  'mirror',
  'seed_start',
  'seed_stop',
  'choose_store',
  'choose_source',
  'choose_destination',
  'history',
  'retry',
  'preferences',
  'diagnostics',
  'backup',
  'restore',
  'cleanup_preview',
  'cleanup',
  'update_check',
  'update_stage',
] as const
export type Operation = (typeof operations)[number]
export interface DesktopRequest {
  operation: Operation
  store: string
  registryKey: string
  peer: string
  source: string
  name: string
  version: string
  destination: string
  artifactOffset: string
  peerOffset: string
  bootstrap?: string
  quotaBytes?: string
  taskId?: string
}
export type DesktopEvent =
  | {
      kind: 'state'
      store: string
      registryKey: string
      identity: string
      writable: boolean
      seeding: boolean
      artifactTotal: number
      peerTotal: number
      artifactOffset: number
      peerOffset: number
    }
  | {
      kind: 'artifact'
      name: string
      version: string
      filename: string
      size: number
      sha256: string
    }
  | { kind: 'peer'; key: string }
  | { kind: 'field'; field: string; value: string }
  | { kind: 'preferences'; bootstrap: string; quotaBytes: string }
  | { kind: 'detail'; message: string }
  | {
      kind: 'history'
      id: string
      operation: string
      status: string
      started: string
      message: string
    }
  | { kind: 'progress'; done: number; total: number; message: string }
  | { kind: 'done' | 'error'; message: string }
export const fields = [
  'store',
  'registryKey',
  'peer',
  'source',
  'name',
  'version',
  'destination',
  'artifactOffset',
  'peerOffset',
] as const
export const optionalFields = ['bootstrap', 'quotaBytes', 'taskId'] as const
export function isOperation(value: unknown): value is Operation {
  return typeof value === 'string' && operations.some((operation) => operation === value)
}
export function parseRequest(input: unknown): DesktopRequest {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    throw new Error('Invalid desktop request')
  if (!('operation' in input) || !isOperation(input.operation))
    throw new Error('Unknown desktop operation')
  if (
    Object.keys(input).some(
      (key) =>
        key !== 'operation' && ![...fields, ...optionalFields].some((field) => field === key),
    )
  )
    throw new Error('Unknown request field')
  const record = input
  function field(key: (typeof fields)[number]): string {
    if (!(key in record)) throw new Error(`Missing ${key}`)
    const value: unknown = Reflect.get(record, key)
    if (typeof value !== 'string' || value.includes('\0')) throw new Error(`Invalid ${key}`)
    if (Buffer.byteLength(value) > 1800) throw new Error(`${key} is too long`)
    return value
  }
  const request = {
    operation: input.operation,
    store: field('store'),
    registryKey: field('registryKey'),
    peer: field('peer'),
    source: field('source'),
    name: field('name'),
    version: field('version'),
    destination: field('destination'),
    artifactOffset: field('artifactOffset'),
    peerOffset: field('peerOffset'),
  }
  for (const key of optionalFields) {
    if (key in input) {
      const value: unknown = Reflect.get(input, key)
      if (typeof value !== 'string' || value.includes('\0') || Buffer.byteLength(value) > 1800)
        throw new Error(`Invalid ${key}`)
      Object.assign(request, { [key]: value })
    }
  }
  offset(request.artifactOffset)
  offset(request.peerOffset)
  return request
}
export function offset(value: string): number {
  if (value === '') return 0
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))
    throw new Error('Invalid page offset')
  return Number(value)
}
export function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : 'Desktop operation failed'
  let result = ''
  for (const character of message) {
    if (Buffer.byteLength(result + character) > 1000) break
    result += character
  }
  return result
}
export function encodeEvent(event: DesktopEvent): string {
  let values: (string | number | boolean)[]
  switch (event.kind) {
    case 'state':
      values = [
        event.store,
        event.registryKey,
        event.identity,
        event.writable,
        event.seeding,
        event.artifactTotal,
        event.peerTotal,
        event.artifactOffset,
        event.peerOffset,
      ]
      break
    case 'artifact':
      values = [event.name, event.version, event.filename, event.size, event.sha256]
      break
    case 'peer':
      values = [event.key]
      break
    case 'field':
      values = [event.field, event.value]
      break
    case 'preferences':
      values = [event.bootstrap, event.quotaBytes]
      break
    case 'detail':
      values = [event.message]
      break
    case 'history':
      values = [event.id, event.operation, event.status, event.started, event.message]
      break
    case 'progress':
      values = [event.done, event.total, event.message]
      break
    case 'done':
    case 'error':
      values = [event.message]
      break
  }
  const line =
    event.kind +
    '\t' +
    values
      .map((value) =>
        Buffer.from(typeof value === 'boolean' ? (value ? '1' : '0') : String(value)).toString(
          'hex',
        ),
      )
      .join('\t') +
    '\n'
  if (Buffer.byteLength(line) > 4096) throw new Error('Response row exceeds desktop display limit')
  return line
}
