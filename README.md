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

OpenPlan is a local-first AI coding agent for the terminal. Point it at a directory and it reads
files, runs commands, edits code, and keeps a transcript you can pick up again tomorrow. The TUI,
the local HTTP server, SQLite sessions, MCP, and the plugin host all live in this repo.

It descends from the MIT-licensed [opencode](https://github.com/sst/opencode) codebase, renamed as
OpenPlan. The architecture is theirs; the copyright notice stays in LICENSE. No hosted service, no
account, no cloud, no installer from a domain this project does not own.

The old README advertised install channels that never existed: a global npm package, a couple of
system package managers, a curl script on a project domain. The package 404s and the domain does not
resolve. Anyone who tried it assumed the project was dead. It is not, so this file lists what ships.

## Install

[Bun](https://bun.sh) 1.4.4, pinned in `bun.lock`, plus `git`. Node 22 only for the Node build.

### From a release

Every release on the [releases page](https://github.com/boggabogga352-stack/openplan/releases)
carries these, plus a source zip and a tarball. Unpack and run `bin/openplan`; the AppImage is
self-contained, so chmod it and pass `--help`.

| Asset                              | Platform             |
| ---------------------------------- | -------------------- |
| `openplan-linux-x64.tar.gz`        | Linux, glibc, x86-64 |
| `OpenPlan-<version>-x64.AppImage`  | Linux, glibc, x86-64 |
| `openplan-windows-x64.zip`         | Windows, x86-64      |
| `openplan-darwin-arm64.tar.gz`     | macOS, Apple silicon |

### From source

```bash
git clone https://github.com/boggabogga352-stack/openplan.git
cd openplan
bun install
bun run --cwd packages/cli script/build.ts --single
# binary: packages/cli/dist/cli-<os>-<arch>/bin/openplan
```

`--single` builds for this machine. Add `--skip-web-ui` when `packages/desktop/target/web` is
missing, which it is on a fresh clone; the CLI runs without it. `bun run dev` runs the TUI from
source.

## Run it

```bash
openplan --help
openplan auth login                 # connect a model provider
openplan serve                      # local HTTP API and web server
openplan run "fix the failing test"
openplan session list
```

Config sits in `~/.config/openplan` (`OPENPLAN_CONFIG_DIR` moves it), with sessions and credentials
under `~/.local/share/openplan` and `~/.local/state/openplan`. Docs are Markdown and MDX in
`services/site/src/docs`. Nothing is deployed; `bun run dev:site` serves them.

## Backend

Two toolkits under `packages/core/src`, neither importing the UI. `autonomy/` handles planning,
scheduling, delegation contracts, verification, review, recovery, journals, replay, context paging,
and the repo graph. `engine/` is runtime machinery: cache, model router, circuit breaker, rate
limiter, retry, metrics, redaction. Both are dependency-free, deterministic, and testable alone:

```bash
cd packages/core
bun test test/autonomy-*.test.ts test/engine-*.test.ts
```

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md). One concern per commit, and `bun run check` before you push.

## License

MIT. See [LICENSE](LICENSE). The opencode copyright notice there is part of the terms and stays.
