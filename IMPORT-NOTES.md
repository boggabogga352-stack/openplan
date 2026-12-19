# Import notes

This repository is a **plain copy** of the upstream OpenCode source, with its own
history. It is **not** a GitHub fork.

| | |
| --- | --- |
| Upstream | `anomalyco/opencode` (`https://github.com/anomalyco/opencode`) |
| Ref imported | `dev` |
| Version | `2.6.4` |
| Imported at | 2026-12-19 |
| Files | 17,936 |
| License | MIT (see `LICENSE`) |

The desktop GUI is the target of this copy:

- `packages/desktop/apps/desktop` — native app shell (Rust / Rune, Windows + macOS + Linux)
- `packages/desktop/crates/*` — desktop crates (`opencode-ui`, `session-view`, `terminal`, `win-install`, ...)
- `packages/desktop/features`, `packages/desktop/plugins`, `packages/desktop/vendor`
- `packages/desktop/README.md` — toolchain, build and packaging instructions

## One difference from upstream

GitHub refuses to accept files under `.github/workflows/` from this connection
(it requires the `workflow` OAuth scope, which is not granted). Those 28 files
were therefore moved to `upstream-workflows/` instead of being dropped — same
content, same filenames, just a different directory. Everything else, including
`.github/actions`, `.github/release`, `.github/nix-hashes`, issue templates and
`CODEOWNERS`, is in place exactly as upstream has it.

To restore the real paths in a local clone:

```bash
mkdir -p .github/workflows && cp -a upstream-workflows/. .github/workflows/
```

## Refreshing from upstream

Either run the workflow-free script:

```bash
./scripts/import-upstream.sh dev
```

or run the script manually and push; it re-syncs the upstream `dev` branch into
this repository and commits the result.
## Rebrand: OpenCode -> OpenPlan

Every part of the app was renamed from OpenCode to OpenPlan:

- 9,523 files rewritten, 1,652 files/directories renamed (`.opencode/` -> `.openplan/`, `opencode-*` -> `openplan-*`)
- product strings, UI copy, docs, changelog, CLI/TUI banners
- npm workspace packages `@opencode/*` -> `@openplan/*`
- Rust crates `opencode-*` -> `openplan-*` (`openplan-desktop`, `openplan-ui`, `openplan-kernel`, ...)
- binaries/installers `openplan.exe`, `openplan-desktop-*`, `openplan-cli.exe`
- env vars `OPENCODE_*` -> `OPENPLAN_*` (396 distinct)
- config/state directory `~/.config/opencode` -> `~/.config/openplan`, URL scheme `openplan://`
- upstream self-links now point at this repository

Deliberately not renamed:

- `LICENSE` (MIT copyright notice of the original authors)
- external npm packages published by upstream, e.g. `@opencode/pty@0.6.1`
- third-party community projects and links (`github.com/<someone>/opencode-*`,
  `github.com/apps/opencode-agent`) - they are not part of this app

Any service endpoint that was `opencode.ai` is now `openplan.ai`; point those at
your own backend (models, auth, updates) before shipping.
