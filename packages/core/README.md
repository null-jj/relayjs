# @relayjs/core

Node.js artifact registry library. Owns manifest validation, file integrity,
trusted peers, persistent storage, and replication. It has no dependency on the
CLI or desktop UI.

Import the public API from `@relayjs/core`. Runtime native dependencies belong to
this package. `src/pear.d.ts` supplies declarations for those dependencies and is
copied alongside the emitted public declarations.

From the repository root, run `pnpm run build` before `pnpm --filter @relayjs/core test`.
