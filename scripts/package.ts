import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const root = fileURLToPath(new URL('../..', import.meta.url))
const manifest = JSON.parse(await readFile(join(root, 'packages/cli/package.json'), 'utf8'))
const core = JSON.parse(await readFile(join(root, 'packages/core/package.json'), 'utf8'))
assert.equal(manifest.name, 'relayjs')
assert.match(
  manifest.version,
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/,
)
if (process.env.RELEASE_TAG) {
  assert.equal(
    process.env.RELEASE_TAG,
    `v${manifest.version}`,
    'Release tag must match package.json version',
  )
}

// Clean and rebuild both packages so removed source files cannot ship stale JS.
await exec('pnpm', ['exec', 'tsc', '-b', 'packages/core', 'packages/cli', '--clean'], { cwd: root })
await Promise.all(
  ['core', 'cli'].map((name) =>
    rm(join(root, 'packages', name, 'dist'), { recursive: true, force: true }),
  ),
)
await exec('pnpm', ['run', 'build'], { cwd: root })
const stage = await mkdtemp(join(tmpdir(), 'relayjs-package-'))
try {
  await cp(join(root, 'packages/cli/dist'), join(stage, 'dist'), {
    recursive: true,
    filter: (path) => !path.endsWith('.tsbuildinfo'),
  })
  await cp(join(root, 'packages/core/dist'), join(stage, 'dist/core'), { recursive: true })
  for (const path of ['README.md', 'docs', 'decisions']) {
    await cp(join(root, path), join(stage, path), { recursive: true })
  }
  // Compose the workspace packages into one installable release without workspace links.
  const entry = join(stage, 'dist/src/cli.js')
  const cli = await readFile(entry, 'utf8')
  assert.ok(cli.includes("from '@relayjs/core'"), 'CLI must import the public core API')
  await writeFile(entry, cli.replaceAll("from '@relayjs/core'", "from '../core/index.js'"))
  const declarations = join(stage, 'dist/src/cli.d.ts')
  await writeFile(
    declarations,
    (await readFile(declarations, 'utf8')).replaceAll(
      "from '@relayjs/core'",
      "from '../core/index.js'",
    ),
  )
  // Consumers receive ready-to-run JS and runtime dependencies, not development
  // lifecycle scripts that would require TypeScript during installation.
  const packaged = {
    ...manifest,
    dependencies: core.dependencies,
    files: ['dist', 'README.md', 'docs', 'decisions'],
    engines: { node: manifest.engines.node },
  }
  delete packaged.scripts
  delete packaged.devDependencies
  delete packaged.packageManager
  await writeFile(join(stage, 'package.json'), `${JSON.stringify(packaged, null, 2)}\n`)
  await chmod(join(stage, 'dist/bin/relay.js'), 0o755)
  const filename = `relayjs-${manifest.version}.tgz`
  await exec('pnpm', ['pack', '--out', filename], { cwd: stage })
  const bytes = await readFile(join(stage, filename))
  const output = join(root, 'artifacts')
  await mkdir(output, { recursive: true })
  // Copy first: the OS temp directory may be on a different filesystem.
  const pending = join(output, `${filename}.tmp`)
  await cp(join(stage, filename), pending)
  await rename(pending, join(output, filename))
  await writeFile(
    join(output, `${filename}.sha256`),
    `${createHash('sha256').update(bytes).digest('hex')}  ${filename}\n`,
  )
  console.log(`Packaged artifacts/${filename} and its SHA-256 checksum`)
} finally {
  await rm(stage, { recursive: true, force: true })
}
