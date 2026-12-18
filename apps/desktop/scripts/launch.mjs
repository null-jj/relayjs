import { join } from 'node:path'
import { developmentLaunchArguments } from '../release/launch-configuration.mjs'
import { backendDirectory, build } from './build.mjs'
import { appDirectory, run } from './native.mjs'

await build()
await run(
  join(backendDirectory, process.platform === 'win32' ? 'relayjs-node.exe' : 'relayjs-node'),
  developmentLaunchArguments(appDirectory, backendDirectory),
)
