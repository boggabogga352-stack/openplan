# Nexus

Backend orchestration layer for multi-agent work. Nexus holds the scheduling,
budgeting, conflict, handoff, review and telemetry logic that the model-facing
tool plugins call. It is not a service or a daemon: it is a set of pure engines
plus one KV-backed state module, composed by `tool/plugin/swarm.ts`.

## Architecture

```
 model
   │  tool calls
   ▼
┌──────────────────────────────────────────────────────────────┐
│ tool/plugin/{plan,memory,insight,repo-map,swarm,verify,      │
│              impact}.ts                                      │
│ Effect handlers · Permission · Session/Agent/Config services │
└───────────────────────────┬──────────────────────────────────┘
                            │  plain data in, plain data out
┌───────────────────────────▼──────────────────────────────────┐
│ nexus/*.ts  (pure, synchronous engines)                      │
│ graph · conflict · scheduler · handoff · budget · capability  │
│ context · retry · vote · metrics · diagnostics · memory      │
│ impact · repomap · text                                       │
└──────────┬───────────────────────────────┬───────────────────┘
           │                               │
┌──────────▼───────────┐        ┌──────────▼──────────────────┐
│ nexus/state.ts        │        │ nexus/telemetry.ts          │
│ plan · budget ·       │        │ counters · histograms ·     │
│ memory records        │        │ percentiles                 │
└──────────┬───────────┘        └──────────┬──────────────────┘
           └───────────────┬───────────────┘
                    ┌──────▼──────┐
                    │  KV store   │  Location-scoped, JSON rows
                    └─────────────┘
```

## Modules

| Module | Exported API | Purpose |
| --- | --- | --- |
| `text.ts` | `estimateTokens`, `tokenize`, `jaccard`, `relevance`, `identifiers`, `oneLine`, `truncate`, `clipMiddle`, `hash`, `unique`, `bullets`, `bar` | Deterministic string and token helpers every engine shares. |
| `state.ts` | `NexusState`: `loadPlan`/`savePlan`/`updatePlan`, `loadBudget`/`saveBudget`, `loadMemory`/`saveMemory`/`removeMemory`, `renderPlan`, `PlanSchema`, `BudgetSchema`, `MemoryRecord`, key builders | Durable plan, budget and memory rows in KV; survives restarts. |
| `telemetry.ts` | `NexusTelemetry`: `observe`, `increment`, `snapshot`, `summarize`, `render`, `now`, `CAPACITY` | Durable counters and latency rows, bounded per series. |
| `budget.ts` | `Budget` (`reserve`, `settle`, `release`, `spend`, `remaining`, `spent`, `reserved`, `ratio`, `status`, `affordable`, `project`, `byRole`, `snapshot`, `reset`), `Amount`, `BudgetPolicy`, `Reservation`, `BudgetStatus` | Token/cost ceilings with reservations for in-flight tasks. |
| `graph.ts` | `WorkGraph` (`add`, `get`, `nodes`, `ready`, `start`, `complete`, `fail`, `retry`, `propagateBlocked`, `waves`, `criticalPath`, `depth`, `stats`, `render`, `toJSON`), `fromJSON`, `GraphNode`, `NodeInput`, `NodeState` | Dependency graph and the scheduling substrate. |
| `conflict.ts` | `detectConflicts`, `planWaves`, `claimsFromPatch`, `normalizePath`, `Claim`, `Conflict`, `ConflictPlan` | Turns file claims into a conflict report and serialized waves. |
| `scheduler.ts` | `AdaptiveConcurrency`, `TokenBucket`, `RateLimiter`, `jitter`, `SchedulerOptions`, `BucketOptions` | AIMD concurrency window and per-key token buckets; clock injected. |
| `handoff.ts` | `buildBrief`, `summarizeReport`, `extractFindings`, `mergeReports`, `Handoff`, `BriefOptions` | Budgeted per-task brief and report reduction. |
| `metrics.ts` | `Metrics` (`increment`, `gauge`, `observe`, `snapshot`, `prometheus`, `merge`, `reset`), `percentile`, `mergeSnapshots`, `Snapshot` | In-process counters/gauges with ring-buffer histograms. |
| `retry.ts` | `backoff`, `retryDelays`, `isRetryableStatus`, `isRetryableError`, `CircuitBreaker`, `attempt`, `AttemptOutcome` | Full-jitter backoff, error classification, circuit breaker. |
| `vote.ts` | `tally`, `aggregateFindings`, `consensus`, `Opinion`, `Tally`, `Finding` | Weighted verdict tallying and near-duplicate finding clustering. |
| `context.ts` | `packContext`, `compressSection`, `plan`, `Section`, `PackedContext` | Packs sections into a token budget with per-kind caps. |
| `capability.ts` | `classify`, `rankAgents`, `chooseTeam`, `explain`, `TaskProfile`, `AgentProfile`, `AgentScore` | Classifies a task and routes it to agents/roles. |
| `diagnostics.ts` | `parseDiagnostics`, `summarize`, `groupByFile`, `toFixPrompt`, `Diagnostic` | Parses tsc/eslint/cargo/pytest/go output into diagnostics. |
| `memory.ts` | `scoreEntry`, `rank`, `merge`, `dedupe`, `prune`, `render`, `MemoryEntry`, `MemoryQuery` | Ranks, dedupes and trims project memory. |
| `impact.ts` | `impact`, `affectedBy`, `buildReverseGraph`, `isTestPath`, `ImpactReport`, `FileFacts` | Reverse import graph to affected files, tests and risk. |
| `repomap.ts` | `buildRepoMap`, `extractSymbols`, `parseImports`, `RepoMap`, `RepoMapFile`, `RepoMapOptions` | Ranks files by import centrality, symbols and focus. |

