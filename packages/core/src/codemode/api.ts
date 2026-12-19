export * as CodeModeApi from "./api.js"

import { makeGlobalNode } from "@openplan/util/effect/app-node"
import { Context, Effect, Layer } from "effect"

export interface Interface {
  readonly fetch: (request: Request) => Effect.Effect<Response, Error>
}

/** Sends a Code Mode `openplan://` request to this process's OpenPlan API. The server provides the real one. */
export class Service extends Context.Service<Service, Interface>()("@openplan/CodeModeApi") {}

const failing = (message: string): Interface => ({ fetch: () => Effect.fail(new Error(message)) })

export const unavailable = failing("openplan:// URLs are unavailable in this environment.")

export const disabled = failing(
  'openplan:// URLs are off. In a local or dev build, enable them with OPENPLAN_FLAGS=openplan_api or "experimental": { "openplan_api": true }.',
)

export const node = makeGlobalNode({
  service: Service,
  layer: Layer.succeed(Service, unavailable),
  deps: [],
})

/**
 * The API path and query an `openplan:///api/...` URL names.
 * Only that form is accepted: no host (which keeps `openplan://<host>/` free for reaching another server later) and
 * nothing outside `/api/`.
 */
export function path(raw: string) {
  const parsed = URL.parse(raw)
  if (!parsed || !raw.startsWith("openplan:///") || !parsed.pathname.startsWith("/api/"))
    return Effect.fail(
      new TypeError(`Invalid openplan URI "${raw}": use openplan:///api/..., for example "openplan:///api/session".`),
    )
  return Effect.succeed(`${parsed.pathname}${parsed.search}`)
}
