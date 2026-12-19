import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import { createRequire } from "node:module"
import path from "node:path"

export type OpenplanPtyAsset = {
  readonly source: string
  readonly version: string
  readonly sha256: string
}

type Target = {
  readonly platform: string
  readonly arch: string
  readonly libc?: "glibc" | "musl"
}

const core = createRequire(path.resolve(import.meta.dirname, "../../core/package.json"))
const pty = createRequire(core.resolve("@opencode/pty/package.json"))

/**
 * The published platform packages ship the daemon under the upstream name `opencode-pty`; builds produced from this
 * repository's own `packages/process-daemon` use `openplan-pty`. Prefer the repository name so a locally built daemon
 * wins, and fall back to the published name so a stock install can still be embedded.
 */
const helperNames = ["openplan-pty", "opencode-pty"] as const

async function resolveHelperBinary(
  name: string,
  require: ReturnType<typeof createRequire>,
  target: Target,
): Promise<string> {
  const extensible = target.platform === "win32"
  // Resolve through package.json rather than the binary path: the package's `exports` map only names its own helper,
  // so requiring a differently named file would throw ENOENT instead of letting us probe.
  const root = path.dirname(require.resolve(`${name}/package.json`))
  const tried: string[] = []
  for (const helper of helperNames) {
    const candidate = path.join(root, "bin", `${helper}${extensible ? ".exe" : ""}`)
    tried.push(candidate)
    if (await Bun.file(candidate).exists()) return candidate
  }
  throw new Error(`Missing PTY helper for ${name}. Looked for:\n${tried.map((item) => `  ${item}`).join("\n")}`)
}

export async function resolveOpenplanPty(target: Target): Promise<OpenplanPtyAsset | undefined> {
  if (target.platform !== "darwin" && target.platform !== "linux" && target.platform !== "win32") return undefined
  if (target.arch !== "arm64" && target.arch !== "x64") return undefined

  const suffix = [target.platform, target.arch, target.platform === "linux" ? (target.libc ?? "glibc") : undefined]
    .filter(Boolean)
    .map((value) => (value === "glibc" ? "gnu" : value))
    .join("-")
  const name = `@opencode/pty-${suffix}`
  const local = process.env.OPENPLAN_PTY_BIN
  if (local && (target.platform !== process.platform || target.arch !== process.arch))
    throw new Error("OPENPLAN_PTY_BIN can only be embedded in a build for the current platform and architecture")
  const signedRoot = process.env.OPENPLAN_SIGNED_HELPERS_DIR
  const signed =
    !local && signedRoot && target.platform === "win32"
      ? path.resolve(signedRoot, "openplan-pty", `win32-${target.arch}`, "openplan-pty.exe")
      : undefined
  if (signed && !(await Bun.file(signed).exists())) {
    throw new Error(`Missing signed openplan-pty helper for win32-${target.arch}: ${signed}`)
  }
  const source = local
    ? path.resolve(local)
    : (signed ?? (await resolveHelperBinary(name, pty, target)))
  const manifest: unknown = local
    ? { version: "local" }
    : JSON.parse(await readFile(pty.resolve(`${name}/package.json`), "utf8"))
  if (!manifest || typeof manifest !== "object" || !("version" in manifest) || typeof manifest.version !== "string")
    throw new Error(`Invalid package metadata for ${name}`)

  return {
    source,
    version: manifest.version,
    sha256: createHash("sha256")
      .update(await readFile(source))
      .digest("hex"),
  }
}
