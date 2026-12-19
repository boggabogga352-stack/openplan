export * as PromiseSdk from "./promise"

import { OpenPlan } from "@openplan/client"
import type { Plugin } from "@openplan/plugin"
import { Session } from "@openplan/schema/session"
import { Effect, Schema } from "effect"
import type { CreateOptions, Interface } from "../openplan"
import { EmbeddedHost } from "./host"

/** `OpenPlan.create` with the host hooks a runtime profile (such as workerd) needs, returning the host too. */
export async function createWithHost<H extends EmbeddedHost.RequestHandler = EmbeddedHost.RequestHandler>(
  options: CreateOptions = {},
  embed: EmbeddedHost.EmbedOptions<H> = {},
): Promise<{ readonly sdk: Interface; readonly host: EmbeddedHost.Interface<H> }> {
  const { plugins, instances, ...hostOptions } = options
  const host = await Effect.runPromise(
    EmbeddedHost.create(
      {
        ...hostOptions,
        plugins: await adaptPlugins(plugins),
        instances: instances
          ? {
              key: (session) => instances.key(Schema.encodeSync(Session.Info)(session)),
              configure: (key) =>
                Effect.gen(function* () {
                  const { PluginPromise } = yield* Effect.promise(() => import("@openplan/core/plugin/promise"))
                  const configuration = yield* Effect.tryPromise(async () => instances.configure(key))
                  return { plugins: configuration.plugins.map(PluginPromise.fromPromise) }
                }),
            }
          : undefined,
      },
      embed,
    ),
  )
  const client = OpenPlan.make({ baseUrl: "http://openplan.local", fetch: host.fetch })
  const register = async (plugin: Plugin.Plugin) => {
    const { PluginPromise } = await import("@openplan/core/plugin/promise")
    return host.runtime.runPromise(host.plugins.register(PluginPromise.fromPromise(plugin)))
  }
  return {
    host,
    sdk: {
      ...client,
      sessions: client.session,
      events: client.event,
      plugin: Object.assign(register, client.plugin),
      close: host.close,
      [Symbol.asyncDispose]: host.close,
    },
  }
}

async function adaptPlugins(plugins: ReadonlyArray<Plugin.Plugin> | undefined) {
  if (!plugins?.length) return undefined
  const { PluginPromise } = await import("@openplan/core/plugin/promise")
  return plugins.map(PluginPromise.fromPromise)
}
