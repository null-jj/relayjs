import { createCipheriv, createDecipheriv, randomBytes, scrypt } from 'node:crypto'

const MAGIC = Buffer.from('RELAYBKP')
const VERSION = 1
const SALT_BYTES = 16
const NONCE_PREFIX_BYTES = 8
const TAG_BYTES = 16
export const BACKUP_CHUNK_BYTES = 64 * 1024

// Version 1 authenticates each bounded frame independently. The frame index
// forms part of its nonce and the authenticated empty frame marks the end.
export async function* encryptBackup(source: AsyncIterable<Buffer>, password: string) {
  const salt = randomBytes(SALT_BYTES)
  const prefix = randomBytes(NONCE_PREFIX_BYTES)
  const header = Buffer.concat([MAGIC, Buffer.from([VERSION]), salt, prefix])
  const key = await backupKey(password, salt)
  try {
    yield header
    let index = 0
    for await (const chunk of source) yield encryptFrame(header, prefix, key, index++, chunk)
    yield encryptFrame(header, prefix, key, index, Buffer.alloc(0))
  } finally {
    key.fill(0)
  }
}

export async function* decryptBackup(source: AsyncIterable<Buffer>, password: string) {
  const reader = new BackupReader(source)
  const version = await reader.read(MAGIC.length + 1)
  if (!version.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('Invalid RelayJS backup')
  if (version[MAGIC.length] !== VERSION) {
    throw new Error(`Unsupported backup format version ${version[MAGIC.length]}`)
  }
  const salt = await reader.read(SALT_BYTES)
  const prefix = await reader.read(NONCE_PREFIX_BYTES)
  const header = Buffer.concat([version, salt, prefix])
  const key = await backupKey(password, salt)
  try {
    for (let index = 0; ; index++) {
      const length = await reader.read(4)
      const size = length.readUInt32BE()
      if (size > BACKUP_CHUNK_BYTES) throw new Error('Invalid backup frame size')
      const data = await reader.read(size)
      const tag = await reader.read(TAG_BYTES)
      const decipher = createDecipheriv('aes-256-gcm', key, frameNonce(prefix, index), {
        authTagLength: TAG_BYTES,
      })
      decipher.setAAD(Buffer.concat([header, length]))
      decipher.setAuthTag(tag)
      const plaintext = decipher.update(data)
      try {
        decipher.final()
      } catch {
        throw new Error('Backup authentication failed; check the password and archive integrity')
      }
      if (size === 0) {
        if (await reader.read(1, true)) throw new Error('Unexpected data after the backup')
        return
      }
      yield plaintext
    }
  } finally {
    key.fill(0)
  }
}

function backupKey(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(
      password,
      salt,
      32,
      { N: 2 ** 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024 },
      (error, key) => {
        if (error) reject(error)
        else resolve(key)
      },
    )
  })
}

function encryptFrame(header: Buffer, prefix: Buffer, key: Buffer, index: number, data: Buffer) {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const cipher = createCipheriv('aes-256-gcm', key, frameNonce(prefix, index), {
    authTagLength: TAG_BYTES,
  })
  cipher.setAAD(Buffer.concat([header, length]))
  return Buffer.concat([length, cipher.update(data), cipher.final(), cipher.getAuthTag()])
}

function frameNonce(prefix: Buffer, index: number) {
  if (index > 0xffff_ffff) throw new Error('Backup exceeds the maximum number of frames')
  const nonce = Buffer.alloc(12)
  prefix.copy(nonce)
  nonce.writeUInt32BE(index, NONCE_PREFIX_BYTES)
  return nonce
}

export class BackupReader {
  readonly #source: AsyncIterator<Buffer>
  #pending: Buffer = Buffer.alloc(0)

  constructor(source: AsyncIterable<Buffer>) {
    this.#source = source[Symbol.asyncIterator]()
  }

  read(size: number): Promise<Buffer>
  read(size: number, allowEnd: true): Promise<Buffer | null>
  async read(size: number, allowEnd = false): Promise<Buffer | null> {
    const result = Buffer.allocUnsafe(size)
    let offset = 0
    while (offset < size) {
      if (this.#pending.length === 0) {
        const next = await this.#source.next()
        if (next.done) {
          if (allowEnd && offset === 0) return null
          throw new Error('Truncated RelayJS backup')
        }
        this.#pending = next.value
      }
      const count = this.#pending.copy(result, offset)
      this.#pending = this.#pending.subarray(count)
      offset += count
    }
    return result
  }

  async close() {
    await this.#source.return?.()
  }
}
