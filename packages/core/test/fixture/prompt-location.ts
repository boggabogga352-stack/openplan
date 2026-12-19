import type { FileSystem } from "@openplan/core/filesystem"
import { Bus } from "@openplan/core/bus"
import { Image } from "@openplan/core/image"
import { LocationServiceMap } from "@openplan/core/location-service-map"
import { makeLocationServiceMap } from "./location-service-map"
import type { LocationServices } from "@openplan/core/location-services"
import { Plugin } from "@openplan/core/plugin"
import { PluginHooks } from "@openplan/core/plugin/hooks"
import { Skill } from "@openplan/core/skill"
import type { Location } from "@openplan/schema/location"
import { makeGlobalNode } from "@openplan/util/effect/app-node"
import { LayerNode } from "@openplan/util/effect/layer-node"
import { Effect, Layer } from "effect"

// Plain-prompt unit fixtures use virtual directories.
export const promptLocationNode = makeGlobalNode({
  service: LocationServiceMap.Service,
  layer: Layer.effect(
    LocationServiceMap.Service,
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      return yield* makeLocationServiceMap(
        (_ref: Location.Ref) =>
          LayerNode.compile(LayerNode.group([PluginHooks.node, Image.node, Skill.node, Plugin.node]), {
            replacements: [
              Bus.node.replace(Layer.succeed(Bus.Service, bus)),
              Plugin.node.replace(Layer.mock(Plugin.Service, { awaitActivation: Effect.void })),
            ],
          }) as unknown as Layer.Layer<LocationServices, FileSystem.DirectoryNotFoundError>,
      )
    }),
  ),
  deps: [Bus.node],
})
