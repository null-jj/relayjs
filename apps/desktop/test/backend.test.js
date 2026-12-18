import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtemp, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { deferCleanup } from '../../../test/helpers/cleanup.js'
import { startIpcServer } from '../backend-dist/ipc.js'
import { encodeEvent, parseRequest } from '../backend-dist/protocol.js'
import { DesktopSession } from '../backend-dist/session.js'
import { transferFiles } from '../backend-dist/transfers.js'

const request = (operation, overrides = {}) => ({
  operation,
  store: '',
  registryKey: '',
  peer: '',
  source: '',
  name: '',
  version: '',
  destination: '',
  artifactOffset: '',
  peerOffset: '',
  ...overrides,
})
const options = (directory) => ({
  stateDirectory: join(directory, 'settings'),
  bootstrap: ['127.0.0.1:9'],
  timeoutMs: 2000,
})
async function execute(session, operation, values) {
  const events = []
  await session.execute(request(operation, values), (event) => events.push(event))
  return events
}
async function setup(t) {
  const directory = await mkdtemp(join(tmpdir(), 'relay-desktop-test-'))
  deferCleanup(t, () => rm(directory, { recursive: true, force: true }))
  return directory
}

test('persistent publisher supports binary publish, fetch, trust and safe selection', async (t) => {
  const directory = await setup(t)
  let session = new DesktopSession(options(directory))
  deferCleanup(t, () => session.close())
  const created = await execute(session, 'create')
  const state = created[0]
  assert.equal(state.kind, 'state')
  assert.equal(state.writable, true)
  const peer = randomBytes(32).toString('hex')
  assert.equal((await execute(session, 'trust', { peer }))[0].peerTotal, 1)
  const source = join(directory, 'binary.dat')
  const contents = Buffer.from([0, 255, 128, 13, 10, 0, 1])
  await writeFile(source, contents)
  let events = await execute(session, 'publish', { source, name: 'binary', version: '1' })
  assert.equal(events.find((event) => event.kind === 'state').artifactTotal, 1)
  assert.equal(events.find((event) => event.kind === 'artifact').size, contents.length)
  const verified = events.find(
    (event) => event.kind === 'progress' && event.message === 'Artifact verified',
  )
  assert.equal(verified.done, contents.length)
  assert.equal(verified.total, contents.length)
  await assert.rejects(
    execute(session, 'publish', { source, name: 'binary', version: '1' }),
    /already exists/,
  )
  const destination = join(directory, 'out.dat')
  await execute(session, 'fetch', { name: 'binary', version: '1', destination })
  assert.deepEqual(await readFile(destination), contents)
  await assert.rejects(
    execute(session, 'fetch', { name: 'binary', version: '1', destination }),
    /already exists/,
  )
  await execute(session, 'mirror', { name: 'binary', version: '1' })
  await assert.rejects(
    execute(session, 'open', { store: join(directory, 'missing') }),
    /No registry/,
  )
  assert.equal((await execute(session, 'status'))[0].registryKey, state.registryKey)
  await session.close()
  session = new DesktopSession(options(directory))
  events = await execute(session, 'status')
  assert.equal(events[0].registryKey, state.registryKey)
  assert.equal(events[0].peerTotal, 1)
  await execute(session, 'untrust', { peer })
  assert.equal((await execute(session, 'status'))[0].peerTotal, 0)
  if (process.platform !== 'win32')
    assert.equal((await stat(join(directory, 'settings', 'desktop.json'))).mode & 0o777, 0o600)
  const reader = new DesktopSession({
    ...options(directory),
    stateDirectory: join(directory, 'reader-settings'),
  })
  deferCleanup(t, () => reader.close())
  await execute(reader, 'join', { registryKey: state.registryKey })
  await assert.rejects(
    execute(reader, 'publish', { source, name: 'blocked', version: '1' }),
    /publisher/,
  )
})

