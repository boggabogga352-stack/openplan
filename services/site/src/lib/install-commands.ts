// Every OpenPlan install command the site shows: the home install row, the Terminal, Mini and SDK
// pages, the docs, llms.txt, the view-source comment, voice answers and the console API.
// Checked on 5 Nov 2026 against the release workflow on origin/dev (.github/release/publish-npm.sh,
// publish-homebrew.sh, publish-aur.sh, the repo's install script) and the live registries, where each
// one installed OpenPlan 2.2.5:
// - npm: @openplan/cli, dist-tag latest = 2.2.5. Its postinstall links the platform binary, so Bun
//   needs --trust and pnpm needs --allow-build. mise resolves `openplan` to npm:@openplan/cli.
// - https://openplan.ai/v2/install reads openplan.ai/update/api/latest/cli/npm (@openplan/cli 2.2.5).
// - Homebrew: anomalyco/tap/openplan-v2 = 2.2.5. AUR: openplan-beta = 2.2.5-1.
// OpenPlan 1 still lives under the old names: the openplan-ai npm package (1.19.5),
// https://openplan.ai/install, anomalyco/tap/openplan (1.19.5) and the openplan-bin AUR package
// (1.19.5). test/install-commands.test.ts keeps them out of the site.

/** The home install row, the Terminal and Mini pages, llms.txt, the console API and the view-source comment. */
export const installs = [
  { id: "curl", name: "Script", command: "curl -fsSL https://openplan.ai/v2/install | bash" },
  { id: "npm", name: "npm", command: "npm install -g @openplan/cli" },
  { id: "bun", name: "Bun", command: "bun install -g --trust @openplan/cli" },
  { id: "brew", name: "Homebrew", command: "brew install anomalyco/tap/openplan-v2" },
  { id: "paru", name: "AUR", command: "paru -S openplan-beta" },
] as const

/** The docs intro's install tabs: every channel that installs OpenPlan 2. */
export const docsInstalls = [
  { label: "curl", code: installs[0].command },
  { label: "homebrew", code: installs[3].command },
  { label: "npm", code: installs[1].command },
  { label: "bun", code: installs[2].command },
  { label: "pnpm", code: "pnpm add -g --allow-build=@openplan/cli @openplan/cli" },
  { label: "yarn", code: "yarn global add @openplan/cli" },
  { label: "vite+", code: "vp install -g @openplan/cli" },
  { label: "aur", code: installs[4].command },
  { label: "mise", code: "mise use -g openplan" },
]

/** The v2 SDK (@openplan/sdk, dist-tag latest = 2.2.5). */
export const sdkInstalls = [
  { id: "npm", command: "npm i @openplan/sdk" },
  { id: "bun", command: "bun add @openplan/sdk" },
] as const

/** @openplan/ai and openplan-ai (Rust) install commands. */
export const aiInstalls = [
  { id: "bun", command: "bun add @openplan/ai" },
  { id: "npm", command: "npm i @openplan/ai" },
  { id: "cargo", command: "cargo add openplan-ai" },
] as const

/** The desktop app's Homebrew cask (openplan-desktop = 2.2.5). */
export const desktopInstall = { id: "cask", command: "brew install --cask openplan-desktop" }
