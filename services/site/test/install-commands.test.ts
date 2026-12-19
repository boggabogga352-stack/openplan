import { describe, expect, test } from "bun:test"
import path from "node:path"
import { Glob } from "bun"
import { desktopInstall, docsInstalls, installs, sdkInstalls } from "../src/lib/install-commands"

// The site shows OpenPlan 2. These names install OpenPlan 1 (see src/lib/install-commands.ts):
// the openplan-ai npm package, the unversioned install script, the tap's openplan formula and the
// openplan-bin AUR package. Scoped @openplan-ai/... packages are code samples, not installs.
const v1 = [
  { name: "the openplan-ai npm package", pattern: /(?<![@\w/-])openplan-ai(?![\w/-])/ },
  { name: "the OpenPlan 1 install script", pattern: /openplan\.ai\/install\b/ },
  { name: "the tap's OpenPlan 1 formula", pattern: /anomalyco\/tap\/openplan(?![\w-])/ },
  { name: "the openplan-bin AUR package", pattern: /\bopenplan-bin\b/ },
  { name: "the AUR openplan package", pattern: /\b(paru|yay|pacman) -S openplan(?![\w-])/ },
]

const app = path.join(import.meta.dir, "..")
// Site copy and the sources of every generated text file (llms.txt, llms-full.txt, the .md pages,
// the view-source comment, voice answers). Not .output: a stale build would fail the test.
const roots = ["src", "public", "script"]
const text = /\.(tsx?|jsx?|css|md|mdx|txt|json|html|xml|webmanifest)$/
// Stored GitHub data (script/github-snapshot.ts): past release notes may name OpenPlan 1 packages
// as history, not as an install command. The V1 docs are OpenPlan 1's, so they install it.
const exempt = (file: string) => file === "src/lib/github-snapshot.json" || file.startsWith("src/docs/v1/")
// `openplan-ai` is also the Rust crate on crates.io (packages/ai-rs). Allow crate mentions in the
// @openplan/ai docs and explicit Rust/Cargo lines while still blocking V1 npm/CLI installs.
const rustCrate = (file: string, line: string) =>
  file.startsWith("src/docs/content/build/ai/") ||
  /(?:cargo add openplan-ai|openplan-ai\s*=|(?:crates\.io\/crates|docs\.rs)\/openplan-ai|@openplan\/ai and openplan-ai)/.test(
    line,
  )

async function files() {
  const found = await Promise.all(
    roots.map((root) =>
      Array.fromAsync(new Glob(`${root}/**/*`).scan({ cwd: app, onlyFiles: true, dot: true })).then(
        (files) => files.map((file) => file.replaceAll("\\", "/")),
        () => [],
      ),
    ),
  )
  return found.flat().filter((file) => text.test(file) && !exempt(file) && !file.includes("node_modules"))
}

describe("install commands", () => {
  test("every command installs OpenPlan 2", () => {
    const commands = [
      ...installs.map((item) => item.command),
      ...docsInstalls.map((item) => item.code),
      ...sdkInstalls.map((item) => item.command),
      desktopInstall.command,
    ]
    commands.forEach((command) => v1.forEach((item) => expect(command).not.toMatch(item.pattern)))
    expect(installs.map((item) => item.command)).toEqual([
      "curl -fsSL https://openplan.ai/v2/install | bash",
      "npm install -g @openplan/cli",
      "bun install -g --trust @openplan/cli",
      "brew install anomalyco/tap/openplan-v2",
      "paru -S openplan-beta",
    ])
  })

  test("site copy and generated text name no OpenPlan 1 install", async () => {
    const list = await files()
    expect(list.length).toBeGreaterThan(100)
    const hits = (
      await Promise.all(
        list.map(async (file) =>
          (await Bun.file(path.join(app, file)).text()).split("\n").flatMap((line, index) =>
            // Comments may name the OpenPlan 1 packages to explain why the site doesn't.
            /^\s*(\/\/|\*|\/\*)/.test(line)
              ? []
              : v1
                  .filter(
                    (item) =>
                      item.pattern.test(line) &&
                      !(item.name === "the openplan-ai npm package" && rustCrate(file, line)),
                  )
                  .map((item) => `${file}:${index + 1} ${item.name}`),
          ),
        ),
      )
    ).flat()
    expect(hits).toEqual([])
  })
})
