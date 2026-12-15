import { readdir, rm } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { httpsUrl } from '../release/update.mjs'

const nodeEntitlements = fileURLToPath(new URL('node-entitlements.plist', import.meta.url))

function required(env, name) {
  const value = env[name]?.trim()
  if (!value) throw new Error(`Trusted desktop releases require ${name}`)
  return value
}

export function signingConfiguration({ platform, release, env = process.env }) {
  if (!release) return { platform, release }
  if (platform === 'darwin') {
    const identity = required(env, 'RELAY_DESKTOP_MAC_IDENTITY')
    if (!identity.startsWith('Developer ID Application: ') && !/^[0-9a-f]{40}$/i.test(identity))
      throw new Error('macOS signing requires a Developer ID Application identity')
    return {
      platform,
      release,
      identity,
      notaryProfile: required(env, 'RELAY_DESKTOP_MAC_NOTARY_PROFILE'),
      keychain: env.RELAY_DESKTOP_MAC_KEYCHAIN,
    }
  }
  if (platform === 'win32') {
    const thumbprint = required(env, 'RELAY_DESKTOP_WINDOWS_CERT_THUMBPRINT')
    if (!/^[a-f0-9]{40}$/i.test(thumbprint))
      throw new Error('Windows signing requires a 40 digit certificate thumbprint')
    return {
      platform,
      release,
      thumbprint,
      signtool: required(env, 'RELAY_DESKTOP_WINDOWS_SIGNTOOL'),
      timestamp: httpsUrl(required(env, 'RELAY_DESKTOP_WINDOWS_TIMESTAMP_URL')).href,
    }
  }
  return { platform, release }
}

async function nativeAddons(root, extension) {
  const files = []
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name)
    if (entry.isDirectory()) files.push(...(await nativeAddons(path, extension)))
    else if (entry.isFile() && extension.test(entry.name)) files.push(path)
  }
  return files
}

async function windowsBinaries(layout) {
  const addons = await nativeAddons(layout.backend, /\.(dll|node|bare|exe)$/i)
  return [layout.launcher, layout.ui, ...addons]
}

export async function signApplication({ directory, layout, options, run }) {
  if (options.platform === 'darwin') {
    const addons = await nativeAddons(layout.backend, /\.(dylib|so|node|bare)$/i)
    const args = options.release
      ? [
          '--force',
          '--sign',
          options.identity,
          '--options',
          'runtime',
          '--timestamp',
          ...(options.keychain ? ['--keychain', options.keychain] : []),
        ]
      : ['--force', '--sign', '-']
    for (const binary of [layout.ui, ...addons]) await run('/usr/bin/codesign', [...args, binary])
    await run('/usr/bin/codesign', [
      ...args,
      ...(options.release ? ['--entitlements', nodeEntitlements] : []),
      layout.node,
    ])
    await run('/usr/bin/codesign', [...args, directory])
    await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', directory])
  } else if (options.platform === 'win32' && options.release) {
    for (const binary of await windowsBinaries(layout)) {
      await run(options.signtool, [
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
      await run(options.signtool, ['verify', '/pa', '/all', '/tw', binary])
    }
  }
}

export async function verifyApplicationSignatures({
  directory,
  layout,
  platform,
  trusted,
  signtool,
  run,
}) {
  if (platform === 'darwin') {
    await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', directory])
    if (trusted) {
      await run('/usr/bin/xcrun', ['stapler', 'validate', directory])
      await run('/usr/sbin/spctl', ['--assess', '--type', 'execute', directory])
    }
  } else if (platform === 'win32' && trusted) {
    if (!signtool)
      throw new Error(
        'Trusted Windows package verification requires RELAY_DESKTOP_WINDOWS_SIGNTOOL',
      )
    for (const binary of await windowsBinaries(layout))
      await run(signtool, ['verify', '/pa', '/all', '/tw', binary])
  }
}

export async function archiveApplication({ directory, archive, workingDirectory, options, run }) {
  if (options.platform === 'darwin') {
    const zip = (path) =>
      run('/usr/bin/ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', directory, path])
    if (options.release) {
      const provisional = join(workingDirectory, 'notarization.zip')
      try {
        await zip(provisional)
        const notaryResult = await run(
          '/usr/bin/xcrun',
          [
            'notarytool',
            'submit',
            provisional,
            '--wait',
            '--output-format',
            'json',
            '--keychain-profile',
            options.notaryProfile,
            ...(options.keychain ? ['--keychain', options.keychain] : []),
          ],
          { stdio: ['ignore', 'pipe', 'inherit'] },
        )
        if (JSON.parse(notaryResult).status !== 'Accepted')
          throw new Error('Apple notarization was not accepted')
        await run('/usr/bin/xcrun', ['stapler', 'staple', directory])
        await run('/usr/bin/xcrun', ['stapler', 'validate', directory])
      } finally {
        await rm(provisional, { force: true })
      }
    }
    await zip(archive)
  } else {
    await run('tar', [
      ...(options.platform === 'linux' ? ['-czf'] : ['-a', '-cf']),
      archive,
      '-C',
      workingDirectory,
      basename(directory),
    ])
  }
}
