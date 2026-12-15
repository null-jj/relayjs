import { join } from 'node:path'
import { backendDirectory, build } from './build.mjs'
import { appDirectory, run } from './native.mjs'

await build()
await run(
  join(backendDirectory, process.platform === 'win32' ? 'relayjs-node.exe' : 'relayjs-node'),
  [
    join(backendDirectory, 'launcher.mjs'),
    '--ui',
    join(appDirectory, `zig-out/bin/relayjs${process.platform === 'win32' ? '.exe' : ''}`),
  ],
)
