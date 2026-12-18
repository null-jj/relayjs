# @relayjs/core

Node.js artifact registry library. Owns manifest validation, file integrity,
trusted peers, persistent storage, and replication. It has no dependency on the
CLI or desktop UI.

Import the public API from `@relayjs/core`. Runtime native dependencies belong to
this package. `src/pear.d.ts` supplies declarations for those dependencies and is
copied alongside the emitted public declarations.

From the repository root, run `pnpm run build` before `pnpm --filter @relayjs/core test`.

## Store maintenance

Call `Registry.close()` before opening the same state directory in another
session or running `backupRegistry` or `collectRegistryGarbage`. RelayJS holds
an exclusive OS lock for the registry session and for offline maintenance.
The lock uses a persistent `.relay.lock` file. A busy store becomes available
when its owner closes it or the process exits.

- `backupRegistry({ directory, destination, password })` streams the registry
  config and database, including publisher signing keys, into a new AES-256-GCM
  archive. Scrypt derives the encryption key from the passphrase, which must be
  at least 12 characters and at most 1024 UTF-8 bytes. The archive path must be
  outside the state directory. Backup uses temporary space inside the state
  directory for a private copy. It checks the copy's database and publisher or
  reader role before creating the archive, while the original database stays
  closed.
- `restoreRegistry({ archive, destination, password })` authenticates and opens
  a private staged copy before creating a new destination directory. The parent
  directory must exist. Corestore regenerates its device-specific
  `store/CORESTORE` marker locally. A failure installing the verified store can
  leave the newly reserved destination in place. Inspect that directory before
  reusing its path. Both backup and restore leave existing destinations intact.
  Stores created before role metadata was added record their role after the
  existing database is validated. A missing configured registry core blocks
  open, backup, and restore.
- `collectRegistryGarbage(directory)` reports orphan blobs in a publisher store.
  Set `dryRun: false` to remove their entries and clear available blocks with no
  live references. It checks every current manifest before removing data. The
  Pass an optional `signal` to cancel; cancellation after mutation may defer
  physical reclamation, while published versions remain intact. The
  reported sizes describe logical payloads. Filesystem space recovery depends on
  block sharing and database compaction.
- `inspectRegistryStorage(directory)` estimates current file sizes and free disk
  space. `checkRegistryStorage(directory, { additionalBytes, maxBytes,
  minimumFreeBytes })` checks optional limits before an operation. Both can run
  while the registry is open. They report snapshots and do not reserve space.
- `registry.connectionDiagnostics()` reports current connection status and the
  public identities of connected, trusted peers.

Protect the backup passphrase and restore into a trusted location. The running
store uses plaintext local files and the backup protects its archived copy.
