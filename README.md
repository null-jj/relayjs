# relayjs

**relayjs** is a private artifact registry with the **`relay` CLI**: publish a named file version, fetch and verify it on a trusted device, and keep it available through a replica after the publisher disconnects.

Use pnpm 11.22.0 for package management and project commands. The prototype is written in strict TypeScript and runs on Node.js 22.13+ using Pear's Hyperdrive, Corestore, and Hyperswarm ecosystem. It is not yet packaged for the Pear/Bare runtime.

```sh
pnpm install --frozen-lockfile
pnpm run dev --help
pnpm run test
```

See the [CLI guide](docs/artifact-cli.md) for a two-device walkthrough and [architecture decision](decisions/0001-private-artifact-cli.md) for boundaries, data model, and trust assumptions.

## Workspace layout

One Git repository contains the pnpm workspace packages:

| Path            | Package            | Responsibility                                        |
| --------------- | ------------------ | ----------------------------------------------------- |
| `packages/core` | `@relayjs/core`    | Artifact operations, trust, storage, and replication  |
| `packages/cli`  | `relayjs`          | The `relay` executable, using the public core API     |
| `apps/desktop`  | `@relayjs/desktop` | Native SDK desktop app for Windows, Linux, and macOS  |
| `scripts`       | Root tooling       | Builds, CLI packaging, and fresh-install verification |
| `test`          | Integration tests  | Workflows across the core and CLI                     |

The CLI and core run on Node.js 22.13+. Desktop tooling requires Node.js 24+;
use Node.js 24+ when working on the entire monorepo. Each Node package emits its
own `dist` directory. Package tests live beside their source.

The desktop app supports registry setup, trusted devices, publishing, verified
downloads, offline copies, seeding, native file selection, transfer history/retry,
storage settings, diagnostics, and encrypted full-store recovery. A persistent Node backend serves the native
UI over an authenticated local pipe. Packaging includes Node and native addons;
see the [desktop guide](apps/desktop/README.md) for build and installation details.

```sh
pnpm run desktop:setup
pnpm run desktop:check
pnpm run desktop:build
pnpm run desktop:package
```

Launch the desktop development app manually with `pnpm run desktop:dev`.
Root `build`, `check`, and `test` commands cover the Node packages and tooling.
Native SDK checks and builds are explicit because they need a separate toolchain.

## Install the CLI

For a packaged release, follow the [release installation guide](docs/releases.md).
Development happens on `main`; production releases come from `production`.
For development from a checkout:

```sh
pnpm run dev --help
pnpm run dev init
```

`pnpm run dev` uses `.relayjs/development` for registry state. The installed
production `relay` uses `~/.pear-artifact` by default. See the
[development and production guide](docs/releases.md#development-and-production).

## Publish and seed your first artifact

Run these in order, replacing `./my-app.zip` with an existing file you want to share:

```sh
pnpm run dev init
pnpm run dev publish ./my-app.zip --name app --version 1.0
pnpm run dev seed app@1.0
```

`app@1.0` names the artifact published by the second command; it is not a built-in example. Seeding stays running until Ctrl+C.

To receive an existing registry instead, use `pnpm run dev join REGISTRY_KEY` and exchange device trust with its publisher; see the [CLI guide](docs/artifact-cli.md). If your registry already lives in a custom directory, pass `--store PATH` to each command instead of initializing a new default registry.

## Verification

Biome checks JavaScript, TypeScript, and JSON across the workspace. It follows
Git ignore rules. Native SDK sources retain double-quoted imports for compiler compatibility.

```sh
pnpm run lint
pnpm run format:check
pnpm run check
pnpm run test
```

`pnpm run format` formats files. `pnpm run lint:fix` applies safe fixes and formatting.
Both CI workflows run `pnpm run lint` before typechecking. See the
[desktop verification guide](docs/verification.md) for headless checks and the
remaining manual checks on each operating system.

This is a technical prototype with one publisher per registry and whole-registry device trust. Local state is not encrypted at rest.

Implementation status and remaining release gates are tracked in the
[roadmap](docs/roadmap.md).

## Packaging and releases

Run `pnpm run package` to create an installable tarball and checksum, then
`pnpm run package:check` to verify it in a fresh installation. Matching `v*` tags on production history
trigger tested GitHub Releases; see the [release guide](docs/releases.md).
