import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { appendFile, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { startIpcServer } from './backend-dist/ipc.js'
import { DesktopSession } from './backend-dist/session.js'
import { registerDesktopProcess } from './release/install.mjs'
import { createDesktopUpdater } from './release/update.mjs'

const resources = dirname(fileURLToPath(import.meta.url))
const stateDirectory =
  process.platform === 'win32'
    ? join(process.env.APPDATA || join(homedir(), 'AppData/Roaming'), 'RelayJS')
    : process.platform === 'darwin'
      ? join(homedir(), 'Library/Application Support/RelayJS')
      : join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'relayjs')

async function smokeTest() {
  const directory = await mkdtemp(join(tmpdir(), 'relayjs-desktop-smoke-'))
  const session = new DesktopSession({ stateDirectory: directory, bootstrap: ['127.0.0.1:9'] })
  try {
    const request = {
      operation: 'create',
      store: '',
      registryKey: '',
      peer: '',
      source: '',
      name: '',
      version: '',
      destination: '',
      artifactOffset: '0',
      peerOffset: '0',
    }
    await session.execute(request, () => {})
    const source = join(directory, 'input.bin')
    const destination = join(directory, 'output.bin')
    const bytes = Buffer.alloc(200000, 137)
    await writeFile(source, bytes)
    await session.execute(
      { ...request, operation: 'publish', source, name: 'desktop-check', version: '1' },
      () => {},
    )
    await session.execute(
      { ...request, operation: 'fetch', name: 'desktop-check', version: '1', destination },
      () => {},
    )
    if (!(await readFile(destination)).equals(bytes))
      throw new Error('Packaged binary transfer failed')
    process.stdout.write(
      'PASS: bundled Node, native storage, publish, verified fetch, and cleanup\n',
    )
  } finally {
    await session.close()
    await rm(directory, { recursive: true, force: true })
  }
}

async function launch() {
  await mkdir(stateDirectory, { recursive: true, mode: 0o700 })
  const logfile = join(stateDirectory, 'desktop.log')
  if ((await stat(logfile).catch(() => undefined))?.size > 1024 * 1024) {
    await rm(`${logfile}.previous`, { force: true })
    await rename(logfile, `${logfile}.previous`)
  }
  const privateDirectory = await mkdtemp(join(tmpdir(), 'relayjs-desktop-'))
  const pipe =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\relayjs-${randomBytes(24).toString('hex')}`
      : join(privateDirectory, 'ipc')
  const token = randomBytes(32).toString('hex')
  let releaseProcess
  const updater = createDesktopUpdater({
    stateDirectory,
    configPath: join(resources, 'release-config.json'),
    storeFormat: 1,
  })
  const session = new DesktopSession({
    stateDirectory,
    updater,
    applicationDirectory: resolve(resources, process.platform === 'darwin' ? '../../..' : '../..'),
  })
  let server
  let child
  const stop = () => {
    child?.kill('SIGTERM')
  }
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
  try {
    releaseProcess = await registerDesktopProcess(stateDirectory)
    server = await startIpcServer({ session, pipe, token })
    const uiArgument = process.argv.indexOf('--ui')
    const binary =
      uiArgument >= 0
        ? resolve(process.argv[uiArgument + 1])
        : resolve(
            resources,
            '../..',
            process.platform === 'darwin' ? 'MacOS' : 'bin',
            process.platform === 'win32' ? 'relayjs-ui.exe' : 'relayjs-ui',
          )
    child = spawn(binary, [], {
      cwd: resources,
      env: {
        ...process.env,
        PATH: `${resources}${delimiter}${process.env.PATH || ''}`,
        RELAY_DESKTOP_PIPE: pipe,
        RELAY_DESKTOP_TOKEN: token,
        RELAY_DESKTOP_CLIENT: pathToFileURL(join(resources, 'backend-dist/client.js')).href,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let logging = Promise.resolve()
    const log = (bytes) => {
      logging = logging.then(() => appendFile(logfile, bytes, { mode: 0o600 })).catch(() => {})
    }
    child.stdout.on('data', log)
    child.stderr.on('data', log)
    const code = await new Promise((resolveExit, reject) => {
      child.once('error', reject)
      child.once('exit', (exitCode, signal) =>
        resolveExit(exitCode ?? (signal === 'SIGTERM' || signal === 'SIGINT' ? 0 : 1)),
      )
    })
    await logging
    process.exitCode = code
  } finally {
    process.off('SIGTERM', stop)
    process.off('SIGINT', stop)
    if (server) await server.close()
    else await session.close()
    await rm(privateDirectory, { recursive: true, force: true })
    await releaseProcess?.()
  }
}

try {
  if (process.argv.includes('--smoke-test')) await smokeTest()
  else await launch()
} catch (error) {
  const message = error instanceof Error ? error.stack || error.message : 'RelayJS could not start'
  await mkdir(stateDirectory, { recursive: true, mode: 0o700 }).catch(() => {})
  await appendFile(join(stateDirectory, 'desktop.log'), `${message}\n`, { mode: 0o600 }).catch(
    () => {},
  )
  process.stderr.write(`${message}\n`)
  process.exitCode = 1
}
