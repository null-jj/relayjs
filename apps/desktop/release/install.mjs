import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { compareVersions, versionParts } from './update.mjs'

const exec = promisify(execFile)
const transactionName = 'installer.lock'
const backupMagic = Buffer.from('RELAYBKP')
const essentialCoreFiles = [
  'index.js',
  'application/artifacts.js',
  'domain/artifact.js',
  'infrastructure/registry.js',
  'infrastructure/files.js',
  'infrastructure/backup.js',
  'infrastructure/backup-format.js',
  'infrastructure/maintenance.js',
  'infrastructure/state.js',
]
const windowsPermissionsFile = 'infrastructure/windows-permissions.js'
const legacyWindowsImporters = [
  'infrastructure/registry.js',
  'infrastructure/state.js',
  'infrastructure/backup.js',
]

export function userDesktopPaths(platform = process.platform, env = process.env, home = homedir()) {
  if (platform === 'win32') {
    return {
      destination: join(env.LOCALAPPDATA || join(home, 'AppData/Local'), 'Programs', 'RelayJS'),
      stateDirectory: join(env.APPDATA || join(home, 'AppData/Roaming'), 'RelayJS'),
    }
  }
  if (platform === 'darwin') {
    return {
      destination: join(home, 'Applications', 'RelayJS.app'),
      stateDirectory: join(home, 'Library/Application Support/RelayJS'),
    }
  }
  return {
    destination: join(env.XDG_DATA_HOME || join(home, '.local/share'), 'relayjs', 'app'),
    stateDirectory: join(env.XDG_CONFIG_HOME || join(home, '.config'), 'relayjs'),
  }
}

export function packageLayout(root, platform = process.platform) {
  const mac = platform === 'darwin'
  const suffix = platform === 'win32' ? '.exe' : ''
  const resources = join(root, mac ? 'Contents/Resources' : 'resources')
  const binaries = join(root, mac ? 'Contents/MacOS' : 'bin')
  return {
    resources,
    backend: join(resources, 'backend'),
    launcher: join(binaries, 'relayjs' + suffix),
    ui: join(binaries, 'relayjs-ui' + suffix),
    node: join(resources, 'backend', 'relayjs-node' + suffix),
  }
}

function missing(error) {
  if (error.code !== 'ENOENT') throw error
}

function absentPackageFile(error) {
  if (error.code !== 'ENOTDIR') missing(error)
}

export async function inspectPackageTree(path) {
  const info = await lstat(path)
  if (info.isDirectory()) {
    const names = await readdir(path)
    if (
      names.includes('.relay.lock') ||
      (names.includes('registry.json') && names.includes('store'))
    )
      throw new Error(
        `Registry data found inside the application directory: ${path}. Move it outside before installing or uninstalling.`,
      )
    for (const name of names) await inspectPackageTree(join(path, name))
    return
  }
  if (!info.isFile() || info.nlink !== 1)
    throw new Error(`Unexpected link or special file in the desktop package: ${path}`)
  if (info.size < backupMagic.length) return

  const file = await open(
    path,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  )
  try {
    const opened = await file.stat()
    if (!opened.isFile() || opened.nlink !== 1)
      throw new Error(`Unexpected link or special file in the desktop package: ${path}`)
    const header = Buffer.alloc(backupMagic.length)
    const { bytesRead } = await file.read(header, 0, header.length, 0)
    if (bytesRead === header.length && header.equals(backupMagic))
      throw new Error(
        `Encrypted registry backup found inside the application directory: ${path}. Move it outside before installing or uninstalling.`,
      )
  } finally {
    await file.close()
  }
}

async function packageMetadata(root, platform, arch) {
  if (!(await lstat(root)).isDirectory())
    throw new Error('Expected a RelayJS application directory')
  const { backend } = packageLayout(root, platform)
  const path = join(backend, 'desktop-release.json')
  if (!(await lstat(path).catch(missing))?.isFile())
    throw new Error('Expected RelayJS desktop release metadata')
  const meta = JSON.parse(await readFile(path, 'utf8'))
  if (
    meta?.id !== 'dev.relayjs.desktop' ||
    meta.platform !== platform ||
    meta.arch !== arch ||
    !Number.isSafeInteger(meta.storeFormat) ||
    meta.storeFormat < 1
  ) {
    throw new Error('Expected a RelayJS application for this platform and architecture')
  }
  const packageFormat = meta.packageFormat === undefined ? 1 : meta.packageFormat
  if (packageFormat !== 1 && packageFormat !== 2)
    throw new Error('Unsupported RelayJS desktop package format')
  versionParts(meta.version)
  return { ...meta, packageFormat }
}

function coreRuntimeFiles(metadata) {
  if (metadata.packageFormat === 1) return essentialCoreFiles
  const entries = metadata.coreRuntimeFiles
  if (
    !Array.isArray(entries) ||
    !entries.every(
      (path) =>
        typeof path === 'string' &&
        path.split('/').every((part) => /^[\w-]+(?:\.[\w-]+)*$/.test(part)),
    )
  )
    return

  const unique = new Set(entries)
  if (unique.size !== entries.length) return
  if (![...essentialCoreFiles, windowsPermissionsFile].every((path) => unique.has(path))) return
  return entries
}

