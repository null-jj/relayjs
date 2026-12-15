import { copyFile, readFile, writeFile } from 'node:fs/promises'

await copyFile(
  new URL('../packages/core/src/pear.d.ts', import.meta.url),
  new URL('../packages/core/dist/pear.d.ts', import.meta.url),
)
// TypeScript preserves the reference relative to source; the package ships a local copy.
const entry = new URL('../packages/core/dist/index.d.ts', import.meta.url)
await writeFile(
  entry,
  (await readFile(entry, 'utf8')).replace('path="../src/pear.d.ts"', 'path="./pear.d.ts"'),
)
