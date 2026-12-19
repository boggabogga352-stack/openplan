import { NodeFileSystem } from "@effect/platform-node"
import { compile, emitEffectImported, emitEffectShape, emitPromise, write } from "@openplan/httpapi-codegen"
import {
  ClientApi,
  clientNamespace,
  deprecatedClientPaths,
  effectOmitEndpoints,
  groupNames,
  promiseOmitEndpoints,
} from "@openplan/protocol/client"
import { Agent } from "@openplan/schema/agent"
import { Artifact } from "@openplan/schema/artifact"
import { Automation } from "@openplan/schema/automation"
import { BlobStore } from "@openplan/schema/blob-store"
import { Command } from "@openplan/schema/command"
import { Config } from "@openplan/schema/config"
import { Credential } from "@openplan/schema/credential"
import { EnvSecret } from "@openplan/schema/env-secret"
import { Event } from "@openplan/schema/event"
import { EventLog } from "@openplan/schema/event-log"
import { FileDiff } from "@openplan/schema/file-diff"
import { FileSystem } from "@openplan/schema/filesystem"
import { Form } from "@openplan/schema/form"
import { Generate } from "@openplan/schema/generate"
import { Instruction } from "@openplan/schema/instruction"
import { InstructionEntry } from "@openplan/schema/instruction-entry"
import { Integration } from "@openplan/schema/integration"
import { Job } from "@openplan/schema/job"
import { Location } from "@openplan/schema/location"
import { Mcp } from "@openplan/schema/mcp"
import { Model } from "@openplan/schema/model"
import { Money } from "@openplan/schema/money"
import { Permission } from "@openplan/schema/permission"
import { PermissionSaved } from "@openplan/schema/permission-saved"
import { Plugin } from "@openplan/schema/plugin"
import { Project } from "@openplan/schema/project"
import { Worktree } from "@openplan/schema/worktree"
import { AgentAttachment, FileAttachment, Prompt, PromptMention } from "@openplan/schema/prompt"
import { PromptInput } from "@openplan/schema/prompt-input"
import { Provider } from "@openplan/schema/provider"
import { Pty } from "@openplan/schema/pty"
import { Push } from "@openplan/schema/push"
import { PtyTicket } from "@openplan/schema/pty-ticket"
import { Question } from "@openplan/schema/question"
import { Reference } from "@openplan/schema/reference"
import { AbsolutePath, RelativePath } from "@openplan/schema/schema"
import { Session } from "@openplan/schema/session"
import { SessionAsset } from "@openplan/schema/session-asset"
import { SessionContextUsage } from "@openplan/schema/session-context-usage"
import { SessionMessage } from "@openplan/schema/session-message"
import { SessionInbox } from "@openplan/schema/session-inbox"
import { Shell } from "@openplan/schema/shell"
import { Skill } from "@openplan/schema/skill"
import { Snapshot } from "@openplan/schema/snapshot"
import { UsageLimits } from "@openplan/schema/usage-limits"
import { Vcs } from "@openplan/schema/vcs"
import { WebSearch } from "@openplan/schema/websearch"
import { Workspace } from "@openplan/schema/workspace"
import { Effect, Schema } from "effect"
import { fileURLToPath } from "url"