## Tools

Registered in `packages/core/src/plugin/internal.ts:298-304`.

| Tool | Actions | Use when |
| --- | --- | --- |
| `plan` | `create`, `add`, `next`, `start`, `complete`, `fail`, `retry`, `note`, `status` | Multi-step work that splits across agents or files; dependencies decide what is runnable. |
| `memory` | `remember`, `recall`, `forget`, `list`, `stats` | A fact, decision or constraint would take real work to rediscover. |
| `insight` | `overview`, `metrics`, `budget` | Before expensive fan-out, or to decide whether to keep iterating. |
| `repo_map` | single call: `focus`, `changed`, `limit` | Landing in an unfamiliar repository, before reading files one by one. |
| `swarm` | `start`, `run`, `review`, `message`, `status` | More than two independent parts, or edits from separate agents could collide. |
| `verify` | single call: `checks`, `files`, `timeoutMs` | After a change and before reporting success, or when a subagent claims it is done. |
| `impact` | single call: `changed`, `limit` | Before running tests, to pick the smallest sufficient set. |

## Swarm run

1. `start` builds a `WorkGraph` from the task list (dependencies validated), a
   `Budget` from the optional ceilings, and an `AdaptiveConcurrency` window with
   `initial = min(2, maxConcurrency)`. The swarm is stored per session id.
2. `run` takes the swarm lock, calls `propagateBlocked`, then `ready()` for
   candidates. Declared `files` become write claims; `planWaves(claims).waves[0]`
   picks the first conflict-free set. Tasks with no files always join, because a
   conflict only constrains a wave, never the run. `start` marks each runnable node.
3. Concurrency is `min(controller.limit(), runnable.length, maxConcurrency)`.
4. Per task, the budget must still afford the 8000-token estimate; a slot is
   taken with `controller.onStart()`, and `buildBrief` renders the handoff: goal,
   role, constraints, acceptance, blackboard findings and completed results.
5. `spawn` routes the task with `classify` + `rankAgents` when no agent is named,
   creates the child session, prompts, waits, and reads the last assistant reply.
   Actual tokens and cost are charged with `budget.spend`, the slot is released
   with `onSettle`, and latency feeds `onSuccess` or the failure/timeout paths.
6. Telemetry records `swarm.starts`, `swarm.task.duration_ms`,
   `swarm.tasks.completed` and `swarm.tasks.failed`. A failed attempt is retried
   once with the error as feedback unless the budget is exhausted.
7. Under the lock the results are applied: `complete`/`fail` per node, then
   `propagateBlocked` so dependents of a failure cannot start, then the board renders.
8. `review` merges completed results with `mergeReports`, spawns an independent
   reviewer, clusters its findings with `aggregateFindings` and posts them to the
   shared board, capped at 40. Findings then appear in the next task briefs and in
   `consensus` output.

## Design constraints

- Engines are pure and synchronous: no `fs`, no network, no Effect services, no
  wall-clock reads. Time, randomness and IO are parameters; `Date.now()` appears
  only as a default argument. Same input, same output.
- Durable state goes through KV only. Plans live at `nexus/plan/<session>`,
  budgets at `nexus/budget/<session>`, memories at `nexus/memory/<id>` and
  telemetry at `nexus/metric/<hash>`. Rows are JSON, so no schema migration.
- Telemetry retains at most `CAPACITY` (256) observations per series, so a long
  session cannot grow without bound.
- No UI changes: nothing here imports `packages/ui`, `packages/desktop` or the
  site. Tools are the only model-facing surface.
- Swarm state is session-scoped and process-lifetime (`Map<SessionSchema.ID,
  Swarm>`), like `team`. The board is intentionally not persisted; plan, budget
  and memory are.
- Tokens are estimated at four characters per token throughout; every list is
  sorted by an explicit key rather than map or insertion order.

## Extending

1. **Engine.** Add one file under `nexus/`, export named functions or a class,
   and keep it free of Effect, KV, IO and ambient time. Take data in, return data.
2. **Tool.** Add one file under `tool/plugin/`, exporting `name`, `Input`,
   `Output` and `Plugin`. The plugin must `yield* ctx.tool.transform(...)` with
   `editor.add({ name, options: { codemode }, description, input, output, execute })`,
   assert `Permission` before doing work, and map unknown errors to `ToolFailure`.
3. **Registration.** Import the namespace beside the other Nexus tools in
   `packages/core/src/plugin/internal.ts:123-129`, then append `YourTool.Plugin`
   to the `pre` array after `ImpactTool.Plugin` (`internal.ts:298-304`).
4. **State.** Reuse `NexusState` and `NexusTelemetry`; add a key builder there
   rather than opening a new store.
