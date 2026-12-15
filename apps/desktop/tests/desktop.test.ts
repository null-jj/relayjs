import assert from 'node:assert/strict'
import test from 'node:test'
import { findWidget, NativeApp } from '../.native/sdk/packages/core/testing/index.ts'
import { encodeEvent } from '../backend-dist/protocol.js'

const bytes = (value: string) => Buffer.from(value)
const state = {
  kind: 'state' as const,
  store: '/registry',
  registryKey: 'a'.repeat(64),
  identity: 'b'.repeat(64),
  writable: true,
  seeding: false,
  artifactTotal: 1,
  peerTotal: 0,
  artifactOffset: 0,
  peerOffset: 0,
}

async function opened(app: NativeApp) {
  const boot = await app.snapshot()
  assert.equal(boot.effects.spawns.length, 1)
  const key = boot.effects.spawns[0].key
  assert.equal(Buffer.from(boot.effects.spawns[0].argv[0]).toString(), 'relayjs-node')
  await app.streamLine(key, bytes(encodeEvent(state).trimEnd()))
  await app.streamLine(
    key,
    bytes(
      encodeEvent({
        kind: 'artifact',
        name: 'app',
        version: '1',
        filename: 'app.zip',
        size: 1024,
        sha256: 'c'.repeat(64),
      }).trimEnd(),
    ),
  )
  await app.streamLine(key, bytes(encodeEvent({ kind: 'done', message: 'Ready' }).trimEnd()))
  return app.spawnExit(key)
}

test('native screens select artifacts, navigate, and keep user fields intact', async () => {
  const app = await NativeApp.start({ width: 1180, height: 820 })
  try {
    let snapshot = await opened(app)
    assert.equal(snapshot.model.connected, true)
    snapshot = await app.click(findWidget(snapshot, { role: 'listitem', name: 'app@1' }))
    assert.deepEqual(snapshot.model.name, {
      text: [...bytes('app')],
      selection: { anchor: 3, focus: 3 },
      composition: null,
    })
    snapshot = await app.click(findWidget(snapshot, { role: 'button', name: 'Publish' }))
    assert.ok(snapshot.widgets.some((widget) => widget.name === 'Publish file'))
    snapshot = await app.click(findWidget(snapshot, { role: 'button', name: 'Registry' }))
    assert.ok(snapshot.widgets.some((widget) => widget.name === 'Open existing'))
    await app.verifyReplay()
  } finally {
    await app.close()
  }
})

test('native cancellation retires the worker and output loss remains visible', async () => {
  const app = await NativeApp.start({ width: 1180, height: 820 })
  try {
    let snapshot = await opened(app)
    snapshot = await app.click(findWidget(snapshot, { role: 'button', name: 'Sync' }))
    assert.equal(snapshot.effects.spawns.length, 1)
    const key = snapshot.effects.spawns[0].key
    snapshot = await app.streamLine(key, bytes('progress\t30\t30\t30'), { droppedBefore: 1 })
    assert.equal(snapshot.model.failed, true)
    assert.match(Buffer.from(snapshot.model.notice as number[]).toString(), /interrupted/)
    snapshot = await app.click(findWidget(snapshot, { role: 'button', name: 'Cancel' }))
    assert.equal(snapshot.model.work, 'idle')
    assert.equal(snapshot.effects.spawns.length, 0)
    await app.verifyReplay()
  } finally {
    await app.close()
  }
})

