# Packaging and releases

relayjs is distributed as an installable `.tgz` package on GitHub Releases. The
repository is public, so published releases and their assets are public. The npm
manifest remains `private: true`: this workflow does not publish to npm.

The package contains compiled TypeScript output, documentation, and runtime
package metadata. The release combines the CLI and core outputs, so installation
does not depend on workspace links or a separately published core package. Installers fetch native dependencies for the target machine.
It requires Node.js 22.13+. Development tools and local registry data are excluded. Packaged consumers do not run the repository's build scripts.

## Build and verify locally

```sh
pnpm install --frozen-lockfile
pnpm run check
pnpm run test
pnpm run package
pnpm run package:check
```

For version `0.1.0`, the output is `artifacts/relayjs-0.1.0.tgz` plus
`artifacts/relayjs-0.1.0.tgz.sha256`. These generated files are ignored by Git.

The package check verifies the checksum, installs the tarball in a temporary
project with production dependencies, invokes the installed `relay` command, and
checks native registry initialization, binary publication/fetch, and refusal to
overwrite an existing file. Its registry and bootstrap address are isolated from
user data. Temporary installation files are removed afterward.

## Install a release

After a release has been published, download its tarball and checksum from the
repository's Releases page, or use GitHub CLI:

```sh
gh release download v0.1.0 --repo null-jj/relayjs \
  --pattern 'relayjs-0.1.0.tgz' --pattern 'relayjs-0.1.0.tgz.sha256'
sha256sum --check relayjs-0.1.0.tgz.sha256
pnpm add --global ./relayjs-0.1.0.tgz
relay --help
```

On macOS, use `shasum -a 256 -c relayjs-0.1.0.tgz.sha256` for verification.
Node.js must be on `PATH`. To uninstall, run `pnpm remove --global relayjs`.
Global installation and removal are user actions; the local verification script
uses a temporary project instead.

## Development and production

| Setup       | Branch       | Command                     | Default registry       | Distribution           |
| ----------- | ------------ | --------------------------- | ---------------------- | ---------------------- |
| Development | `main`       | `pnpm run dev <command>`    | `.relayjs/development` | CI tarball artifacts   |
| Production  | `production` | installed `relay <command>` | `~/.pear-artifact`     | Tagged GitHub Releases |

Development commands build the current TypeScript before running. For example:

```sh
pnpm install --frozen-lockfile
pnpm run dev init
pnpm run dev publish ./build.zip --name app --version 1
pnpm run dev seed app@1
```

Development state is ignored by Git. Production uses the packaged CLI; a source
checkout can run `pnpm run build` followed by `pnpm run start <command>` to execute
the compiled production entry point. The `RELAY_STORE` environment variable selects a default registry; `--store PATH`
takes precedence. The development script sets `RELAY_STORE` explicitly.
Never point development commands at a production store when trying changes.
The desktop development command uses `.relayjs/desktop-development` for its
registry selection, history, logs, and updates. Installed desktop applications
retain their platform-specific state directory.

Initialize the production branch from a reviewed development commit when ready:

```sh
git switch main
git switch -c production
git push -u origin production
```

For subsequent promotions, merge reviewed development changes into `production`.
Both branches run the verification workflow. Only tags on commits already in
production history can publish; a tag on an unpromoted development commit fails.
The release job uses the GitHub `production` environment. Repository environment
rules, if configured, apply to that job. Configure a no-bypass ruleset for
release tags that forbids updates and deletion. The publication job checks the
remote tag against the tested commit immediately before creating the release.
Tag immutability closes the interval between that check and publication.
The release job refuses publication if it cannot verify this policy through the
GitHub API. The policy must be an active repository tag ruleset with no bypass
actors or exclusions and both **Restrict updates** and **Restrict deletions**.
It must include the exact full release ref, `refs/tags/v*`, or all tags.