async function incompletePackageFile(root, metadata) {
  const { platform } = metadata
  const { backend, launcher, ui, node } = packageLayout(root, platform)
  const executables = [launcher, ui, node]
  const core = join(backend, 'node_modules', '@relayjs', 'core')
  const coreDist = join(core, 'dist')
  const coreFiles = coreRuntimeFiles(metadata)
  if (!coreFiles) return relative(root, join(backend, 'desktop-release.json')) + ' (core inventory)'
  const legacyImporters =
    metadata.packageFormat === 1 ? legacyWindowsImporters.map((name) => join(coreDist, name)) : []
  const files = [
    ...executables,
    join(backend, 'launcher.mjs'),
    join(backend, 'package.json'),
    join(backend, 'release', 'install.mjs'),
    join(backend, 'release', 'update.mjs'),
    ...['client', 'dialogs', 'ipc', 'protocol', 'session', 'state', 'transfers'].map((name) =>
      join(backend, 'backend-dist', `${name}.js`),
    ),
    join(core, 'package.json'),
    ...coreFiles.map((name) => join(coreDist, name)),
  ]
  if (platform === 'darwin') files.push(join(root, 'Contents', 'Info.plist'))
  if (metadata.packageFormat === 2) files.push(join(backend, 'release', 'launch-configuration.mjs'))
  if (metadata.trusted) files.push(join(backend, 'release-config.json'))
  let needsWindowsPermissions = false
  for (const path of files) {
    const info = await lstat(path).catch(absentPackageFile)
    if (!info?.isFile() || !info.size) return relative(root, path)
    if (platform !== 'win32' && executables.includes(path) && !(info.mode & 0o111))
      return relative(root, path)
    if (!needsWindowsPermissions && legacyImporters.includes(path)) {
      if (info.size > 256 * 1024) return relative(root, path)
      needsWindowsPermissions = (await readFile(path, 'utf8')).includes('windows-permissions.js')
    }
  }
  if (needsWindowsPermissions) {
    const path = join(coreDist, windowsPermissionsFile)
    const info = await lstat(path).catch(absentPackageFile)
    if (!info?.isFile() || !info.size) return relative(root, path)
  }
}

async function requireCompletePackage(root, metadata) {
  const path = await incompletePackageFile(root, metadata)
  if (path) throw new Error(`Incomplete RelayJS desktop application at ${root}: ${path}`)
}

export async function verifyDesktopPackage(root, platform = process.platform, arch = process.arch) {
  await inspectPackageTree(root)
  const metadata = await packageMetadata(root, platform, arch)
  await requireCompletePackage(root, metadata)
  return metadata
}

async function lifecycle(stateDirectory) {
  const directory = join(stateDirectory, 'desktop-lifecycle')
  await mkdir(directory, { recursive: true, mode: 0o700 })
  return directory
}

export async function registerDesktopProcess(stateDirectory) {
  const directory = await lifecycle(stateDirectory)
  const path = join(directory, `app-${process.pid}-${randomUUID()}`)
  await writeFile(path, '', { flag: 'wx', mode: 0o600 })
  try {
    if (await lstat(join(directory, transactionName)).catch(missing))
      throw new Error('The RelayJS installation is changing. Try again after it finishes.')
  } catch (error) {
    await rm(path, { force: true })
    throw error
  }
  return () => rm(path, { force: true })
}

function processExists(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error.code === 'ESRCH') return false
    if (error.code === 'EPERM') return true
    throw error
  }
}

async function withInstallerLock(stateDirectory, run) {
  const directory = await lifecycle(stateDirectory)
  const lock = join(directory, transactionName)
  try {
    await writeFile(lock, `${process.pid}\n`, { flag: 'wx', mode: 0o600 })
  } catch (error) {
    if (error.code === 'EEXIST')
      throw new Error(`Another RelayJS installation or removal holds ${lock}`)
    throw error
  }
  try {
    for (const name of await readdir(directory)) {
      const match = /^app-([1-9]\d{0,9})-[0-9a-f-]{36}$/.exec(name)
      if (!match) continue
      const pid = Number(match[1])
      if (pid <= 0x7fffffff && processExists(pid))
        throw new Error('Close all RelayJS windows before changing the installation')
      await rm(join(directory, name), { force: true })
    }
    return await run()
  } finally {
    await rm(lock, { force: true })
  }
}

async function copyApplication(source, destination, platform) {
  if (platform === 'darwin') await exec('/usr/bin/ditto', [source, destination])
  else await cp(source, destination, { recursive: true, errorOnExist: true, force: false })
}

function isWithin(directory, path) {
  const child = relative(directory, path)
  return !child || (!isAbsolute(child) && child !== '..' && !child.startsWith('..' + sep))
}

class RecoveryRequired extends AggregateError {}

