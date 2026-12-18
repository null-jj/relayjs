import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { initRegistry } from '@relayjs/core'
import { deferCleanup } from '../../../test/helpers/cleanup.js'
import { dialogCommand } from '../backend-dist/dialogs.js'
import { DesktopSession } from '../backend-dist/session.js'
import { defaultState, readState, validatePreferences, writeState } from '../backend-dist/state.js'

const request = (operation, fields = {}) => ({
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
  ...fields,
})
async function setup(t) {
  const directory = await mkdtemp(join(tmpdir(), 'relay-roadmap-'))
  deferCleanup(t, () => rm(directory, { recursive: true, force: true }))
  return directory
}
async function run(session, operation, fields) {
  const events = []
  await session.execute(request(operation, fields), (event) => events.push(event))
  return events
}
test('native picker paths and secrets stay out of persisted history', async (t) => {
  const directory = await setup(t)
  const stateDirectory = join(directory, 'state')
  const picked = join(directory, '日本語 file.bin')
  const dialogs = []
  const session = new DesktopSession({
    stateDirectory,
    dialog: async (kind) => {
      dialogs.push(kind)
      return picked
    },
  })
  deferCleanup(t, () => session.close())
  assert.equal(
    (await run(session, 'choose_source', { source: 'unfinished-relative-path' }))[0].value,
    picked,
  )
  await run(session, 'preferences', { source: 'unfinished-relative-path' })
  assert.deepEqual(dialogs, ['open'])
  assert.ok(!(await readFile(join(stateDirectory, 'desktop.json'), 'utf8')).includes(picked))
  for (const platform of ['linux', 'win32', 'darwin']) {
    const [file, args] = dialogCommand('password', platform)
    assert.ok(file && args.length)
    assert.ok(!args.join(' ').includes(picked))
  }
})
test('legacy state migrates and crash-interrupted transfers remain explicit', async (t) => {
  const directory = await setup(t)
  await writeFile(join(directory, 'desktop.json'), JSON.stringify({ store: '' }))
  const state = await readState(directory)
  state.history.push({
    id: 'a'.repeat(16),
    registryKey: 'b'.repeat(64),
    operation: 'fetch',
    status: 'running',
    started: new Date().toISOString(),
    message: 'In progress',
    request: request('fetch'),
  })
  await writeState(directory, state)
  assert.equal((await readState(directory)).history[0].status, 'interrupted')
  await writeFile(
    join(directory, 'desktop.json'),
    JSON.stringify({ ...defaultState(), version: 99 }),
  )
  await assert.rejects(readState(directory), /different application version/)
})
test('failed transfer retry preserves no-overwrite and completed history', async (t) => {
  const directory = await setup(t)
  const stateDirectory = join(directory, 'state')
  const session = new DesktopSession({ stateDirectory })
  deferCleanup(t, () => session.close())
  await run(session, 'create')
  const source = join(directory, 'file.bin')
  await writeFile(source, 'hello')
  await run(session, 'publish', { source, name: 'demo', version: '1' })
  const destination = join(directory, 'out.bin')
  await writeFile(destination, 'existing')
  await assert.rejects(run(session, 'fetch', { name: 'demo', version: '1', destination }))
  const history = await run(session, 'history')
  const failed = history.find((event) => event.kind === 'history' && event.status === 'failed')
  assert.ok(failed)
  await assert.rejects(run(session, 'retry', { taskId: failed.id }))
  assert.equal(await readFile(destination, 'utf8'), 'existing')
  await rm(destination)
  await run(session, 'retry', { taskId: failed.id })
  assert.equal(await readFile(destination, 'utf8'), 'hello')
  assert.equal((await readState(stateDirectory)).history.at(-1).status, 'completed')
})
test('settings reject invalid endpoints and budgets and persist after reopen', async (t) => {
  const directory = await setup(t)
  for (const value of ['-1', '0', '2.5', '9007199254740992'])
    assert.throws(() => validatePreferences('', value))
  for (const host of ['https://example.org', 'host:99999', 'host:0'])
    assert.throws(() => validatePreferences(host, ''))
  const session = new DesktopSession({ stateDirectory: directory })
  await run(session, 'preferences', { bootstrap: '127.0.0.1:49737', quotaBytes: '1024' })
  await session.close()
  assert.equal((await readState(directory)).quotaBytes, '1024')
})
test('updates use injected authenticated provider without executing the staged file', async (t) => {
  const directory = await setup(t)
  let staged = false
  const session = new DesktopSession({
    stateDirectory: directory,
    updater: {
      check: async () => ({ available: true, version: '2.0.0' }),
      stage: async () => {
        staged = true
        return { version: '2.0.0', archivePath: '/private/update.zip' }
      },
    },
  })
  deferCleanup(t, () => session.close())
  assert.match((await run(session, 'update_check'))[0].message, /2.0.0/)
  assert.match((await run(session, 'update_stage'))[0].message, /installer/)
  assert.equal(staged, true)
})

