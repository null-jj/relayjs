import { Readable } from 'node:stream'
import type { FileAccess } from '@relayjs/core'
import { createFileAccess } from '@relayjs/core'
import type { DesktopEvent } from './protocol.js'

export function transferFiles(
  emit: (event: DesktopEvent) => void,
  signal: AbortSignal,
): { files: FileAccess; start(): void; complete(): void } {
  const base = createFileAccess({ signal })
  let done = 0
  let total = 0
  let lastProgress = -Infinity
  function progress(message: string, final = false) {
    const now = Date.now()
    if (!final && now - lastProgress < 500) return
    lastProgress = now
    emit({ kind: 'progress', done, total, message })
  }
  function measured(source: Readable, size: number): Readable {
    total = size
    done = 0
    progress('Transferring and verifying artifact')
    async function* chunks() {
      for await (const input of source) {
        signal.throwIfAborted()
        const chunk: unknown = input
        if (!Buffer.isBuffer(chunk) && !(chunk instanceof Uint8Array) && typeof chunk !== 'string')
          throw new Error('Invalid transfer chunk')
        done += typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.byteLength
        // Reaching the byte count is not proof of integrity. Completion is
        // reported only after the core use case verifies and commits it.
        if (done < total) progress('Transferring and verifying artifact')
        yield chunk
      }
    }
    const output = Readable.from(chunks(), { objectMode: false })
    const abort = () => {
      const error = signal.reason instanceof Error ? signal.reason : new Error('Transfer cancelled')
      source.destroy(error)
      output.destroy(error)
    }
    source.on('error', () => {})
    signal.addEventListener('abort', abort, { once: true })
    output.once('close', () => {
      signal.removeEventListener('abort', abort)
      source.destroy()
    })
    if (signal.aborted) abort()
    return output
  }
  return {
    start() {
      progress('Preparing artifact operation')
    },
    files: {
      async prepare(source) {
        progress('Preparing publish snapshot')
        const snapshot = await base.prepare(source)
        if (signal.aborted) {
          await snapshot.cleanup()
          signal.throwIfAborted()
        }
        return { ...snapshot, stream: () => measured(snapshot.stream(), snapshot.size) }
      },
      async exportVerified(readable, destination, manifest, options) {
        await base.exportVerified(measured(readable, manifest.size), destination, manifest, options)
      },
      async verify(readable, manifest, options) {
        await base.verify(measured(readable, manifest.size), manifest, options)
      },
    },
    complete() {
      signal.throwIfAborted()
      progress('Artifact verified', true)
    },
  }
}
