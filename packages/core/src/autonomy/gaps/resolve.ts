/** Path normalisation and relative module resolution against the set of provided source paths. */

export const normalizePath = (path: string): string =>
  path
    .replace(/\\/g, "/")
    .replace(/\/{2,}/g, "/")
    .replace(/^(?:\.\/)+/, "")

const directory = (path: string): string => {
  const index = path.lastIndexOf("/")
  return index === -1 ? "" : path.slice(0, index)
}

const join = (base: string, specifier: string): string => {
  const segments = (base === "" ? specifier : `${base}/${specifier}`).split("/")
  const out: string[] = []
  for (const segment of segments) {
    if (segment === "" || segment === ".") continue
    if (segment === "..") {
      out.pop()
      continue
    }
    out.push(segment)
  }
  return out.join("/")
}

const SUFFIXES = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx"]

const candidatesFor = (base: string): string[] => {
  const candidates = [base]
  const without = base.replace(/\.(?:[cm]?[jt]sx?)$/, "")
  if (without !== base) {
    for (const suffix of SUFFIXES) candidates.push(`${without}${suffix}`)
    candidates.push(`${without}/index.ts`, `${without}/index.tsx`, `${without}/index.js`)
  }
  const rewritten = base
    .replace(/\.js$/, ".ts")
    .replace(/\.jsx$/, ".tsx")
    .replace(/\.mjs$/, ".mts")
    .replace(/\.cjs$/, ".cts")
  if (rewritten !== base) candidates.push(rewritten)
  for (const suffix of SUFFIXES) candidates.push(`${base}${suffix}`)
  candidates.push(`${base}/index.ts`, `${base}/index.tsx`, `${base}/index.js`)
  return candidates
}

/**
 * Resolve a relative specifier from `fromPath` to one of the provided paths. Non-relative specifiers (packages,
 * aliases) are not resolved. Returns `undefined` when nothing matches.
 */
export const resolveSpecifier = (
  fromPath: string,
  specifier: string,
  available: ReadonlySet<string>,
): string | undefined => {
  if (!specifier.startsWith(".")) return undefined
  const base = join(directory(normalizePath(fromPath)), specifier)
  for (const candidate of candidatesFor(base)) {
    if (available.has(candidate)) return candidate
  }
  return undefined
}