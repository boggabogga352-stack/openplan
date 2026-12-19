<p align="center">
  <a href="https://github.com/boggabogga352-stack/openplan">
    <picture>
      <source srcset=".github/assets/logo-ornate-dark.svg" media="(prefers-color-scheme: dark)">
      <source srcset=".github/assets/logo-ornate-light.svg" media="(prefers-color-scheme: light)">
      <img src=".github/assets/logo-ornate-light.svg" alt="OpenPlan logo">
    </picture>
  </a>
</p>
<p align="center">OpenPlan je open source AI agent za programiranje.</p>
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

### Instalacija

```bash
# YOLO
curl -fsSL https://openplan.ai/v2/install | bash

# Package manageri
npm i -g @openplan/cli@latest      # ili bun/pnpm/yarn
brew install anomalyco/tap/openplan-v2 # macOS i Linux (preporučeno, uvijek ažurno)
brew install openplan              # macOS i Linux (zvanična brew formula, rjeđe se ažurira)
sudo pacman -S openplan            # Arch Linux (Stable)
paru -S openplan-beta              # Arch Linux (Latest from AUR)
mise use -g openplan               # Bilo koji OS
nix run github:anomalyco/openplan  # Nix
```

> [!TIP]
> Ukloni verzije starije od 0.1.x prije instalacije.

### Desktop aplikacija (BETA)

OpenPlan je dostupan i kao desktop aplikacija. Preuzmi je sa [openplan.ai/download](https://openplan.ai/download).

| Platforma             | Preuzimanje                        |
| --------------------- | ---------------------------------- |
| macOS (Apple Silicon) | `openplan-desktop-mac-arm64.dmg`   |
| macOS (Intel)         | `openplan-desktop-mac-x64.dmg`     |
| Windows               | `openplan-desktop-win-x64.exe`     |
| Linux                 | `.deb`, `.rpm`, ili AppImage       |

```bash
# macOS (Homebrew)
brew install --cask openplan-desktop
```

#### Instalacijski direktorij

Instalacijska skripta instalira OpenPlan u `$HOME/.openplan/bin`.

### Agenti

OpenPlan uključuje dva ugrađena agenta između kojih možeš prebacivati tasterom `Tab`.

- **build** - Podrazumijevani agent sa punim pristupom za razvoj
- **plan** - Agent samo za čitanje za analizu i istraživanje koda
  - Podrazumijevano zabranjuje izmjene datoteka
  - Traži dozvolu prije pokretanja bash komandi
  - Idealan za istraživanje nepoznatih codebase-ova ili planiranje izmjena

Uključen je i **general** pod-agent za složene pretrage i višekoračne zadatke.
Koristi se interno i može se pozvati pomoću `@general` u porukama.

Saznaj više o [agentima](https://openplan.ai/docs/agents).

### Dokumentacija

Za više informacija o konfiguraciji OpenPlan-a, [**pogledaj dokumentaciju**](https://openplan.ai/docs).

### Doprinosi

Ako želiš doprinositi OpenPlan-u, pročitaj [upute za doprinošenje](./CONTRIBUTING.md) prije slanja pull requesta.

### Gradnja na OpenPlan-u

Ako radiš na projektu koji je povezan s OpenPlan-om i koristi "openplan" kao dio naziva, npr. "openplan-dashboard" ili "openplan-mobile", dodaj napomenu u svoj README da projekat nije napravio OpenPlan tim i da nije povezan s nama.

---

**Pridruži se našoj zajednici** [Discord](https://discord.gg/openplan) | [X.com](https://x.com/openplan)
