import path from "node:path"
import { OPENPLAN_CHANNEL } from "./version"

export function databasePath(data: string) {
  const filename =
    process.env.OPENPLAN_DB ??
    (["latest", "dev", "beta", "next", "prod"].includes(OPENPLAN_CHANNEL) ||
    process.env.OPENPLAN_DISABLE_CHANNEL_DB === "1" ||
    process.env.OPENPLAN_DISABLE_CHANNEL_DB === "true"
      ? "openplan.db"
      : `openplan-${OPENPLAN_CHANNEL.replace(/[^a-zA-Z0-9._-]/g, "-")}.db`)
  return filename === ":memory:" ? filename : path.resolve(data, filename)
}