const promiseContract = compile(ClientApi, {
  groupNames,
  omitEndpoints: promiseOmitEndpoints,
  namespace: clientNamespace,
  aliases: deprecatedClientPaths,
})
const effectContract = compile(ClientApi, {
  groupNames,
  omitEndpoints: effectOmitEndpoints,
  namespace: clientNamespace,
  aliases: deprecatedClientPaths,
})
const effectTypeReferences = [
  ...namespaceTypes("Agent", "@openplan/schema/agent", Agent),
  ...namespaceTypes("Artifact", "@openplan/schema/artifact", Artifact),
  ...namespaceTypes("BlobStore", "@openplan/schema/blob-store", BlobStore),
  ...namespaceTypes("Automation", "@openplan/schema/automation", Automation),
  ...namespaceTypes("Command", "@openplan/schema/command", Command),
  ...namespaceTypes("Config", "@openplan/schema/config", Config),
  ...namespaceTypes("Credential", "@openplan/schema/credential", Credential),
  ...namespaceTypes("EnvSecret", "@openplan/schema/env-secret", EnvSecret),
  ...namespaceTypes("Event", "@openplan/schema/event", Event),
  ...namespaceTypes("EventLog", "@openplan/schema/event-log", EventLog),
  ...namespaceTypes("FileDiff", "@openplan/schema/file-diff", FileDiff),
  ...namespaceTypes("FileSystem", "@openplan/schema/filesystem", FileSystem),
  ...namespaceTypes("Form", "@openplan/schema/form", Form),
  ...namespaceTypes("Generate", "@openplan/schema/generate", Generate),
  ...namespaceTypes("Instruction", "@openplan/schema/instruction", Instruction),
  ...namespaceTypes("InstructionEntry", "@openplan/schema/instruction-entry", InstructionEntry),
  ...namespaceTypes("Integration", "@openplan/schema/integration", Integration),
  ...namespaceTypes("Job", "@openplan/schema/job", Job),
  typeReference("Location.PublicRef", "@openplan/schema/location", Location.PublicRef),
  typeReference("Location.PublicInfo", "@openplan/schema/location", Location.PublicInfo),
  ...namespaceTypes("Mcp", "@openplan/schema/mcp", Mcp),
  ...namespaceTypes("Model", "@openplan/schema/model", Model),
  ...namespaceTypes("Money", "@openplan/schema/money", Money),
  ...namespaceTypes("Permission", "@openplan/schema/permission", Permission),
  ...namespaceTypes("PermissionSaved", "@openplan/schema/permission-saved", PermissionSaved),
  ...namespaceTypes("Plugin", "@openplan/schema/plugin", Plugin),
  ...namespaceTypes("Project", "@openplan/schema/project", Project),
  ...namespaceTypes("Worktree", "@openplan/schema/worktree", Worktree),
  ...namespaceTypes("PromptInput", "@openplan/schema/prompt-input", PromptInput),
  ...namespaceTypes("Provider", "@openplan/schema/provider", Provider),
  ...namespaceTypes("Pty", "@openplan/schema/pty", Pty),
  ...namespaceTypes("Push", "@openplan/schema/push", Push),
  ...namespaceTypes("PtyTicket", "@openplan/schema/pty-ticket", PtyTicket),
  ...namespaceTypes("Question", "@openplan/schema/question", Question),
  ...namespaceTypes("Reference", "@openplan/schema/reference", Reference),
  ...namespaceTypes("Session", "@openplan/schema/session", Session),
  ...namespaceTypes("SessionAsset", "@openplan/schema/session-asset", SessionAsset),
  ...namespaceTypes("SessionContextUsage", "@openplan/schema/session-context-usage", SessionContextUsage),
  ...namespaceTypes("SessionMessage", "@openplan/schema/session-message", SessionMessage),
  ...namespaceTypes("SessionInbox", "@openplan/schema/session-inbox", SessionInbox),
  ...namespaceTypes("Shell", "@openplan/schema/shell", Shell),
  ...namespaceTypes("Skill", "@openplan/schema/skill", Skill),
  ...namespaceTypes("Snapshot", "@openplan/schema/snapshot", Snapshot),
  ...namespaceTypes("UsageLimits", "@openplan/schema/usage-limits", UsageLimits),
  ...namespaceTypes("Vcs", "@openplan/schema/vcs", Vcs),
  ...namespaceTypes("WebSearch", "@openplan/schema/websearch", WebSearch),
  ...namespaceTypes("Workspace", "@openplan/schema/workspace", Workspace),
  typeReference("Prompt", "@openplan/schema/prompt", Prompt),
  typeReference("PromptMention", "@openplan/schema/prompt", PromptMention),
  typeReference("FileAttachment", "@openplan/schema/prompt", FileAttachment),
  typeReference("AgentAttachment", "@openplan/schema/prompt", AgentAttachment),
  typeReference("AbsolutePath", "@openplan/schema/schema", AbsolutePath),
  typeReference("RelativePath", "@openplan/schema/schema", RelativePath),
]

await Effect.runPromise(
  Effect.all(
    [
      write(
        emitPromise(promiseContract, {
          mutableOutputs: true,
        }),
        fileURLToPath(new URL("../src/promise/generated", import.meta.url)),
      ),
      write(
        emitEffectImported(effectContract, {
          module: "../../contract",
          api: "ClientApi",
          shapeModule: "../api/api.js",
        }),
        fileURLToPath(new URL("../src/effect/generated", import.meta.url)),
      ),
      write(
        emitEffectShape(effectContract, {
          typeReferences: effectTypeReferences,
          outputTypes: {
            "event.subscribe": {
              name: "OpenPlanEvent",
              import: 'import type { OpenPlanEvent } from "@openplan/protocol/groups/event"',
            },
          },
        }),
        fileURLToPath(new URL("../src/effect/api", import.meta.url)),
      ),
    ],
    { concurrency: 3, discard: true },
  ).pipe(Effect.provide(NodeFileSystem.layer)),
)

function namespaceTypes(namespace: string, module: string, values: object) {
  return Object.entries(values).flatMap(([name, schema]) =>
    Schema.isSchema(schema) ? [typeReference(`${namespace}.${name}`, module, schema)] : [],
  )
}

function typeReference(name: string, module: string, schema: Schema.Top) {
  return {
    schema,
    name,
    import: `import type { ${name.split(".")[0]} } from ${JSON.stringify(module)}`,
  }
}
