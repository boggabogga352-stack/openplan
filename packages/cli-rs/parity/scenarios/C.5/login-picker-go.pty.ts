// The integration picker once a Go key is saved: OpenPlan Go joins the popular integrations (without one, as in
// `login-picker`, it stays hidden because OpenPlan Go connects through OpenPlan), then Escape.
import { definePty } from "../../pty/run"
import { integrationRoutes, integrations, sink } from "./fixture"
import { escape, first, press } from "./keys"

const go = { type: "credential", id: "cred_dddddddd0004", label: "Go", method: "key" }

export default definePty({
  args: ["auth", "login"],
  cols: 100,
  rows: 40,
  env: sink,
  server: {
    routes: integrationRoutes(
      integrations.map((item) => (item.id === "openplan-go" ? { ...item, connections: [go] } : item)),
    ),
  },
  steps: [first("Select integration", "picker"), press(escape, "cancelled", "Cancelled")],
  osc: [],
  exits: true,
  requests: true,
})