GitHub exposes the bypass list only to callers with ruleset write access.
If the default workflow token cannot see that list, set `RELEASE_RULESET_TOKEN`
in the protected `production` environment. Use a repository-scoped token with
ruleset write visibility, such as a fine-grained token with Administration write
permission. The verifier makes GET requests only. That token is available only
to the policy-check step. Release publication uses the normal GitHub Actions
token. See [GitHub's ruleset API permissions](https://docs.github.com/en/rest/repos/rules#get-a-repository-ruleset).

## Cut a release

1. Update `version` in `packages/cli/package.json` (for example `0.1.1` or `0.2.0-rc.1`), then
   run `pnpm install --lockfile-only` and the local checks above.
2. Commit the version change on `main`, then promote the reviewed commit to
   `production` and push that branch.
3. From `production`, create and push a matching tag:

   ```sh
   git switch production
   git tag -a v0.1.1 -m 'relayjs v0.1.1'
   git push origin v0.1.1
   ```

The workflow checks that the tag exactly matches the package version and points
to a commit in production history. It runs
project tests, packages once, and installs that same tarball on Linux and macOS
with Node 22 and 24. Only after every job passes does it create a GitHub Release
with the tarball, SHA-256 checksum, and generated release notes. Versions with a
prerelease suffix are marked as prereleases and do not replace the latest release.

Pushes to `main` or `production`, pull requests, and manual workflow runs perform verification
and retain downloadable workflow artifacts, but do not publish a release. No npm
token is needed; only the release job receives `contents: write` permission.

An existing release is never overwritten by a rerun. If a release upload fails
partway through, inspect the existing release or draft and its assets before
retrying. Correct an incomplete draft explicitly; use a new version for changes
to an already published release.

Windows installation is not covered by this initial release matrix. The CLI runs on Node.js.

## Desktop installation and updates

Desktop archives include their own Node runtime. Linux uses a `.tar.gz` and
requires GTK 4. Install `zenity` on Linux for the registry and artifact pickers
and for entry of backup passphrases. macOS and Windows use `.zip` archives.

For a first installation, download the archive and the signed manifest for the
same version, platform, and architecture from the release publisher. Obtain the
release public key in SPKI PEM format through an independently authenticated
channel. From a trusted checkout of this repository, use a separately installed
Node.js to verify the archive before extracting it. Verify a Linux x64 archive
with this command.

```sh
node apps/desktop/scripts/verify-archive.mjs ./relayjs-0.1.0-linux-x64.tar.gz ./relayjs-desktop-linux-x64.update.json /path/to/trusted-release-key.pem 0.1.0
```

The verifier uses the host Node.js platform and architecture. Extract into a new,
private directory only after verification succeeds. macOS trusted releases also
have a stapled notarization ticket, and Windows trusted releases have signed
executables. Local builds have no signed manifest. They use ad-hoc signing on
macOS and disable application updates.

Close RelayJS, then run the command for your platform from the root of the
extracted application. On macOS, this is the directory ending in `.app`.

| Platform             | Installer command                                                                                  | User-local installation                        |
| -------------------- | -------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| macOS                | `./Contents/Resources/backend/relayjs-node Contents/Resources/backend/release/install.mjs install` | `~/Applications/RelayJS.app`                   |
| Windows (PowerShell) | `.\resources\backend\relayjs-node.exe .\resources\backend\release\install.mjs install`             | `%LOCALAPPDATA%\Programs\RelayJS`              |
| Linux                | `./resources/backend/relayjs-node resources/backend/release/install.mjs install`                   | `${XDG_DATA_HOME:-~/.local/share}/relayjs/app` |

Run the installed `.app`, `bin/relayjs.exe`, or `bin/relayjs` as appropriate.
Installation uses a staged copy and retains one previous version on upgrades.
A failed replacement restores the prior application. A current installation
with missing executables can be repaired from a complete extracted copy or
rolled back to a complete previous copy. Incoming packages are checked for
their startup files before the current installation is moved. To switch back to the
retained version, close RelayJS and repeat the command from an extracted copy
with `rollback` in place of `install`. Use `uninstall` to remove both installed
versions. These actions preserve registries, identities, preferences, and
downloads in the separate state directory.

If an installer process is interrupted, its PID is in `desktop-lifecycle/installer.lock`
under the desktop state directory. Confirm that PID has exited before removing the
stale lock. Preserve the `.previous` application and any `.relayjs-install-*` recovery
directories beside the installation until you confirm the current app is usable.

In a trusted build, **Settings** offers **Check for updates** and **Download
verified update**. The updater verifies the Ed25519 signature using the release
public key embedded in the installed build. It checks the platform, architecture,
version, expiration, and registry store format before downloading. It requires
HTTPS and verifies the exact byte count and SHA-256 digest. The result is a
verified archive in the desktop state directory's `updates` folder. Close
RelayJS, extract that archive into a new directory, and run the installer command
above to apply the update. Registry artifact downloads and application updates
use separate trust paths.

## Build trusted desktop releases

The **Desktop apps** workflow builds local-mode packages on GitHub-hosted
runners. For trusted releases, use a private release repository that receives
reviewed commits on its protected `production` branch. Configure the
`desktop-release` environment to allow deployments only from that branch and
require reviewer approval. Restrict the `relayjs-signing` runner group to the
private repository and to
`OWNER/PRIVATE-REPO/.github/workflows/desktop-release.yml@refs/heads/production`,
using the private repository's owner and name. Register the
macOS and Windows signers in that group, using their standard OS labels, and
keep signing credentials on their respective runners. Run **Sign desktop
releases** manually from `production` with the versioned asset base URL.

- **macOS.** Install the Developer ID Application certificate and its private key in
  an accessible keychain and configure an Apple `notarytool` keychain profile.
  Set `RELAY_DESKTOP_MAC_IDENTITY`, `RELAY_DESKTOP_MAC_NOTARY_PROFILE`, and, for
  a dedicated keychain, `RELAY_DESKTOP_MAC_KEYCHAIN`. The packager signs nested
  code and the bundle, submits it to Apple, staples the accepted ticket, then
  builds the final archive. [Apple notarization documentation](https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution)
- **Windows.** Install the Authenticode signing certificate and private key in the
  runner user's certificate store. Set `RELAY_DESKTOP_WINDOWS_CERT_THUMBPRINT`,
  `RELAY_DESKTOP_WINDOWS_SIGNTOOL` to the Windows SDK executable, and
  `RELAY_DESKTOP_WINDOWS_TIMESTAMP_URL` to an HTTPS RFC 3161 timestamp service.
  The packager signs and verifies the launcher, UI, runtime, and native addons
  before creating the ZIP. [Microsoft SignTool documentation](https://learn.microsoft.com/en-us/windows/win32/seccrypto/signtool)
- **Application updates.** Set the `RELAY_DESKTOP_UPDATE_PRIVATE_KEY` environment
  secret to an Ed25519 private key in PKCS#8 PEM format. Set
  `RELAY_DESKTOP_UPDATE_PUBLIC_KEY` to its SPKI PEM public key and
  `RELAY_DESKTOP_UPDATE_MANIFEST_BASE_URL` to the stable HTTPS directory for latest
  manifests. Set the workflow input `asset_base_url` to the versioned HTTPS
  directory where the final archives will live. For a local trusted build, pass
  that value via `RELAY_DESKTOP_UPDATE_ASSET_BASE_URL`.

Set the desktop version in `apps/desktop/app.json` and
`apps/desktop/package.json` to a stable `major.minor.patch` version. Trusted
packages bundle the exact Node.js version in `.node-version`. On a configured
host running that version, the equivalent commands are

```sh
pnpm --filter @relayjs/desktop run package --release
pnpm --filter @relayjs/desktop run package:check --release
```

Trusted packaging fails when signing or update configuration is missing or
invalid. The packager computes checksums and signs the per-platform update
manifest after completing the final archive. Package verification rechecks the
archive digest, platform signatures where applicable, signed manifest, and
bundled-runtime smoke tests on the target platform.

The workflow retains outputs as CI artifacts. To distribute a release, publish
the archives and checksums to the versioned directory first. Then place the
corresponding `relayjs-desktop-<platform>-<arch>.update.json` files in the stable
manifest directory. Keep each signed manifest with its versioned archive for
first installs. Platform names are `linux`, `darwin`, and `win32`. Manifests
expire after 90 days. If you replace the signing key, distribute the new public
key through the independently authenticated channel used for first installs.

Desktop registry and output paths must be absolute and outside the application
installation, including its `.previous` copy. Portable and development builds
also protect these installed paths. Installation, rollback, and removal refuse to displace a tree
containing `.relay.lock` or a `registry.json`/`store` pair. If an older desktop
created a registry inside its application directory, quit RelayJS and move that
registry into a separate data directory before changing the installation. Keep
its complete contents together. Application data remains separate from all
installer operations.
