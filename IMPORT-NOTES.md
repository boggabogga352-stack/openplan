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