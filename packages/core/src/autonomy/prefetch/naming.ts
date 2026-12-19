/**
 * Name handling shared by the prefetch predictor: splitting identifiers into lowercase words so that the same concept
 * matches no matter how it is spelled (`fetch-user`, `fetch_user`, `fetchUser`, `FetchUser`).
 */

const NON_WORD = /[^A-Za-z0-9]+/
const LOWER_UPPER = /([a-z0-9])([A-Z])/g
const ACRONYM = /([A-Z]+)([A-Z][a-z])/g

/** Split a path segment or identifier into lowercase words. `fetchUserData` and `fetch-user-data` both give three. */
export const tokenize = (value: string): string[] => {
  const tokens: string[] = []
  for (const chunk of value.split(NON_WORD)) {
    if (chunk === "") continue
    for (const part of chunk.replace(LOWER_UPPER, "$1 $2").replace(ACRONYM, "$1 $2").split(" ")) {
      if (part !== "") tokens.push(part.toLowerCase())
    }
  }
  return tokens
}

/** Case- and separator-insensitive key for a name: `fetchUserData` → `fetchuserdata`. */
export const normalise = (value: string): string => tokenize(value).join("")

/** Base name of a path. */
export const basename = (path: string): string => {
  const slash = path.lastIndexOf("/")
  return slash === -1 ? path : path.slice(slash + 1)
}

/** Directory part of a path, without a trailing slash. The empty string for a top-level file. */
export const dirname = (path: string): string => {
  const slash = path.lastIndexOf("/")
  return slash === -1 ? "" : path.slice(0, slash)
}

/** File name without its final extension. `a.test.ts` → `a.test`. */
export const stem = (path: string): string => {
  const base = basename(path)
  const dot = base.indexOf(".")
  return dot === -1 ? base : base.slice(0, dot)
}

/** Every leading-dot extension of a file, outermost first: `a.test.ts` → [".ts", ".test.ts"]. */
export const extensions = (path: string): string[] => {
  const base = basename(path)
  const parts = base.split(".")
  const found: string[] = []
  for (let index = parts.length - 1; index > 0; index -= 1) found.push(parts.slice(index).join("."))
  return found
}