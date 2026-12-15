# Implementation status

The core, CLI and desktop packages share the Node/pnpm monorepo. The desktop uses
the pinned Native SDK with a persistent Node owner and authenticated local IPC.
There is one publisher per registry and whole-registry device trust.

## Implemented

- Native desktop workflows for registry setup, trust, immutable publishing,
  verified downloads, offline caching and sharing.
- Native OS path/password dialogs, persisted transfer history, explicit retry,
  connection diagnostics and bootstrap/storage preferences.
- Exclusive OS ownership locks for each registry and desktop state directory;
  future-format rejection and migration of legacy desktop selection state.
- Encrypted streaming full-store backups and authenticated recovery preserving
  publisher/device keys. Passphrases remain outside UI replay and history.
- Storage preflight budgets and cancellable orphan cleanup that preserves
  manifest-referenced and physically shared blocks.
- Cross-platform packaging and CI definitions, bundled Node/native dependencies,
  relocation smoke checks, and compiled headless UI tests.
- Trusted Windows signing and Apple signing/notarization hooks with explicit
  release gates; Ed25519-signed update metadata, HTTPS download verification and
  staging; user-local install, stopped-app rollback and uninstall preserving data.

## Required release evidence

Local Linux checks do not establish Windows or macOS runtime behavior. Run the
committed CI matrix on those hosts, then perform the manual journeys in
[verification.md](verification.md), including native dialogs, keyboard focus,
clipboard, accessibility, sleep/wake, network interruption and actual disk-full
conditions. Headless tests exercise cancellation and controlled error paths.

Provision signing identities, Apple notarization credentials, the pinned update
public key and an HTTPS release feed before a trusted release. Publish signed
metadata only after uploading its final archive. Local development packages are
not trusted signed releases; update staging never executes an archive.

The active store remains unencrypted at rest. Use OS account protection and
full-disk encryption; encrypted backups do not replace those protections. Storage
budgets are preflight estimates, not hard quotas. Unicode paths preserve their
bytes, while the current SDK canvas font lacks some CJK glyphs.

Application updates are explicitly installed from a trusted extracted package;
there is no silent restart or automatic installation. Store format remains v1;
a future incompatible format needs an explicit migration and rollback policy.

Multiple publishers, SSO, per-artifact ACLs, npm protocol support, mobile apps and
a runtime rewrite remain outside this implementation.
