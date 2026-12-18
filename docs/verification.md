# Desktop verification

Use the Node.js version in `.node-version` and the pinned pnpm version from
`package.json`. Run `pnpm install --frozen-lockfile`. Run
`pnpm run desktop:setup` once for the pinned Native SDK toolchain. Linux builds
require GTK4 development libraries and `pkg-config`. Native dialogs use `zenity`.

Run these checks without opening an application window:

```
pnpm run lint
pnpm run check
pnpm run test
pnpm run desktop:check
pnpm run desktop:test
pnpm --filter @relayjs/desktop test:native
pnpm run desktop:package
pnpm run desktop:package:check
```

Core and backend tests use temporary directories and isolated local test peers.
The Native SDK tests compile the real UI and drive its widget tree with recorded
fake process events. They check selection, Unicode paths, cancellation, settings,
history, retry, and deterministic replay. They do not launch a GUI or development
server. Package checks exercise the bundled Node runtime and native launcher in an
extracted temporary application directory, without opening the UI.

For manual testing, the user starts `pnpm run desktop:dev` or the extracted
application. Development uses `.relayjs/desktop-development` and must leave the
installed application's registry and preferences untouched. There is no browser URL. Use disposable registry directories and
files; quit the application before deleting them. Do not point recovery or
installation tests at real data.

| Entry            | Action                                                 | Expected result                                                                |
| ---------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------ |
| Registry         | Create new in an empty directory                       | Publisher key and device identity appear                                       |
| Registry         | Join with a public registry key in a fresh directory   | Reader identity appears; publisher remains separate                            |
| Trusted devices  | Exchange identities and trust on both devices          | Sharing connects only mutually trusted devices                                 |
| Publish          | Choose a Unicode/spaced path; publish an exact version | Version appears with size and SHA-256; duplicate version fails                 |
| Artifacts        | Choose save location; Download                         | Verified bytes appear; existing output is unchanged on failure                 |
| Artifacts        | Keep offline; stop sharing; disconnect network         | Cached content remains available                                               |
| Transfer history | Select a failed/interrupted transfer; Retry            | Original request retries explicitly; existing files remain protected           |
| Settings         | Save bootstrap endpoints and storage budget            | Values survive restart; malformed endpoints/budgets are rejected               |
| Settings         | Connection diagnostics                                 | Connection status and storage usage appear without waiting for a missing peer  |
| Settings         | Preview cleanup then remove orphan content             | Published content remains; only unreferenced logical blobs are removed         |
| Registry         | Create encrypted backup; recover into a new path       | Native password prompt; recovered publisher retains identity and can publish   |
| Registry         | Recover with wrong password or modified archive        | Error; destination is not published                                            |
| Settings         | Check/download application update                      | Only a newer, compatible, correctly signed archive is staged; nothing executes |
| Registry         | Close then reopen; quit while sharing                  | Store lock releases and the next process can open it                           |

Unicode path tests prove byte preservation, not font coverage. The SDK bundled
canvas font currently lacks some CJK glyphs; native OS choosers use system fonts.

Check keyboard focus, Enter submission, clipboard, native chooser cancellation,
accessibility names, sleep/wake, network interruption, disk-full errors, competing
store access, and shutdown on each real target OS. Windows and macOS runtime,
trusted signing/notarization, and these manual GUI journeys need their own host
and credential evidence; a Linux build or headless widget test cannot prove them.

The `.gitattributes` policy keeps tracked text files in LF form on every host.
When changing this policy, verify a fresh checkout with `core.autocrlf=true` and
run Biome there. A passing Linux checkout does not test Windows checkout rules.

For test resources, use `deferCleanup` from `test/helpers/cleanup.js`. Register
cleanup immediately after acquiring each directory, registry, session, stream,
or test network. Cleanup runs in reverse order and awaits each callback, so
Windows database handles close before their directories are removed. Register
resources separately so one cleanup failure does not skip the remaining cleanup.
