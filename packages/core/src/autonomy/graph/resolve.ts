/**
 * Turning module specifiers into indexed paths.
 *
 * TS/JS resolution is the usual relative-path search: exact path, `.ts`/`.tsx`/`.js` siblings, then `index.*`. A `./x.js`
 * specifier also tries `./x.ts`, because TS source frequently imports its own emitted extension. Bare specifiers are
 * external and never resolve. Rust resolution is heuristic: `crate::`, `self::` and `super::` are anchored on the
 * detected source root, and trailing segments are dropped until a module file matches, so `use crate::model::Thing`
 * resolves whether `Thing` is the module or an item inside it.
 */
export const normalizePath = (path: string): string => {
  const parts: string[] = []
  for (const part of path.replaceAll("\\", "/").split("/")) {
    if (part === "" || part === ".") continue
    if (part === "..") {
      parts.pop()
      continue
    }
    parts.push(part)
  }
  return parts.join("/")
}

export const dirname = (path: string): string => {
  const at = path.lastIndexOf("/")
  return at === -1 ? "" : path.slice(0, at)
}

export const basename = (path: string): string => path.slice(path.lastIndexOf("/") + 1)

const TS_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".d.ts", ".js", ".jsx", ".mjs", ".cjs"] as const

const RUST_EXTENSIONS = [".rs"] as const

const EXTERNAL_CRATES = new Set(["std", "core", "alloc", "proc_macro", "test"])

const emittedToSource = (path: string): readonly string[] => {
  const out: string[] = []
  if (path.endsWith(".js")) out.push(`${path.slice(0, -3)}.ts`, `${path.slice(0, -3)}.tsx`)
  if (path.endsWith(".jsx")) out.push(`${path.slice(0, -4)}.tsx`)
  if (path.endsWith(".mjs")) out.push(`${path.slice(0, -4)}.mts`)
  if (path.endsWith(".cjs")) out.push(`${path.slice(0, -4)}.cts`)
  return out
}

export const resolveTypeScript = (from: string, specifier: string, files: ReadonlySet<string>): string | undefined => {
  if (!specifier.startsWith(".") && !specifier.startsWith("/")) return undefined
  const base = specifier.startsWith("/") ? normalizePath(specifier) : normalizePath(`${dirname(from)}/${specifier}`)
  if (base === "") return undefined
  const candidates = [base, ...emittedToSource(base)]
  for (const extension of TS_EXTENSIONS) candidates.push(base + extension)
  for (const extension of TS_EXTENSIONS) candidates.push(`${base}/index${extension}`)
  for (const candidate of candidates) if (files.has(candidate)) return candidate
  return undefined
}

const moduleDirectory = (path: string): string => {
  const directory = dirname(path)
  const name = basename(path)
  if (!name.endsWith(".rs")) return directory
  const stem = name.slice(0, -3)
  if (stem === "mod" || stem === "lib" || stem === "main") return directory
  return normalizePath(`${directory}/${stem}`)
}

const crateRoot = (path: string): string => {
  const at = path.indexOf("/src/")
  if (at >= 0) return path.slice(0, at + 4)
  return path.startsWith("src/") ? "src" : ""
}

const findModule = (segments: readonly string[], files: ReadonlySet<string>): string | undefined => {
  if (segments.length === 0) return undefined
  const joined = segments.join("/")
  const candidates: string[] = []
  for (const extension of RUST_EXTENSIONS) candidates.push(joined + extension)
  for (const extension of RUST_EXTENSIONS) candidates.push(`${joined}/mod${extension}`)
  for (const candidate of candidates) if (files.has(candidate)) return candidate
  return undefined
}

export const resolveRust = (from: string, specifier: string, files: ReadonlySet<string>): string | undefined => {
  const cleaned = specifier.replace(/::\*$/g, "").replace(/::self$/g, "")
  if (cleaned === "" || cleaned === "self") return undefined
  const parts = cleaned.split("::").filter((part) => part !== "")
  if (parts.length === 0) return undefined

  const head = parts[0]
  let bases: readonly string[]
  let rest: readonly string[]
  if (head === "crate") {
    const root = crateRoot(from)
    if (root === "") return undefined
    bases = [root]
    rest = parts.slice(1)
  } else if (head === "self") {
    bases = [moduleDirectory(from)]
    rest = parts.slice(1)
  } else if (head === "super") {
    let directory = moduleDirectory(from)
    let index = 0
    while (parts[index] === "super") {
      directory = dirname(directory)
      index += 1
    }
    bases = [directory]
    rest = parts.slice(index)
  } else {
    if (EXTERNAL_CRATES.has(head)) return undefined
    const module = moduleDirectory(from)
    const root = crateRoot(from)
    bases = root !== "" && root !== module ? [module, root] : [module]
    rest = parts
  }

  for (const base of bases) {
    const baseSegments = base.split("/").filter((segment) => segment !== "")
    for (let length = rest.length; length >= 0; length--) {
      const found = findModule([...baseSegments, ...rest.slice(0, length)], files)
      if (found) return found
    }
  }
  return undefined
}
