<p align="center">
  <a href="https://github.com/boggabogga352-stack/openplan">
    <picture>
      <source srcset=".github/assets/logo-ornate-dark.svg" media="(prefers-color-scheme: dark)">
      <source srcset=".github/assets/logo-ornate-light.svg" media="(prefers-color-scheme: light)">
      <img src=".github/assets/logo-ornate-light.svg" alt="OpenPlan logo">
    </picture>
  </a>
</p>
<p align="center">AI-kodeagent med åpen kildekode.</p>
<p align="center">
  <a href="https://openplan.ai/discord"><img alt="Discord" src="https://img.shields.io/discord/1391832426048651334?style=flat-square&label=discord" /></a>
  <a href="https://www.npmjs.com/package/@openplan/cli"><img alt="npm" src="https://img.shields.io/badge/npm-@openplan%2Fcli-CB3837?style=flat-square&logo=npm&logoColor=white" /></a>
  <a href="https://github.com/boggabogga352-stack/openplan/actions/workflows/release.yml"><img alt="Build status" src="https://img.shields.io/badge/version-2.6.4-242424?style=flat-square" /></a>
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

<p align="center">
  <a href="https://github.com/boggabogga352-stack/openplan">
    <picture>
      <source srcset="services/site/public/v1/docs/assets/lander/openplan-banner-dark.png" media="(prefers-color-scheme: dark)">
      <source srcset="services/site/public/v1/docs/assets/lander/openplan-banner-light.png" media="(prefers-color-scheme: light)">
      <img src="services/site/public/v1/docs/assets/lander/openplan-banner-light.png" alt="OpenPlan" width="100%">
    </picture>
  </a>
</p>

---

### Installasjon

```bash
# YOLO
curl -fsSL https://openplan.ai/v2/install | bash

# Pakkehåndterere
npm i -g @openplan/cli@latest      # eller bun/pnpm/yarn
brew install anomalyco/tap/openplan-v2 # macOS og Linux (anbefalt, alltid oppdatert)
brew install openplan              # macOS og Linux (offisiell brew-formel, oppdateres sjeldnere)
sudo pacman -S openplan            # Arch Linux (Stable)
paru -S openplan-beta              # Arch Linux (Latest from AUR)
mise use -g openplan               # alle OS
nix run github:anomalyco/openplan  # Nix
```

> [!TIP]
> Fjern versjoner eldre enn 0.1.x før du installerer.

### Desktop-app (BETA)

OpenPlan er også tilgjengelig som en desktop-app. Last ned fra [openplan.ai/download](https://openplan.ai/download).

| Plattform             | Nedlasting                         |
| --------------------- | ---------------------------------- |
| macOS (Apple Silicon) | `openplan-desktop-mac-arm64.dmg`   |
| macOS (Intel)         | `openplan-desktop-mac-x64.dmg`     |
| Windows               | `openplan-desktop-win-x64.exe`     |
| Linux                 | `.deb`, `.rpm` eller AppImage      |

```bash
# macOS (Homebrew)
brew install --cask openplan-desktop
```

#### Installasjonsmappe

Installasjonsskriptet installerer OpenPlan i `$HOME/.openplan/bin`.

### Agents

OpenPlan har to innebygde agents du kan bytte mellom med `Tab`-tasten.

- **build** - Standard, agent med full tilgang for utviklingsarbeid
- **plan** - Skrivebeskyttet agent for analyse og kodeutforsking
  - Nekter filendringer som standard
  - Spør om tillatelse før bash-kommandoer
  - Ideell for å utforske ukjente kodebaser eller planlegge endringer

Det finnes også en **general**-subagent for komplekse søk og flertrinnsoppgaver.
Den brukes internt og kan kalles via `@general` i meldinger.

Les mer om [agents](https://openplan.ai/docs/agents).

### Dokumentasjon

For mer info om hvordan du konfigurerer OpenPlan, [**se dokumentasjonen**](https://openplan.ai/docs).

### Bidra

Hvis du vil bidra til OpenPlan, les [contributing docs](./CONTRIBUTING.md) før du sender en pull request.

### Bygge på OpenPlan

Hvis du jobber med et prosjekt som er relatert til OpenPlan og bruker "openplan" som en del av navnet; for eksempel "openplan-dashboard" eller "openplan-mobile", legg inn en merknad i README som presiserer at det ikke er bygget av OpenPlan-teamet og ikke er tilknyttet oss på noen måte.

---

**Bli med i fellesskapet** [Discord](https://discord.gg/openplan) | [X.com](https://x.com/openplan)