test('desktop encrypted backup recovers publisher without persisting a passphrase', async (t) => {
  const directory = await setup(t)
  const stateDirectory = join(directory, 'state')
  const archive = join(directory, 'registry.relaybackup')
  const recovered = join(directory, 'recovered')
  const password = 'correct horse battery staple'
  let answers = [archive, password]
  const session = new DesktopSession({ stateDirectory, dialog: async () => answers.shift() })
  deferCleanup(t, () => session.close())
  const original = (await run(session, 'create')).find((event) => event.kind === 'state')
  const source = join(directory, 'file.txt')
  await writeFile(source, 'restorable')
  await run(session, 'publish', { source, name: 'recovery', version: '1' })
  await run(session, 'backup')
  assert.ok(!(await readFile(archive)).includes(Buffer.from('restorable')))
  assert.ok(!(await readFile(join(stateDirectory, 'desktop.json'), 'utf8')).includes(password))
  answers = [archive, password]
  await run(session, 'restore', { store: recovered })
  const opened = (await run(session, 'open', { store: recovered })).find(
    (event) => event.kind === 'state',
  )
  assert.equal(opened.registryKey, original.registryKey)
  assert.equal(opened.identity, original.identity)
  assert.equal(opened.writable, true)
  await run(session, 'publish', { source, name: 'recovery', version: '2' })
  const destination = join(directory, 'restored.txt')
  await run(session, 'fetch', { name: 'recovery', version: '1', destination })
  assert.equal(await readFile(destination, 'utf8'), 'restorable')
})

test('storage preflight failure records history and leaves the publisher usable', async (t) => {
  const directory = await setup(t)
  const session = new DesktopSession({ stateDirectory: join(directory, 'state') })
  deferCleanup(t, () => session.close())
  await run(session, 'create')
  await run(session, 'preferences', { quotaBytes: '1' })
  const source = join(directory, 'input')
  await writeFile(source, 'content')
  await assert.rejects(
    run(session, 'publish', { source, name: 'budget', version: '1' }),
    /budget|storage|limit/i,
  )
  await run(session, 'preferences', { quotaBytes: '' })
  await run(session, 'publish', { source, name: 'budget', version: '1' })
  assert.equal(
    (await run(session, 'history')).filter((event) => event.kind === 'history').length,
    2,
  )
})

test('future desktop state remains untouched across multiple rejected requests', async (t) => {
  const directory = await setup(t)
  const path = join(directory, 'desktop.json')
  const bytes = JSON.stringify({ ...defaultState(), version: 99 })
  await writeFile(path, bytes)
  const session = new DesktopSession({ stateDirectory: directory })
  deferCleanup(t, () => session.close())
  for (const operation of ['status', 'preferences', 'create'])
    await assert.rejects(run(session, operation), /different application version/)
  assert.equal(await readFile(path, 'utf8'), bytes)
})

test('wrong-store requests cannot become retryable transfers in the open registry', async (t) => {
  const directory = await setup(t)
  const session = new DesktopSession({ stateDirectory: join(directory, 'state') })
  deferCleanup(t, () => session.close())
  await run(session, 'create')
  await assert.rejects(
    run(session, 'publish', {
      store: join(directory, 'other'),
      source: join(directory, 'input'),
      name: 'wrong',
      version: '1',
    }),
    /Open this store/,
  )
  assert.equal(
    (await run(session, 'history')).filter((event) => event.kind === 'history').length,
    0,
  )
})

test('retry refuses a replacement registry at the same directory', async (t) => {
  const directory = await setup(t)
  const session = new DesktopSession({ stateDirectory: join(directory, 'state') })
  deferCleanup(t, () => session.close())
  const store = join(directory, 'registry')
  await run(session, 'create', { store })
  await assert.rejects(
    run(session, 'publish', { source: join(directory, 'missing'), name: 'test', version: '1' }),
  )
  const task = (await run(session, 'history')).find((event) => event.kind === 'history')
  await run(session, 'close')
  await rm(store, { recursive: true })
  const replacement = await initRegistry(store)
  await replacement.close()
  await run(session, 'open', { store })
  await assert.rejects(run(session, 'retry', { taskId: task.id }), /original transfer registry/)
})

test('only one desktop session owns persisted state at a time', async (t) => {
  const directory = await setup(t)
  const first = new DesktopSession({ stateDirectory: directory })
  const second = new DesktopSession({ stateDirectory: directory })
  deferCleanup(t, () => first.close())
  deferCleanup(t, () => second.close())
  await run(first, 'status')
  await assert.rejects(
    run(second, 'preferences', { quotaBytes: '1' }),
    /already using this state directory/,
  )
  assert.equal((await readState(directory)).quotaBytes, '')
  await first.close()
  await run(second, 'preferences', { quotaBytes: '1024' })
  assert.equal((await readState(directory)).quotaBytes, '1024')
})

