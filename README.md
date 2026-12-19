<p align="center">
  <a href="https://github.com/boggabogga352-stack/openplan">
    <picture>
      <source srcset=".github/assets/logo-ornate-dark.svg" media="(prefers-color-scheme: dark)">
      <source srcset=".github/assets/logo-ornate-light.svg" media="(prefers-color-scheme: light)">
      <img src=".github/assets/logo-ornate-light.svg" alt="OpenPlan logo">
    </picture>
  </a>
</p>
<p align="center">A local-first AI coding agent for the terminal.</p>
<p align="center">
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/badge/license-MIT-242424?style=flat-square" /></a>
  <a href="https://github.com/boggabogga352-stack/openplan/releases"><img alt="Releases" src="https://img.shields.io/badge/releases-GitHub-242424?style=flat-square" /></a>
</p>

<p align="center">
  <a href="README.md">English</a> |
  <a href="README.zh.md">简体中文</a> |
  <a href="README.zht.md">繁體中文</a> |
  <a href="README.ko.md">한국어</a> |
  <a href="README.de.md">Deutsch</a> |
  <a href="README.es.md">Español</a> |
  <a href="README.fr.md">Français</a> |
  <a href="README.it.md">Italiano</a> |
  <a href="README.da.md">Dansk</a> |
  <a href="README.ja.md">日本語</a> |
  <a href="README.pl.md">Polski</a> |
  <a href="README.ru.md">Русский</a> |
  <a href="README.bs.md">Bosanski</a> |
  <a href="README.ar.md">العربية</a> |
  <a href="README.no.md">Norsk</a> |
  <a href="README.br.md">Português (Brasil)</a> |
  <a href="README.th.md">ไทย</a> |
  <a href="README.tr.md">Türkçe</a> |
  <a href="README.uk.md">Українська</a> |
  <a href="README.bn.md">বাংলা</a> |
  <a href="README.gr.md">Ελληνικά</a> |
  <a href="README.vi.md">Tiếng Việt</a>
</p>

---

## What this is

OpenPlan is an AI coding agent that runs on your own machine. You point it at a
directory, it reads files, runs commands, edits code, and keeps a transcript you
can resume later. The terminal UI, the HTTP server, session storage, MCP servers,
and the plugin host all live in this repository.

It descends from the MIT-licensed [opencode](https://github.com/sst/opencode)
codebase, renamed and rebuilt as OpenPlan. Credit for the original architecture
belongs to that project and its contributors.

There is no hosted service. No account to create, no cloud to sign into, and no
installer served from a domain the project does not own. Everything below is
either a file in this repo or an artifact attached to a GitHub release here.

## Requirements

- [Bun](https://bun.sh) 1.4.4 or newer. The repo pins exactly that version in
  `package.json` and `bun.lock`.
- `git` on `PATH`.
- Node.js 22+ only if you want the Node build (`bun run --cwd packages/cli
  build:node`) instead of the compiled binary.

## Install

### From a release

Every release on the [releases page](https://github.com/boggabogga352-stack/openplan/releases)
carries the same set of artifacts:

| Asset                              | Platform                    |
| ---------------------------------- | --------------------------- |
| `openplan-linux-x64.tar.gz`        | Linux, glibc, x86-64        |
| `OpenPlan-<version>-x64.AppImage`  | Linux, glibc, x86-64        |
| `openplan-windows-x64.zip`         | Windows, x86-64 (`exe`)     |
| `openplan-darwin-arm64.tar.gz`     | macOS, Apple silicon        |
| `openplan-<version>-source.zip`    | Source, zipped              |
| `openplan-<version>-source.tar.gz` | Source, tarball             |

Unpack the archive and run `bin/openplan`. The AppImage is self-contained:

```bash
chmod +x OpenPlan-2.6.4-x64.AppImage
./OpenPlan-2.6.4-x64.AppImage --help
```

### From source

```bash
git clone https://github.com/boggabogga352-stack/openplan.git
cd openplan
bun install
bun run --cwd packages/cli script/build.ts --single
# binary: packages/cli/dist/cli-<os>-<arch>/bin/openplan
```

`--single` builds for the machine you are on. Add `--skip-web-ui` when you do not
have the desktop web bundle at `packages/desktop/target/web`; the CLI works
without it. Cross-compiling is supported by passing `OPENPLAN_TARGET`, for
example `OPENPLAN_TARGET=win32-x64`, but the platform's native helper packages
must be installed first.

You can also run straight from source without building:

```bash
bun run dev          # TUI against a private server
bun run dev:site     # the documentation site in services/site
```

## Run it

```bash
openplan --help              # every subcommand
openplan auth login          # connect a model provider
openplan serve               # start the HTTP API and web server
openplan run "fix the failing test"
openplan session list
```

Sessions, credentials, and config live under `~/.config/openplan`,
`~/.local/share/openplan`, and `~/.local/state/openplan`. Set
`OPENPLAN_CONFIG_DIR` to move the config directory.

## Documentation

The docs are Markdown/MDX in `services/site/src/docs`. Nothing is deployed
publicly, so read them locally:

```bash
bun run dev:site
```

## Backend

The agent loop is split into two toolkits under `packages/core/src`:

- `autonomy/` — planning, scheduling, delegation contracts, verification,
  review, recovery, journals, replay, context paging, the repo graph.
- `engine/` — runtime machinery: cache, model router, circuit breaker, rate
  limiter, retry, metrics, health, audit log, secret redaction, request
  coalescing, work queue, retrieval index, chunker, token budget, diff
  application, JSON guard, shell-risk classifier, cost ledger, A/B experiments,
  evidence ledger, offline evaluation, resumable workflows.

Both are dependency-free and deterministic, and neither imports the UI. Run
their suites with:

```bash
cd packages/core
bun test test/autonomy-*.test.ts test/engine-*.test.ts
```

Type checking and linting from the repo root:

```bash
bun run check        # oxlint + ast-grep rules + tsc project build
bun run typecheck
```

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request. The short
version: small commits, one concern each, and run `bun run check` before you push.

## License

MIT. See [LICENSE](LICENSE). The original copyright notice from the opencode
project is kept in that file and must stay there.