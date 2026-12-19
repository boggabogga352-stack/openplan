<p align="center">
  <a href="https://github.com/boggabogga352-stack/openplan">
    <picture>
      <source srcset=".github/assets/logo-ornate-dark.svg" media="(prefers-color-scheme: dark)">
      <source srcset=".github/assets/logo-ornate-light.svg" media="(prefers-color-scheme: light)">
      <img src=".github/assets/logo-ornate-light.svg" alt="OpenPlan logo">
    </picture>
  </a>
</p>
<p align="center">Den open source AI-kodeagent.</p>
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

### Installation

```bash
# YOLO
curl -fsSL https://openplan.ai/v2/install | bash

# Pakkehåndteringer
npm i -g @openplan/cli@latest      # eller bun/pnpm/yarn
brew install anomalyco/tap/openplan-v2 # macOS og Linux (anbefalet, altid up to date)
brew install openplan              # macOS og Linux (officiel brew formula, opdateres sjældnere)
sudo pacman -S openplan            # Arch Linux (Stable)
paru -S openplan-beta              # Arch Linux (Latest from AUR)
mise use -g openplan               # alle OS
nix run github:anomalyco/openplan  # Nix
```

> [!TIP]
> Fjern versioner ældre end 0.1.x før installation.

### Desktop-app (BETA)

OpenPlan findes også som desktop-app. Download fra [openplan.ai/download](https://openplan.ai/download).

| Platform              | Download                           |
| --------------------- | ---------------------------------- |
| macOS (Apple Silicon) | `openplan-desktop-mac-arm64.dmg`   |
| macOS (Intel)         | `openplan-desktop-mac-x64.dmg`     |
| Windows               | `openplan-desktop-win-x64.exe`     |
| Linux                 | `.deb`, `.rpm`, eller AppImage     |

```bash
# macOS (Homebrew)
brew install --cask openplan-desktop
```

#### Installationsmappe

Installationsscriptet installerer OpenPlan i `$HOME/.openplan/bin`.

### Agents

OpenPlan har to indbyggede agents, som du kan skifte mellem med `Tab`-tasten.

- **build** - Standard, agent med fuld adgang til udviklingsarbejde
- **plan** - Skrivebeskyttet agent til analyse og kodeudforskning
  - Afviser filredigering som standard
  - Spørger om tilladelse før bash-kommandoer
  - Ideel til at udforske ukendte kodebaser eller planlægge ændringer

Derudover findes der en **general**-subagent til komplekse søgninger og flertrinsopgaver.
Den bruges internt og kan kaldes via `@general` i beskeder.

Læs mere om [agents](https://openplan.ai/docs/agents).

### Dokumentation

For mere info om konfiguration af OpenPlan, [**se vores docs**](https://openplan.ai/docs).

### Bidrag

Hvis du vil bidrage til OpenPlan, så læs vores [contributing docs](./CONTRIBUTING.md) før du sender en pull request.

### Bygget på OpenPlan

Hvis du arbejder på et projekt der er relateret til OpenPlan og bruger "openplan" som en del af navnet; f.eks. "openplan-dashboard" eller "openplan-mobile", så tilføj en note i din README, der tydeliggør at projektet ikke er bygget af OpenPlan-teamet og ikke er tilknyttet os på nogen måde.

---

**Bliv en del af vores community** [Discord](https://discord.gg/openplan) | [X.com](https://x.com/openplan)
