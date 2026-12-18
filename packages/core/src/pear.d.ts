// Narrow declarations for the installed Pear APIs used by this adapter.
// These packages do not ship TypeScript declarations; keep additions aligned
// with their runtime source and the real replication tests.
declare module 'hypercore-crypto' {
  export interface KeyPair {
    publicKey: Buffer
    secretKey: Buffer
  }
  const crypto: {
    keyPair(): KeyPair
    discoveryKey(key: Buffer): Buffer
    randomBytes(size: number): Buffer
  }
  export default crypto
}

declare module 'corestore' {
  import type { Duplex } from 'streamx'
  export default class Corestore {
    constructor(directory: string)
    readonly ns: Buffer
    readonly storage: {
      getAlias(alias: { namespace: Buffer; name: string }): Promise<Buffer | null>
    }
    createKeyPair(name: string): Promise<import('hypercore-crypto').KeyPair>
    getAuth(
      discoveryKey: Buffer,
    ): Promise<{ manifest: { signers: { publicKey: Buffer }[] } | null } | null>
    replicate(connection: Duplex): Duplex
    replicate(initiator: boolean): Duplex
    close(): Promise<void>
  }
}

declare module 'fs-native-extensions' {
  export function tryLock(fd: number): boolean
}

declare module 'hyperdrive' {
  import type { EventEmitter } from 'node:events'
  import type Corestore from 'corestore'
  import type { Readable, Writable } from 'streamx'

  export interface BlobId {
    blockOffset: number
    blockLength: number
    byteLength: number
    blockMap?: boolean
  }

  export interface Hyperblobs {
    core: {
      writable: boolean
      has(start: number, end: number): Promise<boolean>
      clear(start: number, end: number): Promise<unknown>
    }
    getByteLength(blob: BlobId): Promise<number>
    getBlockMap(blob: BlobId): Promise<{ blocks: { index: number }[] } | null>
  }

  interface Entry {
    key: string
    value: { blob: BlobId | null }
  }
  export default class Hyperdrive {
    constructor(store: Corestore, key?: Buffer)
    readonly key: Buffer
    readonly discoveryKey: Buffer
    readonly writable: boolean
    readonly version: number
    readonly core: EventEmitter & {
      findingPeers(): () => void
      length: number
      readonly peers: readonly unknown[]
    }
    ready(): Promise<void>
    close(): Promise<void>
    update(options: { wait: boolean }): Promise<boolean>
    entry(path: string, options: { wait: boolean }): Promise<Entry | null>
    get(path: string, options: { wait: boolean }): Promise<Buffer | null>
    put(path: string, data: Buffer): Promise<void>
    del(path: string): Promise<void>
    has(path: string): Promise<boolean>
    getBlobs(): Promise<Hyperblobs>
    list(path: string, options: { recursive: boolean; wait: boolean }): AsyncIterable<Entry>
    createWriteStream(path: string, options: { dedup: boolean }): Writable
    createReadStream(path: string, options: { wait: boolean }): Readable
  }
}

declare module 'hyperswarm' {
  import type { KeyPair } from 'hypercore-crypto'
  import type { Duplex } from 'streamx'
  export interface PeerConnection extends Duplex {
    remotePublicKey: Buffer
  }
  export type Bootstrap = Array<string | { host: string; port: number }>
  export default class Hyperswarm {
    constructor(options: {
      keyPair: KeyPair
      bootstrap?: Bootstrap
      firewall: (publicKey: Buffer) => boolean
    })
    connections: Set<PeerConnection>
    peers: Map<string, { ban(value: boolean): void }>
    on(event: 'connection', listener: (connection: PeerConnection) => void): this
    on(event: 'error', listener: (error: Error) => void): this
    join(
      topic: Buffer,
      options: { server: boolean; client: boolean },
    ): { flushed(): Promise<boolean> }
    joinPeer(key: Buffer): void
    leavePeer(key: Buffer): void
    flush(): Promise<void>
    destroy(): Promise<void>
  }
}