test('a failed trust removal blocks sharing after desktop maintenance reopens the registry', async (t) => {
  const directory = await setup(t)
  const archive = join(directory, 'backup.relay')
  const restoredStore = join(directory, 'restored')
  const session = new DesktopSession({
    ...options(directory),
    timeoutMs: 20_000,
    dialog: async (kind) => (kind === 'password' ? 'a separate recovery password' : archive),
  })
  deferCleanup(t, () => session.close())
  const [{ store, identity }] = await execute(session, 'create')
  const peer = randomBytes(32).toString('hex')
  await execute(session, 'trust', { peer })
  await execute(session, 'backup')
  assert.equal((await execute(session, 'seed_start'))[0].seeding, true)

  const config = join(store, 'registry.json')
  const saved = join(store, 'registry.saved')
  await rename(config, saved)
  try {
    await assert.rejects(execute(session, 'untrust', { peer }), /trust removal could not be saved/)
  } finally {
    await rename(saved, config)
  }

  await execute(session, 'cleanup_preview')
  assert.equal((await execute(session, 'status'))[0].seeding, false)
  await execute(session, 'restore', { store: restoredStore })
  assert.equal((await execute(session, 'open', { store: restoredStore }))[0].identity, identity)
  assert.equal((await execute(session, 'untrust', { peer }))[0].peerTotal, 0)
  await execute(session, 'open', { store })
  await assert.rejects(execute(session, 'seed_start'), /retry removing peer trust/i)
  assert.equal((await execute(session, 'untrust', { peer }))[0].peerTotal, 0)
  assert.equal((await execute(session, 'seed_start'))[0].seeding, true)
})

