export * as CodeModeExecution from "./execution.js"

import type { Context as ToolContext } from "@openplan/schema/tool"
import { Context } from "effect"

/** The `execute` call a Code Mode program runs under, so extensions can act for its session like a tool does. */
export class Service extends Context.Service<Service, ToolContext & { signal: AbortSignal; runID?: string }>()(
  "@openplan/CodeModeExecution",
) {}
