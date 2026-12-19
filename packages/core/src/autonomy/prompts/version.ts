/** Compare two version strings segment by segment, so `1.10.0` sorts after `1.9.0` and `2.0.0-beta` before `2.0.0`. */
export const compareVersions = (left: string, right: string): number => {
  const a = left.match(/\d+|\D+/g) ?? []
  const b = right.match(/\d+|\D+/g) ?? []
  for (let index = 0; index < Math.min(a.length, b.length); index++) {
    const x = a[index]!
    const y = b[index]!
    const numeric = /^\d/.test(x) && /^\d/.test(y)
    const delta = numeric ? Number(x) - Number(y) : x < y ? -1 : x > y ? 1 : 0
    if (delta !== 0) return delta < 0 ? -1 : 1
  }
  return a.length < b.length ? -1 : a.length > b.length ? 1 : 0
}

export const compareStrings = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0)