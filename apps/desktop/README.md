# RelayJS desktop

Native SDK app scaffold for Windows, Linux, and macOS. The preview has artifact
and trusted-device screens. Registry operations are not connected yet.

## Check and build

Use Node.js 24+ and pnpm 11.22.0. From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm run desktop:setup
pnpm run desktop:check
pnpm run desktop:build
```

The SDK and compiler are pinned. Dependency lifecycle scripts for Native SDK
are disabled so a normal workspace install does not download a compiler.
`desktop:setup` explicitly installs the checksum-verified toolchain. The first
setup downloads native compiler and target packs.
Native builds also require the SDK's compatible Zig toolchain and platform
libraries. See the [Native SDK prerequisites](https://native-sdk.dev/docs/quick-start).

Start the app manually with `pnpm run desktop:dev`. This launches the Native SDK
development process and an OS window. Agents must not run it.

The manifest declares all three desktop platforms and uses the software renderer
for the initial scaffold. Builds and installers must be verified on each target OS.
No desktop installers or release publishing jobs are configured yet.

## Package boundary

`src/core.ts` is the compiled Native SDK UI model, distinct from the Node-based
`@relayjs/core` package. Do not import the Node package into the compiled UI.
The next feature is a Node worker that imports `@relayjs/core` and exchanges
validated requests and results with the native shell. Its lifecycle, command
permissions, and distribution of Node and native addons must be implemented and
tested before the desktop app can manage artifacts.

The current app requests only view permission. It has no filesystem, network,
subprocess, or remote navigation access configured.
