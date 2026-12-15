import { spawn } from 'node:child_process'
import { cp, mkdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const appDirectory = fileURLToPath(new URL('..', import.meta.url))
const require = createRequire(new URL('../package.json', import.meta.url))
export async function run(file, args, options = {}) {
  return new Promise((resolveRun, reject) => {
    const child = spawn(file, args, { cwd: appDirectory, stdio: 'inherit', ...options })
    let output = ''
    child.stdout?.on('data', (bytes) => {
      output += bytes.toString()
    })
    child.once('error', reject)
    child.once('exit', (code, signal) =>
      code === 0 ? resolveRun(output) : reject(new Error(`${file} exited with ${code ?? signal}`)),
    )
  })
}
export async function pnpm(args, options = {}) {
  const executable = process.env.npm_execpath
  if (!executable) throw new Error('Run desktop tooling through pnpm run')
  if (/\.[cm]?js$/.test(executable)) return run(process.execPath, [executable, ...args], options)
  return run(executable, args, options)
}
export async function native(args) {
  const sdk = dirname(require.resolve('@native-sdk/cli/package.json'))
  const staged = join(appDirectory, '.native/sdk')
  const installed = JSON.parse(await readFile(join(sdk, 'package.json'), 'utf8'))
  let current
  try {
    current = JSON.parse(await readFile(join(staged, 'package.json'), 'utf8')).version
  } catch {
    /* First build. */
  }
  if (current !== installed.version) {
    await mkdir(staged, { recursive: true })
    // Node's TS loader rejects source under node_modules. Stage the pinned SDK outside it.
    await cp(sdk, staged, {
      recursive: true,
      filter: (path) =>
        !path.split(/[\\/]/).slice(sdk.split(/[\\/]/).length).includes('node_modules'),
    })
    await symlink(resolve(sdk, '../..'), join(staged, 'node_modules'), 'junction')
  }
  // SDK 0.11.1 scans every Msg arm for every text input; its default comptime quota is too small for a complete form.
  const viewFile = join(staged, 'src/app_runner/ts_compiled_view.zig')
  const view = await readFile(viewFile, 'utf8')
  const signature = 'fn inputEvent(tag: u8) !Ui.InputMsgFn {\n'
  const fixed =
    signature + '    @setEvalBranchQuota(10000 + @typeInfo(core.Msg).@"union".fields.len * 1000);\n'
  if (!view.includes(fixed)) {
    if (installed.version !== '0.11.1' || !view.includes(signature))
      throw new Error('Re-evaluate the Native SDK text-input scanner workaround for this version')
    await writeFile(viewFile, view.replace(signature, fixed))
  }
  await run(process.execPath, [join(sdk, 'bin/native.js'), ...args], {
    env: { ...process.env, NATIVE_SDK_PATH: staged },
  })
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await native(process.argv.slice(2))
}
