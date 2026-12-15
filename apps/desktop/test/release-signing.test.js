import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { packageLayout } from '../release/install.mjs'
import { extractDesktopPackage, validatePackageMember } from '../scripts/extract-package.mjs'
import { archiveApplication, signApplication, signingConfiguration } from '../scripts/signing.mjs'

const exec = promisify(execFile)

async function temporaryDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(), 'relayjs-signing-test-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return directory
}

test('trusted signing requires explicit platform credentials and local builds remain available', () => {
  assert.throws(
    () =>
      signingConfiguration({
        platform: 'darwin',
        release: true,
        env: {},
      }),
    /RELAY_DESKTOP_MAC_IDENTITY/,
  )
  assert.throws(
    () =>
      signingConfiguration({
        platform: 'darwin',
        release: true,
        env: { RELAY_DESKTOP_MAC_IDENTITY: 'Developer ID Application: RelayJS' },
      }),
    /RELAY_DESKTOP_MAC_NOTARY_PROFILE/,
  )
  assert.throws(
    () =>
      signingConfiguration({
        platform: 'win32',
        release: true,
        env: {},
      }),
    /RELAY_DESKTOP_WINDOWS_CERT_THUMBPRINT/,
  )
  assert.deepEqual(
    signingConfiguration({
      platform: 'darwin',
      release: false,
      env: {},
    }),
    { platform: 'darwin', release: false },
  )
})

test('macOS signs nested binaries and notarizes before creating the final ZIP', async (t) => {
  const workingDirectory = await temporaryDirectory(t)
  const directory = join(workingDirectory, 'RelayJS.app')
  const layout = packageLayout(directory, 'darwin')
  const addon = join(layout.backend, 'native.node')
  await mkdir(layout.backend, { recursive: true })
  await writeFile(addon, '')
  const options = signingConfiguration({
    platform: 'darwin',
    release: true,
    env: {
      RELAY_DESKTOP_MAC_IDENTITY: 'Developer ID Application: RelayJS',
      RELAY_DESKTOP_MAC_NOTARY_PROFILE: 'signed-release',
    },
  })
  const calls = []
  const run = async (tool, args) => {
    calls.push({ tool, args })
    if (args[0] === 'notarytool') return '{"status":"Accepted"}'
  }
  const archive = join(workingDirectory, 'final.zip')
  await signApplication({ directory, layout, options, run })
  await archiveApplication({ directory, archive, workingDirectory, options, run })
  assert.ok(calls[0].args.includes('--timestamp'))
  assert.equal(calls[1].args.at(-1), addon)
  assert.equal(calls[2].args.at(-1), layout.node)
  assert.ok(calls[2].args.includes('--entitlements'))
  assert.equal(calls[3].args.at(-1), directory)
  const archives = calls.filter(({ tool }) => tool.endsWith('/ditto'))
  assert.equal(archives.length, 2)
  assert.match(archives[0].args.at(-1), /notarization\.zip$/)
  assert.equal(archives[1].args.at(-1), archive)
  assert.ok(calls.findIndex(({ args }) => args.includes('staple')) < calls.indexOf(archives[1]))
  await assert.rejects(
    archiveApplication({
      directory,
      archive,
      workingDirectory,
      options,
      run: async (tool, args) => {
        assert.notEqual(args.at(-1), archive)
        return tool.endsWith('xcrun') ? '{"status":"Invalid"}' : ''
      },
    }),
    /not accepted/,
  )
})

test('Windows applies and verifies explicit SHA-256 Authenticode signatures', async (t) => {
  const root = await temporaryDirectory(t)
  const layout = packageLayout(root, 'win32')
  await mkdir(layout.backend, { recursive: true })
  await writeFile(layout.node, '')
  const options = signingConfiguration({
    platform: 'win32',
    release: true,
    env: {
      RELAY_DESKTOP_WINDOWS_CERT_THUMBPRINT: 'a'.repeat(40),
      RELAY_DESKTOP_WINDOWS_SIGNTOOL: 'signtool-fixture.exe',
      RELAY_DESKTOP_WINDOWS_TIMESTAMP_URL: 'https://example.test/timestamp',
    },
  })
  const calls = []
  await signApplication({
    directory: root,
    layout,
    options,
    run: async (tool, args) => {
      assert.equal(tool, options.signtool)
      calls.push(args)
    },
  })
  assert.equal(calls.length, 6)
  for (const [index, binary] of [layout.launcher, layout.ui, layout.node].entries()) {
    assert.deepEqual(calls[index * 2], [
      'sign',
      '/sha1',
      options.thumbprint,
      '/fd',
      'SHA256',
      '/tr',
      options.timestamp,
      '/td',
      'SHA256',
      binary,
    ])
    assert.deepEqual(calls[index * 2 + 1], ['verify', '/pa', '/all', '/tw', binary])
  }
})

test('archive member validation accepts only the expected application and safe relative paths', () => {
  validatePackageMember('RelayJS.app/Contents/Resources/', 'RelayJS.app', 'darwin')
  validatePackageMember('__MACOSX/RelayJS.app/Contents/._Info.plist', 'RelayJS.app', 'darwin')
  for (const path of [
    '/relayjs/absolute',
    'elsewhere/unexpected',
    'relayjs/../parent',
    'relayjs/./ambiguous',
    'relayjs/drive:path',
    'relayjs/back\\slash',
    'relayjs/aux.txt',
    'relayjs/trailing.',
  ]) {
    assert.throws(() => validatePackageMember(path, 'relayjs', 'win32'), /Unexpected path/)
  }
})

test('package verification extracts the exact application tree', async (t) => {
  const directory = await temporaryDirectory(t)
  const source = join(directory, 'relayjs')
  const extraction = join(directory, 'extraction')
  const archive = join(directory, 'test.tar.gz')
  await mkdir(source)
  await mkdir(extraction)
  await writeFile(join(source, 'example.txt'), 'RelayJS')
  await exec('tar', ['-czf', archive, '-C', directory, 'relayjs'])
  const unpacked = await extractDesktopPackage(archive, extraction, 'relayjs')
  assert.equal(await readFile(join(unpacked, 'example.txt'), 'utf8'), 'RelayJS')
})