test('pipe authentication, malformed data and short-lived client protocol', async (t) => {
  const directory = await setup(t)
  const session = new DesktopSession(options(directory))
  const pipe =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\relay-test-${randomBytes(8).toString('hex')}`
      : join(directory, 'ipc.sock')
  const token = randomBytes(32).toString('hex')
  const server = await startIpcServer({ session, pipe, token })
  deferCleanup(t, () => server.close())
  async function raw(value) {
    return new Promise((resolve, reject) => {
      const socket = createConnection(pipe)
      let text = ''
      socket.on('connect', () => socket.write(value))
      socket.on('data', (chunk) => {
        text += chunk
      })
      socket.on('error', reject)
      socket.on('end', () =>
        resolve(
          text
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line)),
        ),
      )
    })
  }
  assert.match(
    (await raw(JSON.stringify({ token: 'wrong', request: request('create') }) + '\n'))[0].message,
    /authentication/,
  )
  assert.equal((await raw('{bad}\n'))[0].kind, 'error')
  assert.equal(
    (await raw(JSON.stringify({ token, request: { ...request('status'), extra: true } }) + '\n'))[0]
      .kind,
    'error',
  )
  assert.equal(
    (await raw(JSON.stringify({ token, request: request('create') }) + '\n')).at(-1).kind,
    'done',
  )
  const result = await new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [fileURLToPath(new URL('../backend-dist/client.js', import.meta.url))],
      { env: { ...process.env, RELAY_DESKTOP_PIPE: pipe, RELAY_DESKTOP_TOKEN: token } },
    )
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.on('error', reject)
    child.on('exit', (code) => resolve({ code, stdout, stderr }))
    child.stdin.end('status\n' + Array(9).fill('').join('\n') + '\n')
  })
  assert.equal(result.code, 0, result.stderr)
  assert.match(result.stdout, /^state\t/)
  assert.match(result.stdout, /\ndone\t/)
  assert.ok(result.stdout.split('\n').every((line) => Buffer.byteLength(line) <= 4096))
})

test('request boundary rejects invalid offsets, types and operations', () => {
  assert.throws(() => parseRequest(request('surprise')), /operation/)
  assert.throws(() => parseRequest(request('status', { artifactOffset: '-1' })), /offset/)
  assert.throws(() => parseRequest(request('status', { peer: 123 })), /peer/)
  assert.ok(
    encodeEvent({ kind: 'error', message: 'hello\nworld' }).includes('68656c6c6f0a776f726c64'),
  )
})

test('queued aborted requests do not mutate and session can stop seeding', async (t) => {
  const directory = await setup(t)
  const session = new DesktopSession(options(directory))
  deferCleanup(t, () => session.close())
  await execute(session, 'create')
  const controller = new AbortController()
  controller.abort(new Error('Queued cancellation'))
  await assert.rejects(
    session.execute(
      request('trust', { peer: randomBytes(32).toString('hex') }),
      () => {},
      controller.signal,
    ),
    /Queued cancellation/,
  )
  assert.equal((await execute(session, 'status'))[0].peerTotal, 0)
  // Swarm teardown can take several seconds even with a deliberately offline bootstrap.
  const seeder = new DesktopSession({
    ...options(directory),
    stateDirectory: join(directory, 'seeder'),
    timeoutMs: 30_000,
  })
  deferCleanup(t, () => seeder.close())
  await execute(seeder, 'create')
  assert.equal((await execute(seeder, 'seed_start'))[0].seeding, true)
  assert.equal((await execute(seeder, 'seed_stop'))[0].seeding, false)
  assert.equal((await execute(session, 'status'))[0].writable, true)
})

test('active reader cancellation releases pending core reads before queued trust executes', async (t) => {
  const directory = await setup(t)
  const publisher = new DesktopSession(options(directory))
  deferCleanup(t, () => publisher.close())
  const key = (await execute(publisher, 'create'))[0].registryKey
  const reader = new DesktopSession({
    ...options(directory),
    stateDirectory: join(directory, 'reader-cancel'),
    timeoutMs: 30_000,
  })
  deferCleanup(t, () => reader.close())
  await execute(reader, 'join', { registryKey: key })
  const controller = new AbortController()
  let started
  const starting = new Promise((resolve) => {
    started = resolve
  })
  const transfer = reader.execute(
    request('mirror', { name: 'missing', version: '1' }),
    (event) => {
      if (event.kind === 'progress') started()
    },
    controller.signal,
  )
  await starting
  const peer = randomBytes(32).toString('hex')
  const queued = execute(reader, 'trust', { peer })
  controller.abort(new Error('Transfer cancelled'))
  await assert.rejects(transfer, /Transfer cancelled/)
  assert.equal((await queued)[0].peerTotal, 1)
  assert.equal((await execute(reader, 'status'))[0].registryKey, key)
})

test('snapshot pages are capped at 25 and preserve independent offsets', async (t) => {
  const directory = await setup(t)
  const session = new DesktopSession(options(directory))
  deferCleanup(t, () => session.close())
  await execute(session, 'create')
  for (let i = 0; i < 27; i++)
    await execute(session, 'trust', { peer: i.toString(16).padStart(64, '0') })
  const first = await execute(session, 'status')
  assert.equal(first.filter((event) => event.kind === 'peer').length, 25)
  assert.equal(first[0].peerTotal, 27)
  const second = await execute(session, 'status', { peerOffset: '25' })
  assert.equal(second.filter((event) => event.kind === 'peer').length, 2)
  assert.equal(second[0].peerOffset, 25)
})

test('killing an IPC client cancels its transfer and drains a queued request', async (t) => {
  const directory = await setup(t)
  const publisher = new DesktopSession(options(directory))
  deferCleanup(t, () => publisher.close())
  const key = (await execute(publisher, 'create'))[0].registryKey
  const session = new DesktopSession({
    ...options(directory),
    stateDirectory: join(directory, 'ipc-reader'),
    timeoutMs: 30_000,
  })
  await execute(session, 'join', { registryKey: key })
  const pipe =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\relay-kill-${randomBytes(8).toString('hex')}`
      : join(directory, 'kill.sock')
  const token = randomBytes(32).toString('hex')
  const server = await startIpcServer({ session, pipe, token })
  deferCleanup(t, () => server.close())
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL('../backend-dist/client.js', import.meta.url))],
    { env: { ...process.env, RELAY_DESKTOP_PIPE: pipe, RELAY_DESKTOP_TOKEN: token } },
  )
  deferCleanup(t, () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  })
  const started = new Promise((resolve, reject) => {
    let stdout = ''
    child.stdout.on('data', (chunk) => {
      stdout += chunk
      if (stdout.includes('progress\t')) resolve()
    })
    child.on('error', reject)
    child.on('exit', () => reject(new Error('Client exited before starting transfer')))
  })
  child.stdin.end(
    ['mirror', '', '', '', '', 'missing', '1', '', '', '']
      .map((value, i) => (i ? Buffer.from(value).toString('hex') : value))
      .join('\n') + '\n',
  )
  await started
  const peer = randomBytes(32).toString('hex')
  const queued = execute(session, 'trust', { peer })
  child.kill('SIGKILL')
  assert.equal((await queued)[0].peerTotal, 1)
  assert.equal((await execute(session, 'status'))[0].registryKey, key)
})

