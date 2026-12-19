import { Agent } from "@openplan/core/agent"
import { App } from "@openplan/core/app"
import { Artifact } from "@openplan/core/artifact"
import { BlobStore } from "@openplan/core/blob-store"
import { AISDK } from "@openplan/core/aisdk"
import { Automation } from "@openplan/core/automation"
import { Command } from "@openplan/core/command"
import { Config } from "@openplan/core/config"
import { Credential } from "@openplan/core/credential"
import { Database } from "@openplan/core/database/database"
import { aiHttpClient } from "@openplan/core/effect/app-node-platform"
import { Environment } from "@openplan/core/environment/index"
import { FileAccess } from "@openplan/core/file-access"
import { Flag } from "@openplan/core/flag"
import { LayerNodePlatform } from "@openplan/util/effect/app-node-platform"
import { AppProcess } from "@openplan/util/process"
import { LayerNode } from "@openplan/util/effect/layer-node"
import { Bus } from "@openplan/core/bus"
import { FileSystem } from "@openplan/core/filesystem"
import { FSUtil } from "@openplan/util/fs-util"
import { Global } from "@openplan/util/global"
import { Form } from "@openplan/core/form"
import { Generate } from "@openplan/core/generate"
import { InstructionDiscovery } from "@openplan/core/instruction-discovery"
import { Identity } from "@openplan/core/identity"
import { Integration } from "@openplan/core/integration"
import { Job } from "@openplan/core/job"
import { KV } from "@openplan/core/kv"
import { Location } from "@openplan/core/location"
import { Machines } from "@openplan/core/machine/machines"
import { Mcp } from "@openplan/core/mcp/index"
import { Model } from "@openplan/core/model"
import { ModelsDev } from "@openplan/core/models-dev"
import { Npm } from "@openplan/util/npm"
import { Plugin } from "@openplan/core/plugin"
import { PluginHooks } from "@openplan/core/plugin/hooks"
import { ProviderRefresh } from "@openplan/core/plugin/provider/refresh"
import { Provider } from "@openplan/core/provider"
import { PushList } from "@openplan/core/push/list"
import { PushSender } from "@openplan/core/push/sender"
import { Session } from "@openplan/core/session"
import { SessionInbox } from "@openplan/core/session/inbox"
import { SessionRunnerModel } from "@openplan/core/session/runner/model"
import { SharedCache } from "@openplan/core/shared-cache"
import { InstructionEntry } from "@openplan/core/session/instruction-entry"
import { PersistentPty } from "@openplan/core/persistent-pty"
import { LocationServiceMap } from "@openplan/core/location-service-map"
import { AppNodeBuilder } from "@openplan/core/effect/app-node-builder"
import { Permission } from "@openplan/core/permission"
import { Reference } from "@openplan/core/reference"
import { Rpc } from "@openplan/core/rpc"
import { Skill } from "@openplan/core/skill"
import { SkillDiscovery } from "@openplan/core/skill/discovery"
import { Watcher } from "@openplan/core/filesystem/watcher"
import { Tool } from "@openplan/core/tool"
import { Vcs } from "@openplan/core/vcs"
import { VideoGeneration } from "@openplan/core/video-generation"
import { WebSearch } from "@openplan/core/websearch"
import { Worktree } from "@openplan/core/worktree"
import { WorktreeStrategies } from "@openplan/core/worktree/strategies"
import { Effect, Layer } from "effect"
import { tempLocationLayer } from "../fixture/location"
import { emptyMcpLayer } from "../fixture/mcp"
import { offlineModels } from "../fixture/models"

const npmLayer = Layer.succeed(
  Npm.Service,
  Npm.Service.of({
    add: (name) => Effect.succeed({ directory: "", name }),
    resolve: (name) => Effect.succeed({ directory: "", name }),
    check: () => Effect.succeed(false),
    update: (name) => Effect.succeed({ directory: "", name }),
    follows: () => Effect.succeed(false),
    reject: () => Effect.succeed(false),
    which: () => Effect.undefined,
  }),
)

const generateLayer = Layer.succeed(
  Generate.Service,
  Generate.Service.of({
    text: () => Effect.succeed(""),
    speech: () => Effect.die("unused"),
    image: () => Effect.die("unused"),
    decisions: () => Effect.die("unused"),
    transcription: () => Effect.die("unused"),
    video: {
      start: () => Effect.die("unused"),
      status: () => Effect.die("unused"),
      result: () => Effect.die("unused"),
      cancel: () => Effect.die("unused"),
    },
  }),
)

const configLayer = Config.testLayer()

const permissionLayer = Layer.succeed(
  Permission.Service,
  Permission.Service.of({
    close: Effect.void,
    ask: (input) => Effect.succeed({ id: input.id ?? Permission.ID.create(), effect: "ask" }),
    assert: () => Effect.void,
    assertNotDenied: () => Effect.void,
    allows: () => Effect.succeed(false),
    reply: () => Effect.void,
    get: () => Effect.succeed(undefined),
    forSession: () => Effect.succeed([]),
    list: () => Effect.succeed([]),
    nested: () => Effect.void,
  }),
)

export const makePluginTestLayer = (
  permission = permissionLayer,
  generate = generateLayer,
  replacements: LayerNode.Replacements = [],
) =>
  AppNodeBuilder.build(
    LayerNode.group([
      App.node,
      AppProcess.node,
      FileSystem.node,
      FSUtil.node,
      Location.node,
      Npm.node,
      Credential.node,
      Config.node,
      Flag.node,
      Database.node,
      Environment.node,
      FileAccess.node,
      Global.node,
      Bus.node,
      Form.node,
      Generate.node,
      LayerNodePlatform.httpClient,
      aiHttpClient,
      Plugin.node,
      ProviderRefresh.node,
      Agent.node,
      Artifact.node,
      AISDK.node,
      Automation.node,
      BlobStore.node,
      Provider.node,
      Model.node,
      ModelsDev.node,
      Command.node,
      InstructionDiscovery.node,
      Identity.node,
      Integration.node,
      Job.node,
      KV.node,
      Machines.node,
      Mcp.node,
      SessionInbox.node,
      Session.node,
      SessionRunnerModel.node,
      SharedCache.node,
      InstructionEntry.node,
      PersistentPty.node,
      LocationServiceMap.node,
      Permission.node,
      PluginHooks.node,
      PushList.node,
      PushSender.node,
      Reference.node,
      Rpc.node,
      Skill.node,
      SkillDiscovery.node,
      Tool.node,
      Vcs.node,
      VideoGeneration.node,
      Watcher.node,
      WebSearch.node,
      Worktree.node,
      WorktreeStrategies.node,
    ]),
    [
      Location.node.replace(tempLocationLayer),
      Npm.node.replace(npmLayer),
      Config.node.replace(configLayer),
      Mcp.node.replace(emptyMcpLayer),
      Generate.node.replace(generate),
      Permission.node.replace(permission),
      offlineModels,
      ...replacements,
    ],
  ).pipe(Layer.provideMerge(configLayer))

export const PluginTestLayer = makePluginTestLayer()
