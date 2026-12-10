# relayjs CLI

The `relay` executable parses commands and calls the public `@relayjs/core` API.

From the repository root, run `pnpm run dev --help` for development, or
`pnpm run build` followed by `pnpm run relay --help` for the compiled CLI.
Run `pnpm --filter relayjs test` after building to check CLI behavior.

`pnpm run package` at the root composes this package and the core into a standalone
CLI tarball. Use that command for distribution; a direct workspace package pack
would retain a dependency on the unpublished core package.