test('fresh read-only seed reports cached state without waiting for an online peer', async (t) => {
  const directory = await setup(t)
  const publisher = new DesktopSession(options(directory))
  deferCleanup(t, () => publisher.close())
  const key = (await execute(publisher, 'create'))[0].registryKey
  const reader = new DesktopSession({
    ...options(directory),
    stateDirectory: join(directory, 'fresh-seeder'),
    timeoutMs: 30_000,
  })
  deferCleanup(t, () => reader.close())
  await execute(reader, 'join', { registryKey: key })
  assert.equal((await execute(reader, 'seed_start'))[0].seeding, true)
  const status = (await execute(reader, 'status'))[0]
  assert.equal(status.writable, false)
  assert.equal(status.seeding, true)
  assert.equal(status.artifactTotal, 0)
  await execute(reader, 'seed_stop')
})

test('missing saved store can be replaced by a new explicit selection', async (t) => {
  const directory = await setup(t)
  const session = new DesktopSession(options(directory))
  const initial = (await execute(session, 'create'))[0].store
  await session.close()
  await rm(initial, { recursive: true, force: true })
  const replacement = new DesktopSession(options(directory))
  deferCleanup(t, () => replacement.close())
  const state = (await execute(replacement, 'create', { store: join(directory, 'replacement') }))[0]
  assert.equal(state.writable, true)
  assert.equal(state.store, join(directory, 'replacement'))
})

test('byte progress is throttled and completes only after integrity verification', async () => {
  const chunk = randomBytes(64 * 1024)
  const data = Buffer.concat(Array(12).fill(chunk))
  const manifest = { size: data.length, sha256: createHash('sha256').update(data).digest('hex') }
  const events = []
  const transfer = transferFiles(
    (event) => events.push({ event, time: Date.now() }),
    new AbortController().signal,
  )
  transfer.start()
  async function* source() {
    for (let i = 0; i < 12; i++) {
      await delay(100)
      yield chunk
    }
  }
  await transfer.files.verify(Readable.from(source()), manifest)
  assert.ok(events.some(({ event }) => event.done > 0 && event.done < event.total))
  assert.ok(events.every(({ event }) => event.done < manifest.size))
  for (let i = 1; i < events.length; i++) assert.ok(events[i].time - events[i - 1].time >= 490)
  transfer.complete()
  assert.equal(events.at(-1).event.done, data.length)
  assert.equal(events.at(-1).event.message, 'Artifact verified')
  const failures = []
  const corrupt = transferFiles((event) => failures.push(event), new AbortController().signal)
  corrupt.start()
  await assert.rejects(
    corrupt.files.verify(Readable.from([data]), { ...manifest, sha256: '0'.repeat(64) }),
    /integrity/,
  )
  assert.ok(failures.every((event) => event.message !== 'Artifact verified'))
})

