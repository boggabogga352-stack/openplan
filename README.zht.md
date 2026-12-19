<p align="center">
  <a href="https://github.com/boggabogga352-stack/openplan">
    <picture>
      <source srcset=".github/assets/logo-ornate-dark.svg" media="(prefers-color-scheme: dark)">
      <source srcset=".github/assets/logo-ornate-light.svg" media="(prefers-color-scheme: light)">
      <img src=".github/assets/logo-ornate-light.svg" alt="OpenPlan logo">
    </picture>
  </a>
</p>
<p align="center">開源的 AI Coding Agent。</p>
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

### 安裝

```bash
# 直接安裝 (YOLO)
curl -fsSL https://openplan.ai/v2/install | bash

# 套件管理員
npm i -g @openplan/cli@latest      # 也可使用 bun/pnpm/yarn
brew install anomalyco/tap/openplan-v2 # macOS 與 Linux（推薦，始終保持最新）
brew install openplan              # macOS 與 Linux（官方 brew formula，更新頻率較低）
sudo pacman -S openplan            # Arch Linux (Stable)
paru -S openplan-beta              # Arch Linux (Latest from AUR)
mise use -g openplan               # 任何作業系統
nix run github:anomalyco/openplan  # Nix
```

> [!TIP]
> 安裝前請先移除 0.1.x 以前的舊版本。

### 桌面應用程式 (BETA)

OpenPlan 也提供桌面版應用程式。您可以從 [openplan.ai/download](https://openplan.ai/download) 下載。

| 平台                  | 下載連結                           |
| --------------------- | ---------------------------------- |
| macOS (Apple Silicon) | `openplan-desktop-mac-arm64.dmg`   |
| macOS (Intel)         | `openplan-desktop-mac-x64.dmg`     |
| Windows               | `openplan-desktop-win-x64.exe`     |
| Linux                 | `.deb`, `.rpm`, 或 AppImage        |

```bash
# macOS (Homebrew Cask)
brew install --cask openplan-desktop
```

#### 安裝目錄

安裝腳本將 OpenPlan 安裝到 `$HOME/.openplan/bin`。

### Agents

OpenPlan 內建了兩種 Agent，您可以使用 `Tab` 鍵快速切換。

- **build** - 預設模式，具備完整權限的 Agent，適用於開發工作。
- **plan** - 唯讀模式，適用於程式碼分析與探索。
  - 預設禁止修改檔案。
  - 執行 bash 指令前會詢問權限。
  - 非常適合用來探索陌生的程式碼庫或規劃變更。

此外，OpenPlan 還包含一個 **general** 子 Agent，用於處理複雜搜尋與多步驟任務。此 Agent 供系統內部使用，亦可透過在訊息中輸入 `@general` 來呼叫。

了解更多關於 [Agents](https://openplan.ai/docs/agents) 的資訊。

### 線上文件

關於如何設定 OpenPlan 的詳細資訊，請參閱我們的 [**官方文件**](https://openplan.ai/docs)。

### 參與貢獻

如果您有興趣參與 OpenPlan 的開發，請在提交 Pull Request 前先閱讀我們的 [貢獻指南 (Contributing Docs)](./CONTRIBUTING.md)。

### 基於 OpenPlan 進行開發

如果您正在開發與 OpenPlan 相關的專案，並在名稱中使用了 "openplan"（例如 "openplan-dashboard" 或 "openplan-mobile"），請在您的 README 中加入聲明，說明該專案並非由 OpenPlan 團隊開發，且與我們沒有任何隸屬關係。

---

**加入我們的社群** [飞书](https://applink.feishu.cn/client/chat/chatter/add_by_link?link_token=a53kb082-3aff-41fb-b412-b3e669334f16&qr_code=true) | [X.com](https://x.com/openplan)
