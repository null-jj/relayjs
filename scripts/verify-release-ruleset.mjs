import { execFile } from 'node:child_process'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const setup =
  'Configure an active repository tag ruleset with Restrict updates and Restrict deletions, no bypass actors, and no exclusions. Include the full release ref, refs/tags/v*, or all tags. If the API hides the bypass list, set RELEASE_RULESET_TOKEN in the production environment to a token that can see it.'

async function githubApi(endpoint, paginate = false) {
  const args = ['api', '--method', 'GET', endpoint]
  if (paginate) args.push('--paginate', '--slurp')
  const { stdout } = await exec('gh', args)
  return JSON.parse(stdout)
}

function protectsReleaseTag(ruleset, ref) {
  if (ruleset?.target !== 'tag' || ruleset.enforcement !== 'active') return false
  if (!Array.isArray(ruleset.bypass_actors) || ruleset.bypass_actors.length !== 0) return false
  const { ref_name: names, ...otherConditions } = ruleset.conditions ?? {}
  if (Object.keys(otherConditions).length > 0 || !Array.isArray(names?.include)) return false
  if (!Array.isArray(names.exclude) || names.exclude.length !== 0) return false

  // GitHub's * wildcard does not span a slash in the tag name.
  const matchesVersionTag =
    names.include.includes('refs/tags/v*') && /^refs\/tags\/v[^/]*$/.test(ref)
  const applies = matchesVersionTag || names.include.includes(ref) || names.include.includes('~ALL')
  return (
    applies &&
    Array.isArray(ruleset.rules) &&
    ruleset.rules.some(
      (rule) => rule?.type === 'update' && rule.parameters?.update_allows_fetch_and_merge !== true,
    ) &&
    ruleset.rules.some((rule) => rule?.type === 'deletion')
  )
}

export async function requireReleaseTagRuleset(repository, ref, api = githubApi) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository) || !ref?.startsWith('refs/tags/v'))
    throw new Error('Expected a GitHub repository and a full release tag ref')

  const endpoint = `repos/${repository}/rulesets`
  try {
    const pages = await api(`${endpoint}?includes_parents=false&targets=tag&per_page=100`, true)
    if (!Array.isArray(pages) || !pages.every(Array.isArray))
      throw new Error('Invalid ruleset list')
    for (const summary of pages.flat()) {
      if (!Number.isSafeInteger(summary?.id) || summary.id < 1) continue
      const ruleset = await api(`${endpoint}/${summary.id}?includes_parents=false`)
      if (protectsReleaseTag(ruleset, ref)) return
    }
  } catch {
    throw new Error(`Could not read GitHub rulesets for ${repository}. ${setup}`)
  }
  throw new Error(`No verified immutable tag ruleset covers ${ref}. ${setup}`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [repository, ref] = process.argv.slice(2)
  try {
    await requireReleaseTagRuleset(repository, ref)
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