async function applyMoves(moves, move, staging) {
  const completed = []
  try {
    for (const [from, to] of moves) {
      await move(from, to)
      completed.push([from, to])
    }
  } catch (error) {
    try {
      for (const [from, to] of completed.reverse()) await move(to, from)
    } catch (rollbackError) {
      throw new RecoveryRequired(
        [error, rollbackError],
        `RelayJS could not restore the original installation. Recovery files remain at ${staging}`,
      )
    }
    throw error
  }
}

export async function changeDesktopInstallation({
  action,
  source,
  destination,
  stateDirectory,
  platform = process.platform,
  arch = process.arch,
  move = rename,
}) {
  if (!['install', 'uninstall', 'rollback'].includes(action))
    throw new Error('Unknown desktop installer action')
  const parent = dirname(resolve(destination))
  if (parent === resolve(destination)) throw new Error('Invalid desktop installation directory')
  await mkdir(parent, { recursive: true })
  // Resolve existing parents so a symlink cannot place the installation inside state or vice versa.
  destination = join(await realpath(parent), relative(parent, resolve(destination)))
  const backup = destination + '.previous'
  await mkdir(stateDirectory, { recursive: true, mode: 0o700 })
  stateDirectory = await realpath(stateDirectory)
  if (
    [destination, backup].some(
      (path) => isWithin(path, stateDirectory) || isWithin(stateDirectory, path),
    )
  )
    throw new Error('Desktop application and state directories must be separate')

  return withInstallerLock(stateDirectory, async () => {
    const existing = await lstat(destination).catch(missing)
    const backupExists = await lstat(backup).catch(missing)
    let current, previous
    if (existing) {
      await inspectPackageTree(destination)
      current = await packageMetadata(destination, platform, arch)
    }
    if (backupExists) {
      await inspectPackageTree(backup)
      previous = await packageMetadata(backup, platform, arch)
    }
    if (action === 'rollback') {
      if (!previous) throw new Error('No previous RelayJS installation is available')
      if (current && previous.storeFormat !== current.storeFormat)
        throw new Error('The previous RelayJS version uses a different registry store format')
      await requireCompletePackage(backup, previous)
    }

    if (action === 'uninstall' && !current && !previous) return { destination, installed: false }

    if (action === 'install') {
      if (!(await lstat(resolve(source))).isDirectory())
        throw new Error('Expected a RelayJS application directory')
      source = await realpath(source)
      if (
        isWithin(destination, source) ||
        isWithin(source, destination) ||
        isWithin(backup, source)
      )
        throw new Error('Run the installer from a separate extracted RelayJS application directory')
      const next = await verifyDesktopPackage(source, platform, arch)
      const baseline = current ?? previous
      if (baseline && compareVersions(next.version, baseline.version) < 0)
        throw new Error('The extracted RelayJS application is older than the installed version')
      if (baseline && next.storeFormat !== baseline.storeFormat)
        throw new Error('The extracted RelayJS version uses a different registry store format')
    }
    const staging = await mkdtemp(join(dirname(destination), '.relayjs-install-'))
    const displaced = join(staging, 'current')
    const retired = join(staging, 'previous')
    let retainStaging = false
    try {
      const moves = []
      if (action === 'install') {
        const replacement = join(staging, 'replacement')
        await copyApplication(source, replacement, platform)
        await verifyDesktopPackage(replacement, platform, arch)
        const keepPrevious =
          current &&
          previous &&
          (await incompletePackageFile(destination, current)) &&
          !(await incompletePackageFile(backup, previous))
        if (current && previous && !keepPrevious) moves.push([backup, retired])
        if (current) moves.push([destination, keepPrevious ? displaced : backup])
        moves.push([replacement, destination])
      } else if (action === 'rollback') {
        if (current) moves.push([destination, displaced])
        moves.push([backup, destination])
        if (current) moves.push([displaced, backup])
      } else {
        if (current) moves.push([destination, displaced])
        if (previous) moves.push([backup, retired])
      }
      await applyMoves(moves, move, staging)
      return { destination, installed: action !== 'uninstall' }
    } catch (error) {
      retainStaging = error instanceof RecoveryRequired
      throw error
    } finally {
      if (!retainStaging) await rm(staging, { recursive: true, force: true })
    }
  })
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [action, ...extra] = process.argv.slice(2)
  if (extra.length || !['install', 'uninstall', 'rollback'].includes(action)) {
    console.error('Usage: relayjs-node install.mjs install|uninstall|rollback')
    process.exitCode = 1
  } else {
    try {
      const paths = userDesktopPaths()
      const source = resolve(
        import.meta.dirname,
        process.platform === 'darwin' ? '../../../..' : '../../..',
      )
      if (isWithin(paths.destination, source) || isWithin(paths.destination + '.previous', source))
        throw new Error('Run the installer from a separate extracted RelayJS application directory')
      const result = await changeDesktopInstallation({ action, source, ...paths })
      const status = { install: 'installed at', uninstall: 'removed from', rollback: 'restored at' }
      console.log(`RelayJS application ${status[action]} ${result.destination}`)
    } catch (error) {
      console.error(error.message)
      process.exitCode = 1
    }
  }
}
