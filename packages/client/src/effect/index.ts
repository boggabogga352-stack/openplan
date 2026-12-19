// TODO: Keep additional network capabilities inside Schema and Protocol as the client grows; /effect must never import
// Core or Server. Preserve these datatype exports so internal model reorganizations do not require caller migrations.
import type { Effect } from "effect"
import type { OpenPlan } from "./client.js"

export * from "./generated/index"
export { OpenPlan } from "./client.js"
export type {
  AgentApi,
  AppApi,
  CommandApi,
  ConfigApi,
  EventApi,
  IntegrationApi,
  ModelApi,
  PluginApi,
  ProviderApi,
  ReferenceApi,
  RpcApi,
  RpcClient,
  WebSearchApi,
  SessionApi,
  SkillApi,
} from "./api.js"
export { Agent } from "@openplan/schema/agent"
export { Command } from "@openplan/schema/command"
export { Config } from "@openplan/schema/config"
export { Credential } from "@openplan/schema/credential"
export { Event } from "@openplan/schema/event"
export { EventLog } from "@openplan/schema/event-log"
export { FileSystem } from "@openplan/schema/filesystem"
export { Form } from "@openplan/schema/form"
export { Integration } from "@openplan/schema/integration"
export { Location } from "@openplan/schema/location"
export { Model } from "@openplan/schema/model"
export { Permission } from "@openplan/schema/permission"
export { PermissionSaved } from "@openplan/schema/permission-saved"
export { Project } from "@openplan/schema/project"
export { Worktree } from "@openplan/schema/worktree"
export { Vcs } from "@openplan/schema/vcs"
export { Provider } from "@openplan/schema/provider"
export { Pty } from "@openplan/schema/pty"
export { Question } from "@openplan/schema/question"
export { Reference } from "@openplan/schema/reference"
export { WebSearch } from "@openplan/schema/websearch"
export { AbsolutePath, RelativePath } from "@openplan/schema/schema"
export { Session } from "@openplan/schema/session"
export { SessionInbox } from "@openplan/schema/session-inbox"
export { SessionMessage } from "@openplan/schema/session-message"
export { Skill } from "@openplan/schema/skill"
export { Prompt } from "@openplan/schema/prompt"
export { PromptInput } from "@openplan/schema/prompt-input"
export type { OpenPlanEvent } from "@openplan/protocol/groups/event"
export type OpenPlanClient = Effect.Success<ReturnType<typeof OpenPlan.make>>
