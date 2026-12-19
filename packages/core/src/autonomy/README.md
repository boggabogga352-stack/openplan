# Autonomy toolkit

Twenty-two self-contained backend capabilities that make an agent plan better,
delegate more safely, check its own work and recover without a human.

Rules this folder follows:

- **Model-free and deterministic.** No provider calls, no wall-clock reads, no
  randomness without an injected seed. Same input, same output.
- **IO is injected.** Files, clocks, and executors are parameters, so every
  subsystem is testable in isolation.
- **No global state.** Each entry point returns a value or a handle; nothing is
  registered behind your back.
- **No UI imports.** Nothing here reaches into `packages/ui`, `packages/desktop`
  or `services/site`.

Entry point: `@openplan/core/autonomy` re-exports all of them as namespaces.

| Capability | What it answers |
| --- | --- |
| `planner` | what the task graph is, which waves run in parallel, what the critical path is |
| `scheduler` | which job runs next, with priority and ageing so nothing starves |
| `budget` | how much of the parent's tokens/time/calls/currency a child may spend |
| `pool` | which isolated working directory a job may lease, and what happens on crash |
| `contract` | exactly what a subagent must return, and whether it did |
| `consensus` | which of N candidate answers to trust when they disagree |
| `quality` | how good a candidate answer is, criterion by criterion |
| `verify` | whether the claims in a written answer are actually backed by evidence |
| `review` | what is risky in a diff before it is accepted |
| `recovery` | why a step failed and what to do instead of retrying blindly |
| `journal` | the durable event history of long-running multi-agent work |
| `ledger` | whether a side effect already happened, so retries cannot duplicate it |
| `replay` | how to reproduce a run from a recorded tape, with secrets redacted |
| `pager` | what stays hot, what gets summarised, what is dropped, under a byte budget |
| `compress` | how to shrink repeated context without inventing text |
| `prefetch` | which files a task will probably need, so IO starts early |
| `graph` | who imports whom, where a symbol is defined, what a change touches |
| `gaps` | which exported symbols have no test reference |
| `profile` | where the time went, per span and per agent |
| `patchplan` | the smallest safe edit set for an intent |
| `prompts` | which prompt version performs best, and what changed between versions |
| `registry` | what capabilities exist, their versions, dependencies and health |

## Design notes

- Determinism is enforced by sorting: every list returned by these modules is
  ordered by an explicit key (id, path, line, score, then name), never by
  insertion or map iteration order.
- Failures are values. Each subsystem returns a tagged result with a typed
  reason rather than throwing, so an agent can branch on it.
- Bounded memory everywhere: caches, journals, tapes, pager tiers and profiler
  rings all have a capacity and report truncation instead of growing silently.

## Tests

`bun test test/autonomy-*.test.ts` — 22 files, 304 cases.