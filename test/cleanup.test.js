import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { deferCleanup } from './helpers/cleanup.js'

const run = promisify(execFile)

test('test cleanup releases the real registry lock before removing its directory', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'relay-cleanup-order-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const core = new URL('../packages/core/dist/index.js', import.meta.url).href
  const cleanup = new URL('./helpers/cleanup.js', import.meta.url).href
  const script = `
    import test from 'node:test'
    import { deferCleanup } from ${JSON.stringify(cleanup)}
    import { rm } from 'node:fs/promises'
    import { initRegistry, openRegistry } from ${JSON.stringify(core)}
    test('registry teardown fixture', async t => {
      const directory = process.argv[1]
      const registry = await initRegistry(directory)
      deferCleanup(t, async () => {
        const reopened = await openRegistry(directory)
        await reopened.close()
        await rm(directory, { recursive: true, force: true })
      })
      deferCleanup(t, () => registry.close())
    })
  `
  const env = { ...process.env }
  delete env.NODE_TEST_CONTEXT
  const { stdout } = await run(process.execPath, ['--input-type=module', '-e', script, directory], {
    timeout: 15_000,
    env,
  })
  assert.match(stdout, /pass 1/)
})

test('cleanup attempts remaining resources after a close error and reports the original failure', async () => {
  let after
  const context = {
    after: (hook) => {
      assert.equal(after, undefined)
      after = hook
    },
  }
  const events = []
  const failure = new Error('close failed')
  deferCleanup(context, () => events.push('remove directory'))
  deferCleanup(context, async () => {
    events.push('close registry')
    throw failure
  })
  await assert.rejects(after(), (error) => error === failure)
  assert.deepEqual(events, ['close registry', 'remove directory'])
})