test('desktop paths must be absolute and writable data stays outside installation', async (t) => {
  const directory = await setup(t)
  const applicationDirectory = join(directory, 'application')
  await mkdir(applicationDirectory)
  const session = new DesktopSession({
    stateDirectory: join(directory, 'state'),
    applicationDirectory,
  })
  deferCleanup(t, () => session.close())
  await assert.rejects(run(session, 'create', { store: 'relative-registry' }), /absolute store/)
  await assert.rejects(
    run(session, 'create', { store: join(applicationDirectory, 'registry') }),
    /outside the application/,
  )
  await run(session, 'create')
  const source = join(directory, 'input')
  await writeFile(source, 'data')
  await run(session, 'publish', { source, name: 'paths', version: '1' })
  await assert.rejects(
    run(session, 'fetch', {
      name: 'paths',
      version: '1',
      destination: join(applicationDirectory, 'output'),
    }),
    /outside the application/,
  )
})

test('failed settings persistence leaves the active preferences unchanged', async (t) => {
  const directory = await setup(t)
  const session = new DesktopSession({ stateDirectory: directory })
  deferCleanup(t, () => session.close())
  await run(session, 'status')
  const path = join(directory, 'desktop.json')
  const original = await readFile(path)
  await rm(path)
  await mkdir(path)
  await assert.rejects(run(session, 'preferences', { quotaBytes: '1' }))
  await rm(path, { recursive: true })
  await writeFile(path, original)
  const prefs = (await run(session, 'status')).find((event) => event.kind === 'preferences')
  assert.equal(prefs.quotaBytes, '')
})

test('a portable desktop protects installed and previous app directories for every writable action', async (t) => {
  const directory = await setup(t)
  const portable = join(directory, 'portable')
  const installed = join(directory, 'installed')
  const previous = installed + '.previous'
  await mkdir(portable)
  await mkdir(previous)
  let answer = join(previous, 'backup.relay')
  const questions = []
  const session = new DesktopSession({
    stateDirectory: join(directory, 'state'),
    applicationDirectory: portable,
    protectedApplicationDirectories: [installed, previous],
    dialog: async (kind) => {
      questions.push(kind)
      return answer
    },
  })
  deferCleanup(t, () => session.close())
  await assert.rejects(
    run(session, 'create', { store: join(installed, 'registry') }),
    /outside the application/,
  )
  await assert.rejects(
    run(session, 'create', { store: join(previous, 'registry') }),
    /outside the application/,
  )
  await run(session, 'create')
  await assert.rejects(run(session, 'backup'), /outside the application/)
  assert.deepEqual(questions, ['save'])
  const source = join(directory, 'input')
  await writeFile(source, 'keep outside app folders')
  await run(session, 'publish', { source, name: 'paths', version: '1' })
  for (const root of [installed, previous]) {
    await assert.rejects(
      run(session, 'fetch', { name: 'paths', version: '1', destination: join(root, 'output') }),
      /outside the application/,
    )
  }
  answer = source
  questions.length = 0
  await assert.rejects(
    run(session, 'restore', { store: join(previous, 'recovered') }),
    /outside the application/,
  )
  assert.deepEqual(questions, [])
})

test('an unsafe saved selection can be replaced by explicitly opening a relocated registry', async (t) => {
  const directory = await setup(t)
  const previous = join(directory, 'app.previous')
  const oldStore = join(previous, 'registry')
  const movedStore = join(directory, 'relocated-registry')
  const registry = await initRegistry(oldStore)
  const key = registry.key
  await registry.close()
  const stateDirectory = join(directory, 'state')
  await mkdir(stateDirectory)
  const path = join(stateDirectory, 'desktop.json')
  const saved = JSON.stringify({ ...defaultState(), store: oldStore })
  await writeFile(path, saved)
  const session = new DesktopSession({
    stateDirectory,
    protectedApplicationDirectories: [previous],
  })
  deferCleanup(t, () => session.close())
  await assert.rejects(run(session, 'status'), /outside the application/)
  assert.equal(await readFile(path, 'utf8'), saved)
  await rename(oldStore, movedStore)
  await assert.rejects(
    run(session, 'open', { store: join(directory, 'missing') }),
    /No registry initialized/,
  )
  assert.equal(await readFile(path, 'utf8'), saved)
  const state = (await run(session, 'open', { store: movedStore })).find(
    (event) => event.kind === 'state',
  )
  assert.equal(state.registryKey, key)
  assert.equal(state.writable, true)
  assert.equal(JSON.parse(await readFile(path, 'utf8')).store, movedStore)
})
