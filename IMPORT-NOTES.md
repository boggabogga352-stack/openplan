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

## Branding artwork

The original wordmark and app icons were still OpenCode drawings, so they were
replaced with generated OpenPlan artwork (block-pixel wordmark `OPENPLAN` + `OP`
mark, dark/light, accent `#D8F36A`):

- `.github/assets/logo-ornate-{light,dark}.svg` - README header wordmark
- `services/site/public/brand/files/*` - wordmark, logo, avatar, square variants (svg + png)
- `services/site/public/docs/assets/logo-{light,dark}.svg`, `favicon.svg`, `favicon-v3.svg`
- app icons: `packages/desktop/apps/desktop/assets/{icon,icon-dev,icon-prod}/`
  (`icon.png`, `icon-1024.png`, `icon.ico`, `icon.icns` rebuilt, incl. `stray-icon.icns`
  and the `icon.icon` bundle), dev icon uses the accent background
- PWA icons `packages/desktop/apps/web/pwa/icons/*`
- site favicons / apple-touch icons in `services/site/public/`
- README hero banners: `services/site/public/v1/docs/assets/lander/openplan-banner-{dark,light}.png`

All 22 READMEs now use those local images (picture element with dark/light
variants) instead of `opencode.ai` URLs, and the status badges were replaced with
static ones because no npm package or CI workflow exists for this copy yet.

Screenshots that are raster captures of the running app (`screenshot.png`,
`packages/desktop/docs/assets/app-hero-*.png`) still show the old UI text - they
can only be refreshed by building and capturing the renamed app.

## Backend: batch / parallel tool family

New tools added under `packages/core/src/tool/plugin/`, all built on one shared
runtime (`packages/core/src/tool/batch.ts`) and registered in
`packages/core/src/plugin/internal.ts`:

| Tool | What it does |
| --- | --- |
| `multi_read` | many files/directories in one page-per-item call |
| `multi_write` | many files created/overwritten in one call |
| `multi_edit` | many string-replacement edits, same-path items applied in submission order |
| `multi_search` | many glob/grep queries, per-item output truncated |
| `multi_patch` | many patch documents, same-path items ordered, non-transactional |
| `multi_task` | many subagent tasks in parallel (concurrency clamped 1..8) |
| `team` | shared task board for named members: create / assign / run / status / message |

Shared properties: ordered `items` input, per-item success or failure (one bad
item never aborts the batch), bounded concurrency (default 8), hard cap of
`Batch.MAX_ITEMS` (64) items per call, and a `succeeded`/`failed` summary rendered
back to the model.

Also fixed while doing this: the external `@opencode/pty*` packages had been
renamed in `bun.lock` and in two imports, which broke `bun install` and
typecheck — restored. `packages/core/test/batch.test.ts` covers the batch
runtime (order, isolation, concurrency, guard, summarisation). Docs page:
`services/site/src/docs/content/batch-tools.mdx`.

## Backend: batch family, second pass

Ten parallel agents added test coverage and fixed the defects those tests exposed.

Runtime (`packages/core/src/tool/batch.ts`) gained opt-in controls, all
backward compatible: `failFast` (stop launching after the first failure, mark the
rest `skipped`), `retry` (bounded retries of typed `ToolFailure` only, with an
Effect delay), and `timeoutMs` (per attempt). Results are still ordered, still
size-guarded, and defaults are unchanged.

Fixes:

- `multi_write`, `multi_read`, `multi_search`, `multi_patch`: per-item failures no
  longer collapse into a generic string — the permission reason, not-found,
  wrong-kind and IO cause now reach the model.
- `multi_patch`: same-file ordering gates now key on canonical resolved paths, so
  `a.txt` and `./a.txt` serialize instead of racing.
- `multi_write`: removed a redundant size guard (the runtime already guards).
- `multi_read`: `offset`/`limit` now use the same integer schema as `read`, so
  fractional/negative paging is rejected instead of producing nonsense.
- `multi_search`: `include` on a glob item is rejected with guidance instead of
  silently ignored; truncation markers name both caps.
- All `multi_*` tools reject an empty `items` array instead of returning a no-op
  success.
- `team`: dependents of a failed task are marked `blocked` in the same run, the
  "nothing to run" message names blocking task ids, `create` refuses to discard a
  non-empty board without `reset: true`, and `assign` trims member names.

Coverage: `batch.test.ts` (7), `batch-control.test.ts` (9),
`tool-multi-read` (10), `tool-multi-write` (8), `tool-multi-edit` (7),
`tool-multi-search` (11), `tool-multi-patch` (9), `tool-multi-task` (9),
`tool-team` (10), `tool-batch-registration` (7) — 87 cases, all green, plus the
43-file tool suite (803 tests).

## Backend hardening pass (22 modules)

Twenty-two parallel agents improved runtime quality, speed and reliability. No UI
files were touched (`packages/ui`, `packages/desktop`, `services/site` untouched).

Reliability and correctness:
- `model-retry.ts` — explicit terminal vs transient classification, jittered backoff
  bounded by a total budget, provider `retry-after` honoured, decision reasons exposed
- `model-resolver.ts` — deterministic candidate ordering, `explain()` reason chain,
  memoised per config revision; failures name why nothing matched
- `usage-limits.ts` — exact sliding window, `retry-after` metadata, per-key isolation
- `blob-store.ts` — hash verification on read (corruption detected, not served),
  atomic temp+rename writes, refcount/byte stats
- `snapshot.ts` — content-addressed dedupe with entry refcounts and restore parity
- `kv.ts` — per-entry TTL, atomic compare-and-set, bounded store with eviction
- `persistent-pty` — output ring buffer with replay, counted drops, reconnect with
  gap reporting instead of silent loss
- `bus.ts` — per-subscriber bounded queues, isolation of throwing handlers, counted drops
- `mcp/` — TTL tool-list cache with invalidation, unreachable servers error instead of
  reporting an empty list
- `server/range.ts` — multi-range, suffix, `If-Range`, 416 with `Content-Range`
- `server/event-feed.ts` — per-subscriber backpressure, drop markers, heartbeats
- `ai/tool-runtime.ts` — per-tool timeout, single retry for idempotent tools only,
  structured failure metadata, slow-tool warnings

Speed and memory:
- `instruction-discovery.ts` — stat-fingerprint cache (no rescan on hit)
- `repository-cache.ts`, `shared-cache.ts` — LRU/TTL bounds, single-flight loads, stats
- `model-resolver.ts` — ~1400x faster repeated candidate analysis on a 600-model catalog
- `tool-output.ts`, `util/execute-output.ts` — head+tail elision, byte-accurate, UTF-8 safe
- `ripgrep.ts` — hard result ceiling, cancellation kills the child, search timeout
- `filesystem/batch.ts` — bounded-concurrency stat/read batches, cycle-safe walk
- `event-logger.ts` — per-kind rate limiting with suppression summaries
- `server/request-tracing.ts` — request spans with queue/handler/serialize breakdown
- `agent.ts` — revision-keyed registry memo, stable ordering, typo suggestions

Also fixed: `packages/ai/script/examples.ts` still keyed the AI entry point by the old
package name, which broke `packages/ai` typecheck after the rename.

Tests: 22 new test files, 216 cases, all green; 269 existing tests across the touched
modules re-run green; typecheck clean for core (2,306 files), server (1,797), ai (458),
util (79).
