import { createConnection } from 'node:net'
import { TextDecoder } from 'node:util'
import type { DesktopEvent } from './protocol.js'
import { encodeEvent, errorMessage, fields, optionalFields, parseRequest } from './protocol.js'

function eventFrom(input: unknown): DesktopEvent {
  if (!input || typeof input !== 'object' || !('kind' in input))
    throw new Error('Invalid backend response')
  const string = (key: string): string => {
    const value: unknown = Reflect.get(input, key)
    if (typeof value !== 'string') throw new Error('Invalid backend response')
    return value
  }
  const number = (key: string): number => {
    const value: unknown = Reflect.get(input, key)
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
      throw new Error('Invalid backend response')
    return value
  }
  const boolean = (key: string): boolean => {
    const value: unknown = Reflect.get(input, key)
    if (typeof value !== 'boolean') throw new Error('Invalid backend response')
    return value
  }
  switch (input.kind) {
    case 'state':
      return {
        kind: 'state',
        store: string('store'),
        registryKey: string('registryKey'),
        identity: string('identity'),
        writable: boolean('writable'),
        seeding: boolean('seeding'),
        artifactTotal: number('artifactTotal'),
        peerTotal: number('peerTotal'),
        artifactOffset: number('artifactOffset'),
        peerOffset: number('peerOffset'),
      }
    case 'artifact':
      return {
        kind: 'artifact',
        name: string('name'),
        version: string('version'),
        filename: string('filename'),
        size: number('size'),
        sha256: string('sha256'),
      }
    case 'peer':
      return { kind: 'peer', key: string('key') }
    case 'field':
      return { kind: 'field', field: string('field'), value: string('value') }
    case 'preferences':
      return {
        kind: 'preferences',
        bootstrap: string('bootstrap'),
        quotaBytes: string('quotaBytes'),
      }
    case 'detail':
      return { kind: 'detail', message: string('message') }
    case 'history':
      return {
        kind: 'history',
        id: string('id'),
        operation: string('operation'),
        status: string('status'),
        started: string('started'),
        message: string('message'),
      }
    case 'progress':
      return {
        kind: 'progress',
        done: number('done'),
        total: number('total'),
        message: string('message'),
      }
    case 'done':
    case 'error':
      return { kind: input.kind, message: string('message') }
    default:
      throw new Error('Unknown backend response')
  }
}
async function main() {
  const pipe = process.env.RELAY_DESKTOP_PIPE
  const token = process.env.RELAY_DESKTOP_TOKEN
  if (!pipe || !token)
    throw new Error(
      'Start RelayJS through the desktop launcher; private IPC credentials are missing',
    )
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of process.stdin) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += bytes.length
    if (size > 65536) throw new Error('Request exceeds 64 KiB')
    chunks.push(bytes)
  }
  const text = Buffer.concat(chunks).toString('ascii')
  if (Buffer.concat(chunks).some((byte) => byte > 127))
    throw new Error('Expected ASCII wire request')
  const lines = text.split('\n')
  if (lines.at(-1) === '') lines.pop()
  if (lines.length !== 10 && lines.length !== 13)
    throw new Error('Expected ten or thirteen request lines')
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const values = Object.fromEntries(
    (lines.length === 13 ? [...fields, ...optionalFields] : fields).map((field, index) => {
      const value = lines[index + 1]
      if (!/^(?:[0-9a-fA-F]{2})*$/.test(value)) throw new Error(`Invalid hex ${field}`)
      return [field, decoder.decode(Buffer.from(value, 'hex'))]
    }),
  )
  const request = parseRequest({ operation: lines[0], ...values })
  await new Promise<void>((resolve, reject) => {
    const socket = createConnection(pipe)
    socket.setEncoding('utf8')
    let buffer = ''
    let complete = false
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error('Desktop backend did not respond in time'))
    }, 35 * 60_000)
    function fail(error: Error) {
      clearTimeout(timer)
      socket.destroy()
      reject(error)
    }
    socket.once('connect', () => socket.write(JSON.stringify({ token, request }) + '\n'))
    socket.on('error', fail)
    socket.on('data', (chunk) => {
      if (complete) return
      buffer += chunk.toString('utf8')
      if (Buffer.byteLength(buffer) > 65536) {
        fail(new Error('Backend response exceeds limit'))
        return
      }
      try {
        while (true) {
          const newline = buffer.indexOf('\n')
          if (newline < 0) break
          const line = buffer.slice(0, newline)
          buffer = buffer.slice(newline + 1)
          const input: unknown = JSON.parse(line)
          const event = eventFrom(input)
          process.stdout.write(encodeEvent(event))
          if (event.kind === 'error' || event.kind === 'done') {
            complete = true
            if (event.kind === 'error') process.exitCode = 1
            clearTimeout(timer)
            socket.destroy()
            resolve()
            return
          }
        }
      } catch (error) {
        fail(error instanceof Error ? error : new Error('Invalid backend response'))
      }
    })
    socket.on('close', () => {
      if (!complete) fail(new Error('Desktop connection closed before completion'))
    })
  })
}
main().catch((error) => {
  process.stdout.write(encodeEvent({ kind: 'error', message: errorMessage(error) }))
  process.exitCode = 1
})
