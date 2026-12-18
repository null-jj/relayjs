import { chmod, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse, stringify } from 'yaml'
import { appDirectory, native, pnpm, run } from './native.mjs'

export const backendDirectory = join(appDirectory, '.native/backend')
export const launcherBinary = join(
  appDirectory,
  '.native',
  process.platform === 'win32' ? 'relayjs-launcher.exe' : 'relayjs-launcher',
)
export const zig =
  process.env.RELAY_ZIG ||
  join(homedir(), '.native/toolchains/zig-0.16.0', process.platform === 'win32' ? 'zig.exe' : 'zig')
export async function stageBackend() {
  const repository = resolve(appDirectory, '../..')
  await pnpm(['run', 'build'], { cwd: repository })
  await pnpm(['exec', 'tsc', '-p', 'tsconfig.backend.json'])
  const store = (
    await pnpm(['store', 'path'], { cwd: repository, stdio: ['ignore', 'pipe', 'inherit'] })
  ).trim()
  const temporary = await mkdtemp(join(tmpdir(), 'relayjs-runtime-'))
  try {
    const core = JSON.parse(await readFile(join(repository, 'packages/core/package.json'), 'utf8'))
    const lock = parse(await readFile(join(repository, 'pnpm-lock.yaml'), 'utf8'))
    const dependencies = lock.importers['packages/core'].dependencies
    // A standalone frozen install lets pnpm hoist exact production versions without workspace links or Windows junctions.
    lock.importers = { '.': { dependencies } }
    await writeFile(
      join(temporary, 'package.json'),
      JSON.stringify({
        name: 'relayjs-desktop-runtime',
        version: core.version,
        private: true,
        type: 'module',
        dependencies: core.dependencies,
      }) + '\n',
    )
    await writeFile(join(temporary, 'pnpm-lock.yaml'), stringify(lock))
    if (lock.overrides) {
      await writeFile(
        join(temporary, 'pnpm-workspace.yaml'),
        stringify({ overrides: lock.overrides }),
      )
    }
    await pnpm(
      [
        'install',
        '--prod',
        '--frozen-lockfile',
        '--prefer-offline',
        '--store-dir',
        store,
        '--ignore-scripts',
        '--node-linker=hoisted',
        '--config.verify-deps-before-run=false',
      ],
      { cwd: temporary, env: { ...process.env, CI: 'true' } },
    )
    const library = join(temporary, 'node_modules/@relayjs/core')
    await mkdir(library, { recursive: true })
    await cp(join(repository, 'packages/core/dist'), join(library, 'dist'), { recursive: true })
    await writeFile(join(library, 'package.json'), JSON.stringify(core) + '\n')
    await cp(join(appDirectory, 'backend-dist'), join(temporary, 'backend-dist'), {
      recursive: true,
    })
    await rm(backendDirectory, { recursive: true, force: true })
    await cp(temporary, backendDirectory, { recursive: true, dereference: true })
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
  await cp(join(appDirectory, 'release'), join(backendDirectory, 'release'), { recursive: true })
  await cp(join(appDirectory, 'launcher/launcher.mjs'), join(backendDirectory, 'launcher.mjs'))
  const runtime = join(
    backendDirectory,
    process.platform === 'win32' ? 'relayjs-node.exe' : 'relayjs-node',
  )
  await cp(process.execPath, runtime)
  await chmod(runtime, 0o755)
  const manifest = JSON.parse(await readFile(join(backendDirectory, 'package.json'), 'utf8'))
  delete manifest.scripts
  delete manifest.devDependencies
  await writeFile(join(backendDirectory, 'package.json'), JSON.stringify(manifest, null, 2) + '\n')
  await writeFile(
    join(backendDirectory, 'runtime.json'),
    JSON.stringify({ node: process.version, platform: process.platform, arch: process.arch }) +
      '\n',
  )
  // Preserve Node's redistribution license alongside the bundled executable.
  const license = join(resolve(process.execPath, '../..'), 'LICENSE')
  await cp(license, join(backendDirectory, 'NODE-LICENSE')).catch(async () => {
    const response = await fetch(
      `https://raw.githubusercontent.com/nodejs/node/${process.version}/LICENSE`,
    )
    if (!response.ok) throw new Error('Unable to obtain the bundled Node runtime license')
    await writeFile(join(backendDirectory, 'NODE-LICENSE'), await response.text())
  })
}
export async function build() {
  await stageBackend()
  await native(['check', '--strict'])
  await native(['build', '--yes'])
  await mkdir(join(appDirectory, '.native'), { recursive: true })
  const args = [join(appDirectory, 'launcher/main.c'), '-O2', '-o', launcherBinary]
  if (process.platform === 'darwin') await run('xcrun', ['clang', ...args])
  else
    await run(zig, [
      'cc',
      ...args,
      ...(process.platform === 'win32'
        ? ['-target', 'x86_64-windows-gnu', '-municode', '-Wl,--subsystem,windows', '-luser32']
        : []),
    ])
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--stage-only')) await stageBackend()
  else await build()
}
