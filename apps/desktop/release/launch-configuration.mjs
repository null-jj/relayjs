import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { userDesktopPaths } from './install.mjs'

export function developmentLaunchArguments(
  appDirectory,
  backendDirectory,
  platform = process.platform,
) {
  return [
    join(backendDirectory, 'launcher.mjs'),
    '--ui',
    join(appDirectory, `zig-out/bin/relayjs${platform === 'win32' ? '.exe' : ''}`),
    '--state-directory',
    resolve(appDirectory, '../../.relayjs/desktop-development'),
  ]
}

export function launcherConfiguration({
  resources,
  args = process.argv.slice(2),
  platform = process.platform,
  env = process.env,
  home = homedir(),
}) {
  const installed = userDesktopPaths(platform, env, home)
  let stateDirectory = installed.stateDirectory
  let uiBinary = resolve(
    resources,
    '../..',
    platform === 'darwin' ? 'MacOS' : 'bin',
    platform === 'win32' ? 'relayjs-ui.exe' : 'relayjs-ui',
  )
  let smokeTest = false
  const seen = new Set()
  for (let index = 0; index < args.length; index++) {
    const option = args[index]
    if (seen.has(option)) throw new Error(`Duplicate desktop option ${option}`)
    seen.add(option)
    if (option === '--smoke-test') {
      smokeTest = true
      continue
    }
    if (option !== '--ui' && option !== '--state-directory')
      throw new Error(`Unknown desktop option ${option}`)
    const value = args[++index]
    if (!value || !isAbsolute(value)) throw new Error(`${option} requires an absolute path`)
    if (option === '--ui') uiBinary = value
    else stateDirectory = value
  }
  return {
    stateDirectory,
    uiBinary,
    smokeTest,
    protectedApplicationDirectories: [
      resolve(resources, platform === 'darwin' ? '../../..' : '../..'),
      installed.destination,
      installed.destination + '.previous',
    ],
  }
}
