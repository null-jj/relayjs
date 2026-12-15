import { timingSafeEqual } from 'node:crypto'
import { chmod } from 'node:fs/promises'
import type { Socket } from 'node:net'
import { createServer } from 'node:net'
import { encodeEvent, errorMessage, parseRequest } from './protocol.js'
import type { DesktopSession } from './session.js'

export async function startIpcServer({
  session,
  pipe,
  token,
}: {
  session: DesktopSession
  pipe: string
  token: string
}): Promise<{ close(): Promise<void> }> {
  if (!pipe || Buffer.byteLength(token) < 32)
    throw new Error('A private pipe and token of at least 32 bytes are required')
  const expected = Buffer.from(token)
  const clients = new Set<Socket>()
  let pending = 0
  let stopping = false
  const server = createServer((socket) => {
    if (clients.size >= 32) {
      socket.destroy()
      return
    }
    clients.add(socket)
    const controller = new AbortController()
    let accepted = false
    let buffer = Buffer.alloc(0)
    const timer = setTimeout(() => fail('Request timed out'), 5000)
    function send(event: Parameters<typeof encodeEvent>[0]) {
      encodeEvent(event)
      if (!socket.destroyed) socket.write(JSON.stringify(event) + '\n')
    }
    function fail(message: string) {
      if (!socket.destroyed)
        socket.end(
          JSON.stringify({ kind: 'error', message: errorMessage(new Error(message)) }) + '\n',
        )
    }
    socket.on('error', () => {})
    socket.on('close', () => {
      clearTimeout(timer)
      clients.delete(socket)
      controller.abort(new Error('Client disconnected'))
    })
    socket.on('data', (chunk) => {
      if (accepted) {
        controller.abort(new Error('Only one request per connection is allowed'))
        fail('Only one request per connection is allowed')
        return
      }
      buffer = Buffer.concat([buffer, chunk])
      if (buffer.length > 65536) {
        fail('Request exceeds 64 KiB')
        socket.pause()
        return
      }
      const newline = buffer.indexOf(10)
      if (newline < 0) return
      accepted = true
      clearTimeout(timer)
      try {
        if (newline !== buffer.length - 1) throw new Error('Expected exactly one JSON line')
        const input: unknown = JSON.parse(buffer.subarray(0, newline).toString('utf8'))
        if (
          !input ||
          typeof input !== 'object' ||
          Array.isArray(input) ||
          !('token' in input) ||
          typeof input.token !== 'string' ||
          !('request' in input) ||
          Object.keys(input).length !== 2
        )
          throw new Error('Invalid IPC request')
        const supplied = Buffer.from(input.token)
        if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected))
          throw new Error('Desktop authentication failed')
        const request = parseRequest(input.request)
        if (stopping || pending >= 17) throw new Error('Desktop is busy; try again')
        pending++
        void session
          .execute(request, send, controller.signal)
          .then(
            () => socket.end(),
            (error) => fail(errorMessage(error)),
          )
          .finally(() => {
            pending--
          })
      } catch (error) {
        fail(errorMessage(error))
      }
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(pipe, () => {
      server.removeListener('error', reject)
      resolve()
    })
  })
  server.on('error', () => {})
  if (process.platform !== 'win32') {
    try {
      await chmod(pipe, 0o600)
    } catch (error) {
      server.close()
      throw error
    }
  }
  return {
    async close() {
      if (stopping) return
      stopping = true
      for (const client of clients) client.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await session.close()
    },
  }
}
