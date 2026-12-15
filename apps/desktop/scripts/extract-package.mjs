import { execFile } from 'node:child_process'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { inspectPackageTree } from '../release/install.mjs'

const exec = promisify(execFile)

export async function extractDesktopPackage(archive, directory, name, platform = process.platform) {
  const tar =
    platform === 'win32'
      ? join(process.env.SystemRoot || 'C:\\Windows', 'System32/tar.exe')
      : '/usr/bin/tar'
  const { TAR_OPTIONS: _, ...env } = process.env
  const options = { env, timeout: 60_000, maxBuffer: 4 * 1024 * 1024 }
  const { stdout } = await exec(tar, ['-tf', archive], options)
  for (const entry of stdout.replace(/\r?\n$/, '').split(/\r?\n/))
    validatePackageMember(entry, name, platform)
  // GNU tar and bsdtar use their secure path defaults. Keep owner and privileged modes out.
  await exec(
    tar,
    [
      '-xf',
      archive,
      '-C',
      directory,
      '--no-same-owner',
      '--no-same-permissions',
      ...(platform === 'darwin' ? ['--mac-metadata'] : []),
    ],
    options,
  )
  for (const entry of await readdir(directory)) await inspectPackageTree(join(directory, entry))
  return join(directory, name)
}

export function validatePackageMember(entry, name, platform) {
  const parts = entry.replace(/\/$/, '').split('/')
  const invalid = parts.some(
    (part) =>
      !part ||
      part === '.' ||
      part === '..' ||
      /[\\:]/.test(part) ||
      [...part].some((character) => character.charCodeAt(0) < 32) ||
      (platform === 'win32' &&
        (/[. ]$|[<>"|?*]/.test(part) ||
          /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part))),
  )
  const macMetadata =
    platform === 'darwin' &&
    parts[0] === '__MACOSX' &&
    (parts.length === 1 || parts[1] === name || parts[1] === '._' + name)
  if (invalid || (parts[0] !== name && !macMetadata))
    throw new Error(`Unexpected path in desktop archive: ${entry}`)
}
