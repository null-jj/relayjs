import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const [remote, ref, testedSha] = process.argv.slice(2)
if (!remote || !ref?.startsWith('refs/tags/v') || !/^[0-9a-f]{40}$/.test(testedSha))
  throw new Error('Expected a remote, a full release tag ref and the tested commit SHA')

const peeledRef = `${ref}^{}`
const { stdout } = await exec('git', ['ls-remote', '--tags', '--', remote, ref, peeledRef])
const refs = new Map(
  stdout
    .trim()
    .split(/\r?\n/)
    .map((line) => {
      const [oid, name] = line.split('\t')
      return [name, oid]
    }),
)
const commit = refs.get(peeledRef) ?? refs.get(ref)
if (commit !== testedSha)
  throw new Error(
    `Remote ${ref} must point to tested commit ${testedSha}; found ${commit ?? 'no tag'}`,
  )
