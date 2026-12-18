# RelayJS desktop

A Native SDK desktop application for Windows, Linux, and macOS. The application
uses the same Node registry library as the CLI and bundles Node with its native
storage and networking dependencies.

## Build and check

Use the Node.js version in `.node-version` and pnpm 11.22.0. From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm run desktop:setup
pnpm run desktop:check
pnpm run desktop:test
pnpm run desktop:build
pnpm --filter @relayjs/desktop test:native
pnpm run desktop:package
pnpm run desktop:package:check
```

`desktop:setup` caches and verifies the SDK's pinned compiler assets before
installation. Successful downloads survive retries. Zig 0.16.0 is installed by
the SDK during the first build. Linux builds require GTK 4 development libraries
and `pkg-config`; macOS builds require Xcode command-line tools.

`desktop:package` builds for the current host OS and architecture. It produces a
Linux `.tar.gz`, Windows portable `.zip`, or macOS `.app` inside a `.zip`, with a
SHA-256 checksum, under `artifacts/desktop`. Packaging runs an isolated native
storage and transfer smoke test. `desktop:package:check` verifies and extracts the
archive into a new directory, then exercises its bundled runtime and launcher. Build on each target OS to obtain its native
addons. Cross-OS packaging is not supported.

The desktop CI workflow checks and packages on Linux, Windows, and macOS. Local
verification on one host does not establish support on the other hosts.
Windows packages are portable applications; there is no MSI installer. macOS
packages are signed ad hoc. Trusted Windows signing and Apple notarization need
release credentials and are not configured.

Launch the development application manually with `pnpm run desktop:dev`. This
builds and opens an OS window. Agents must not run it automatically. Native tests
use a headless host with fake UI effects and never start a development server.
Development keeps registry selection, history, logs, and updates in
`.relayjs/desktop-development` at the repository root. It does not open the
installed application's saved registry. Select any external store explicitly.

## Use the application

1. Open **Registry**. Enter a directory and select **Create new** to publish, or
   enter a public registry key and select **Join registry** to receive files.
   Leave the directory blank to use the application's own registry directory.
2. Exchange public device identities through a trusted channel. In **Trusted
   devices**, authorize the other device. Both sides must authorize each other.
3. In **Publish**, enter a source file path, artifact name, and version. Only the
   original publisher can publish. Existing versions cannot be replaced.
4. Select **Start sharing** in **Artifacts** on a device holding the files.
5. On another device, select **Sync**, choose an artifact, enter an output file
   path, and select **Download**. Existing output files are never overwritten.
   **Keep offline in registry** verifies and caches the file without exporting it.
6. Select **Stop sharing** to disconnect replication. Closing the application
   also stops sharing and releases its registry. **Close registry** closes the
   current session; the last directory remains available on the next launch.

Artifact and device lists have independent pages of 25 entries. Progress reports
bytes during transfers; a completed byte count is shown only after verification.
Cancel waits for backend cleanup before the next queued operation can use storage.

File paths are entered directly. Downloaded files are never installed or executed.

## Runtime and security boundary

A small native launcher starts the bundled Node backend and the Native SDK UI.
The backend owns one registry and serializes its operations. The UI launches
short-lived clients over a private local pipe authenticated with a random
per-launch token. There is no HTTP listener. Killing a client closes its pipe,
which aborts the active operation and waits for cleanup. Registry signing keys
remain in the local core store and never cross the UI protocol.

The UI requests view and clipboard permissions. The Node backend uses OS-level
filesystem and networking access; Native SDK permissions do not sandbox it.
Trust applies to the entire registry. Data is not encrypted at rest.

Desktop selection and logs live in:

| OS      | Directory                                               |
| ------- | ------------------------------------------------------- |
| Windows | `%APPDATA%\RelayJS`                                     |
| Linux   | `$XDG_CONFIG_HOME/relayjs`, default `~/.config/relayjs` |
| macOS   | `~/Library/Application Support/RelayJS`                 |

The default app-owned registry is the `registry` subdirectory. CLI defaults remain
separate. Open an existing CLI store explicitly to use it, and close the CLI
process before opening the same store in the app. `desktop.log` holds startup and
native UI diagnostics and rotates at application startup.

On Windows, create, open, and recover registries in a private directory under
your user profile or in a location with equivalent ACLs. RelayJS requires access
to be limited to your account, SYSTEM, and Administrators. If an existing registry
has broader access, secure its directory and contents before reopening it.

## Native SDK compatibility

The SDK and compiler are pinned to 0.11.1 and 0.3.2. Dependency lifecycle scripts
are disabled. The build wrapper stages the SDK outside `node_modules`, because
Node refuses to strip dependency TypeScript there. A version-checked workaround
raises the SDK text-input scanner's compile-time branch budget to handle all
form events. It changes the generated scanner, not the app's runtime behavior.
SDK imports in compiled UI source use double quotes because this SDK version's
staging rewrite recognizes that spelling.

`backend/` compiles with NodeNext into `backend-dist/`. `src/` is the restricted
Native SDK core and markup. Keep Node imports in the backend. Packaging projects the core production importer from the workspace lockfile into
a standalone frozen install with real directories instead of package links, and the native launcher resolves resources
relative to its own executable rather than the caller's working directory.

## Daily use and recovery

Use **Choose source file**, **Choose save location**, and **Choose registry
folder** for native path selection. Paths can also be entered manually. Linux
needs Zenity for native dialogs (`sudo apt install zenity` on Debian/Ubuntu).
Backup and recovery always use a native password prompt; passphrases never enter
the compiled UI model, process arguments, transfer history, or replay journal.

**Transfer history** keeps the latest 100 records locally and displays the newest
20. Requests interrupted by a crash are marked interrupted on restart. Retry is
explicit, uses the original store and paths, and refuses completed tasks. Cached
network blocks can be reused, while exported files restart and never overwrite
an existing file. History contains local paths; it lives in the private desktop
state directory alongside `desktop.json`.

**Settings** controls bootstrap discovery and a storage preflight budget. Stop
sharing before changing bootstrap nodes. The budget is advisory between checks;
use filesystem quotas for a hard cap. Diagnostics show connectivity and storage.
Cleanup previews/removes only unreferenced publisher blobs; it does not remove
published versions or promise immediate database compaction.

In **Registry**, create an encrypted full-store backup before moving devices or
changing software versions. Keep the passphrase separately: there is no password
reset. Recovery requires a new nonexistent directory entered in the registry
field. After recovery, open it to use the preserved publisher/device keys. Do not
run two recovered copies of a publisher simultaneously. The live registry remains
unencrypted at rest; use full-disk encryption and protect the OS account.

Application updates require a pinned release configuration. **Download verified
update** stages an authenticated archive; installation is explicit after quitting
the app. Registry artifacts are never used as executable updates.

See [verification procedures](../../docs/verification.md) and
[release/installation documentation](../../docs/releases.md).

Enter absolute paths in desktop fields. Keep registry directories, downloaded
files, and backups outside the running application folder, the installed
application folder, and its `.previous` copy. These paths remain protected when
you run a portable or development build. The installer
refuses an application tree containing registry data; move that data to a separate
location before upgrading or uninstalling. Only one desktop session can own a
settings directory at a time. The CLI can use a different store while the desktop
runs, but a single registry store cannot have two owners.
