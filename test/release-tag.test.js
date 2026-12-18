import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { requireReleaseTagRuleset } from '../scripts/verify-release-ruleset.mjs'

const exec = promisify(execFile)
const script = fileURLToPath(new URL('../scripts/verify-release-tag.mjs', import.meta.url))
const repository = 'owner/relayjs'
const releaseRef = 'refs/tags/v1.0.0'
const activeRuleset = {
  target: 'tag',
  enforcement: 'active',
  bypass_actors: [],
  conditions: { ref_name: { include: ['refs/tags/v*'], exclude: [] } },
  rules: [{ type: 'update' }, { type: 'deletion' }],
}

test('publication accepts an active repository policy that protects the release tag', async () => {
  for (const include of [['refs/tags/v*'], [releaseRef], ['~ALL']]) {
    const ruleset = { ...activeRuleset, conditions: { ref_name: { include, exclude: [] } } }
    await requireReleaseTagRuleset(repository, releaseRef, async (endpoint, paginate) => {
      if (paginate) {
        assert.equal(
          endpoint,
          `repos/${repository}/rulesets?includes_parents=false&targets=tag&per_page=100`,
        )
        return [[{ id: 3 }], [{ id: 42 }]]
      }
      if (endpoint === `repos/${repository}/rulesets/3?includes_parents=false`) return null
      assert.equal(endpoint, `repos/${repository}/rulesets/42?includes_parents=false`)
      return ruleset
    })
  }
})

test('publication refuses absent, unreadable or ineffective tag policies', async () => {
  await assert.rejects(
    requireReleaseTagRuleset(repository, releaseRef, async () => [[]]),
    /No verified immutable tag ruleset/,
  )
  await assert.rejects(
    requireReleaseTagRuleset(repository, releaseRef, async () => {
      throw new Error('simulated API failure')
    }),
    /Could not read GitHub rulesets.*RELEASE_RULESET_TOKEN/,
  )
  for (const overrides of [
    { target: 'branch' },
    { enforcement: 'disabled' },
    { enforcement: 'evaluate' },
    { bypass_actors: undefined },
    { bypass_actors: [{ actor_type: 'RepositoryRole' }] },
    { conditions: { ref_name: { include: ['~ALL'], exclude: [releaseRef] } } },
    { conditions: { ref_name: { include: ['refs/tags/v2.0.0'], exclude: [] } } },
    { conditions: { ref_name: { include: ['refs/tags/v1.*'], exclude: [] } } },
    { conditions: undefined },
    { rules: [{ type: 'update' }] },
    { rules: [{ type: 'deletion' }] },
  ]) {
    await assert.rejects(
      requireReleaseTagRuleset(repository, releaseRef, async (_, paginate) => {
        if (paginate) return [[{ id: 42 }]]
        return { ...activeRuleset, ...overrides }
      }),
      /No verified immutable tag ruleset/,
      JSON.stringify(overrides),
    )
  }
  await assert.rejects(
    requireReleaseTagRuleset(repository, 'refs/tags/v1/nested', async (_, paginate) => {
      return paginate ? [[{ id: 42 }]] : activeRuleset
    }),
    /No verified immutable tag ruleset/,
  )
})

test('publication checks the current peeled remote tag against the tested commit', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'relayjs-release-tag-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const local = join(directory, 'local')
  const remote = join(directory, 'remote.git')
  await exec('git', ['init', '--object-format=sha1', local])
  await exec('git', ['init', '--object-format=sha1', '--bare', remote])
  const git = (...args) =>
    exec('git', [
      '-C',
      local,
      '-c',
      'user.name=RelayJS test',
      '-c',
      'user.email=test@example.test',
      ...args,
    ])
  await git('commit', '--no-gpg-sign', '--allow-empty', '-m', 'Tested commit')
  const testedSha = (await git('rev-parse', 'HEAD')).stdout.trim()
  await git('tag', '--no-sign', 'v1.0.0')
  await git('tag', '--no-sign', '-a', 'v1.0.1', '-m', 'Annotated release')
  await git('push', remote, 'refs/tags/v1.0.0', 'refs/tags/v1.0.1')
  const verify = (tag) => exec(process.execPath, [script, remote, `refs/tags/${tag}`, testedSha])
  await verify('v1.0.0')
  await verify('v1.0.1')

  await git('commit', '--no-gpg-sign', '--allow-empty', '-m', 'Untested commit')
  await git('push', remote, '+HEAD:refs/tags/v1.0.0')
  await git('tag', '--no-sign', '-fa', 'v1.0.1', '-m', 'Moved annotated release')
  await git('push', remote, '+refs/tags/v1.0.1')
  await assert.rejects(verify('v1.0.0'), /must point to tested commit/)
  await assert.rejects(verify('v1.0.1'), /must point to tested commit/)
  await git('push', remote, ':refs/tags/v1.0.0')
  await assert.rejects(verify('v1.0.0'), /found no tag/)
})