test('publish form sends exact paths and retains input after a backend error', async () => {
  const app = await NativeApp.start({ width: 1180, height: 820 })
  try {
    let snapshot = await opened(app)
    snapshot = await app.click(findWidget(snapshot, { role: 'button', name: 'Publish' }))
    snapshot = await app.setText(
      findWidget(snapshot, { role: 'textbox', name: 'Source file path' }),
      '/tmp/My files/日本語.zip',
    )
    snapshot = await app.setText(
      findWidget(snapshot, { role: 'textbox', name: 'Publish artifact name' }),
      'desktop-app',
    )
    snapshot = await app.setText(
      findWidget(snapshot, { role: 'textbox', name: 'Publish version' }),
      '1.2.3',
    )
    snapshot = await app.click(findWidget(snapshot, { role: 'button', name: 'Publish file' }))
    const request = snapshot.effects.spawns[0]
    assert.ok(request)
    const fields = Buffer.from(request.stdin).toString('ascii').split('\n')
    assert.equal(fields[0], 'publish')
    assert.equal(Buffer.from(fields[4], 'hex').toString(), '/tmp/My files/日本語.zip')
    assert.equal(Buffer.from(fields[5], 'hex').toString(), 'desktop-app')
    await app.streamLine(
      request.key,
      bytes(encodeEvent({ kind: 'error', message: 'Version already exists' }).trimEnd()),
    )
    snapshot = await app.spawnExit(request.key, 1)
    assert.equal(snapshot.model.failed, true)
    assert.match(Buffer.from(snapshot.model.notice as number[]).toString(), /already exists/)
    await app.verifyReplay()
  } finally {
    await app.close()
  }
})

test('native picker results, settings and history preserve effect boundaries', async () => {
  const app = await NativeApp.start({ width: 1180, height: 820, timeoutMs: 30000 })
  try {
    let snapshot = await opened(app)
    snapshot = await app.click(findWidget(snapshot, { role: 'button', name: 'Publish' }))
    snapshot = await app.click(findWidget(snapshot, { role: 'button', name: 'Choose source file' }))
    let key = snapshot.effects.spawns[0].key
    assert.equal(
      Buffer.from(snapshot.effects.spawns[0].stdin).toString().split('\n')[0],
      'choose_source',
    )
    await app.streamLine(
      key,
      bytes(
        encodeEvent({ kind: 'field', field: 'source', value: '/tmp/日本語 file.zip' }).trimEnd(),
      ),
    )
    await app.streamLine(key, bytes(encodeEvent({ kind: 'done', message: 'Ready' }).trimEnd()))
    snapshot = await app.spawnExit(key)
    assert.deepEqual((snapshot.model.source as { text: number[] }).text, [
      ...bytes('/tmp/日本語 file.zip'),
    ])
    snapshot = await app.click(findWidget(snapshot, { role: 'button', name: 'Settings' }))
    snapshot = await app.setText(
      findWidget(snapshot, { role: 'textbox', name: 'Storage budget in bytes' }),
      '1048576',
    )
    snapshot = await app.click(findWidget(snapshot, { role: 'button', name: 'Save settings' }))
    key = snapshot.effects.spawns[0].key
    const fields = Buffer.from(snapshot.effects.spawns[0].stdin).toString().split('\n')
    assert.equal(Buffer.from(fields[11], 'hex').toString(), '1048576')
    await app.streamLine(key, bytes(encodeEvent({ kind: 'done', message: 'Ready' }).trimEnd()))
    await app.spawnExit(key)
    snapshot = await app.click(
      findWidget(await app.snapshot(), { role: 'button', name: 'Transfer history' }),
    )
    key = snapshot.effects.spawns[0].key
    await app.streamLine(
      key,
      bytes(
        encodeEvent({
          kind: 'history',
          id: 'a'.repeat(16),
          operation: 'fetch',
          status: 'interrupted',
          started: '2026-12-15',
          message: 'Interrupted',
        }).trimEnd(),
      ),
    )
    await app.streamLine(key, bytes(encodeEvent({ kind: 'done', message: 'Ready' }).trimEnd()))
    snapshot = await app.spawnExit(key)
    snapshot = await app.click(
      findWidget(snapshot, { role: 'listitem', name: 'fetch · interrupted · 2026-12-15' }),
    )
    snapshot = await app.click(
      findWidget(snapshot, { role: 'button', name: 'Retry selected transfer' }),
    )
    assert.equal(Buffer.from(snapshot.effects.spawns[0].stdin).toString().split('\n')[0], 'retry')
    await app.verifyReplay()
  } finally {
    await app.close()
  }
})
