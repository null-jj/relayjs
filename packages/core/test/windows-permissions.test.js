import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { windowsPowerShellEnvironment } from '../dist/infrastructure/windows-permissions.js'

const run = promisify(execFile)

test('Windows PowerShell does not inherit any casing of a foreign module search path', async () => {
  const original = {
    ...process.env,
    PSModulePath: 'PowerShell-7-modules',
    PSMODULEPATH: 'incompatible-modules',
    psModulePath: 'user-modules',
    RELAY_WINDOWS_PRIVATE_PATH: 'preserved value',
  }
  const before = { ...original }
  const env = windowsPowerShellEnvironment(original)
  const { stdout } = await run(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      'process.stdout.write(JSON.stringify({paths: Object.keys(process.env).filter(key => key.toLowerCase() === "psmodulepath"), path: process.env.RELAY_WINDOWS_PRIVATE_PATH}))',
    ],
    { env },
  )
  assert.deepEqual(JSON.parse(stdout), { paths: [], path: 'preserved value' })
  assert.deepEqual(original, before)
})

test('Windows ACL inspection ignores a contaminated module path and still rejects shared data', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'relay-powershell-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const modules = join(root, 'foreign-modules')
  const security = join(modules, 'Microsoft.PowerShell.Security')
  await mkdir(security, { recursive: true })
  await writeFile(
    join(security, 'Microsoft.PowerShell.Security.psd1'),
    "@{ RootModule = 'Microsoft.PowerShell.Security.psm1'; ModuleVersion = '99.0.0'; FunctionsToExport = @('Get-Acl') }",
  )
  await writeFile(
    join(security, 'Microsoft.PowerShell.Security.psm1'),
    "function Get-Acl { throw 'Foreign module was loaded' }; Export-ModuleMember -Function Get-Acl",
  )
  const target = join(root, 'private')
  await mkdir(target)
  const moduleUrl = new URL('../dist/infrastructure/windows-permissions.js', import.meta.url).href
  const script = `
    import { assertPrivateWindowsDirectory } from ${JSON.stringify(moduleUrl)}
    try { await assertPrivateWindowsDirectory(process.argv[1]); process.stdout.write('private') }
    catch (error) { process.stderr.write(error.message); process.exitCode = 1 }
  `
  const env = { ...process.env, PSMODULEPATH: modules }
  assert.equal(
    (await run(process.execPath, ['--input-type=module', '-e', script, target], { env })).stdout,
    'private',
  )
  await run('icacls.exe', [target, '/grant', '*S-1-5-11:(OI)(CI)RX'])
  await assert.rejects(
    run(process.execPath, ['--input-type=module', '-e', script, target], { env }),
    (error) => {
      assert.equal(error.code, 1)
      assert.match(error.stderr, /private Windows directory/)
      return true
    },
  )
})