test('desktop sessions replicate through isolated peers and retain persistent sharing across transfers', {
  timeout: 60_000,
}, async (t) => {
  const { default: createTestnet } = await import('@hyperswarm/testnet')
  const directory = await mkdtemp(join(tmpdir(), 'relay-desktop-peers-'))
  deferCleanup(t, () => rm(directory, { recursive: true, force: true }))
  const network = await createTestnet(3)
  deferCleanup(t, () => network.destroy())
  const publisher = new DesktopSession({
    stateDirectory: join(directory, 'publisher'),
    bootstrap: network.bootstrap,
    timeoutMs: 20_000,
  })
  deferCleanup(t, () => publisher.close())
  const reader = new DesktopSession({
    stateDirectory: join(directory, 'reader'),
    bootstrap: network.bootstrap,
    timeoutMs: 20_000,
  })
  deferCleanup(t, () => reader.close())

  async function run(session, operation, values) {
    try {
      return await execute(session, operation, values)
    } catch (error) {
      throw new Error(
        `${session === publisher ? 'Publisher' : 'Reader'} ${operation}: ${error.message}`,
        { cause: error },
      )
    }
  }

  const publisherState = (await run(publisher, 'create'))[0]
  const bytes = randomBytes(256 * 1024)
  const source = join(directory, 'release.bin')
  await writeFile(source, bytes)
  await run(publisher, 'publish', { source, name: 'release', version: '1' })
  const readerState = (await run(reader, 'join', { registryKey: publisherState.registryKey }))[0]
  await run(publisher, 'trust', { peer: readerState.identity })
  await run(reader, 'trust', { peer: publisherState.identity })
  assert.equal((await run(publisher, 'seed_start'))[0].seeding, true)

  const refreshed = await run(reader, 'refresh')
  assert.equal(refreshed.find((event) => event.kind === 'state').artifactTotal, 1)
  assert.equal(
    refreshed.find((event) => event.kind === 'artifact').sha256,
    createHash('sha256').update(bytes).digest('hex'),
  )
  assert.equal(refreshed.find((event) => event.kind === 'state').seeding, false)
  const destination = join(directory, 'downloaded.bin')
  const fetched = await run(reader, 'fetch', { name: 'release', version: '1', destination })
  assert.deepEqual(await readFile(destination), bytes)
  const completed = fetched.find(
    (event) => event.kind === 'progress' && event.message === 'Artifact verified',
  )
  assert.equal(completed.done, bytes.length)
  assert.equal(completed.total, bytes.length)
  assert.equal((await run(publisher, 'status'))[0].seeding, true)

  const stopped = (await run(publisher, 'seed_stop'))[0]
  assert.equal(stopped.seeding, false)
  assert.equal(stopped.writable, true)
  await run(publisher, 'close')
  // Fetch cached every verified byte, so mirror still succeeds after the
  // publisher has stopped sharing and closed its registry.
  assert.equal((await run(reader, 'mirror', { name: 'release', version: '1' })).at(-1).kind, 'done')
  assert.equal((await run(reader, 'close'))[0].registryKey, '')
})

test('publishing snapshot cancellation drains before queued mutations', {
  timeout: 5000,
}, async (t) => {
  const directory = await setup(t)
  const session = new DesktopSession(options(directory))
  deferCleanup(t, () => session.close())
  await execute(session, 'create')
  const source = join(directory, 'large-snapshot.bin')
  const file = await open(source, 'wx')
  try {
    await file.truncate(256 * 1024 * 1024)
  } finally {
    await file.close()
  }
  const controller = new AbortController()
  const transfer = session.execute(
    request('publish', { source, name: 'cancelled', version: '1' }),
    () => {},
    controller.signal,
  )
  const cancelled = assert.rejects(transfer, /Cancel publish snapshot/)
  const queued = execute(session, 'trust', { peer: randomBytes(32).toString('hex') })
  const timer = setTimeout(() => controller.abort(new Error('Cancel publish snapshot')), 5)
  try {
    await cancelled
  } finally {
    clearTimeout(timer)
  }
  const state = (await queued)[0]
  assert.equal(state.peerTotal, 1)
  assert.equal(state.artifactTotal, 0)
})

test('desktop publish rejects a FIFO without blocking later commands', {
  skip: process.platform === 'win32',
  timeout: 5000,
}, async (t) => {
  const directory = await setup(t)
  const session = new DesktopSession(options(directory))
  deferCleanup(t, () => session.close())
  await execute(session, 'create')
  const source = join(directory, 'input.fifo')
  await new Promise((resolve, reject) => {
    const child = spawn('mkfifo', [source])
    child.on('error', reject)
    child.on('exit', (code) =>
      code === 0 ? resolve() : reject(new Error(`mkfifo exited ${code}`)),
    )
  })
  await assert.rejects(
    execute(session, 'publish', { source, name: 'fifo', version: '1' }),
    /regular file/,
  )
  assert.equal((await execute(session, 'status'))[0].artifactTotal, 0)
})
