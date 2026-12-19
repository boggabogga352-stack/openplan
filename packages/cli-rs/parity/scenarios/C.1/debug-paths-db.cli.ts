// `debug paths db` with a relative `OPENPLAN_DB`, which resolves against the data directory.
import { defineCli } from "../../cli/run"

export default defineCli({
  args: ["debug", "paths", "db"],
  env: { OPENPLAN_DB: "../custom/./my.db" },
})
