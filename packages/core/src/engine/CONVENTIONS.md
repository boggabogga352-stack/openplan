# Engine conventions

`packages/core/src/engine` is a second layer of backend capability beside
`packages/core/src/autonomy`. Autonomy decides how the agent plans and
delegates. The engine decides how the process behaves while that plan runs:
caching, routing, limits, observability, redaction.

Seven modules follow these rules today, and the rest of the toolkit is being
built to the same contract.

## Hard rules

1. **No dependencies.** Only TypeScript, plus `node:crypto` where a module truly
   needs a hash. No `effect`, no `zod`, no workspace imports, no imports from a
   sibling engine module. The payoff is that any module can be pulled into a
   test file with one import and no setup.
2. **No ambient state.** No `Date.now()`, no `Math.random()`, no `process.env`,
   no mutable module-level variables. Time and randomness are constructor
   parameters (`now: () => number`, `seed: number`). A module that reads the
   clock cannot be replayed, and one you cannot replay is one you cannot debug
   from a bug report.
3. **Determinism.** Same inputs, same outputs, iteration order included. Every
   list leaving a module is sorted by an explicit key, and maps are flattened to
   sorted arrays first, so two runs diff cleanly.
4. **Bounded memory.** Anything that accumulates takes a `capacity` and reports
   what it dropped (`dropped`, `evicted`, `truncated`). No ceiling means a slow
   leak that only shows up in a long run, which is the hardest kind to find.
5. **Failures are values.** Expected failures return as discriminated unions.
   `throw` is reserved for programmer error, such as `capacity <= 0` or a router
   configured with no candidates. `RouterError` is the only error class in the
   folder, and it exists so a bad configuration fails at construction rather
   than half way through a request.
6. **No IO.** No file system, no network, no subprocess. Where a module needs a
   side effect it takes a function instead.

## File layout

```text
packages/core/src/engine/<name>/index.ts     public surface: types and factory
packages/core/src/engine/<name>/*.ts         helpers (optional)
packages/core/test/engine-<name>.test.ts     tests
```

`index.ts` opens with a block comment that states what the module answers, the
invariant it keeps, and one usage sketch.
`packages/core/src/autonomy/prompts/index.ts` is the reference for tone.

## API shape

- One factory per module: `create<Thing>(options): <Thing>`.
- Options are a readonly interface. Numeric options carry a default. Where the
  module cannot work without a choice, a router with no candidates or a limiter
  with no rate, options are required and the signature says so.
- The handle is readonly: plain objects with function properties, no class
  instances, so it can be structurally cloned or compared in a test.
- Exported types matter as much as functions. `interface` for shapes, `type`
  for unions.
- A failure the caller must handle is a union member with a stable `kind` or
  `ok` field, not an exception.

## Style

Prettier: 2 spaces, no semicolons, 120 columns, double quotes. `const` over
`let`, no `any`, exhaustive `switch` with a `never` check, named exports only.

Comments explain why a line exists; a comment that only restates the code
should be deleted. JSDoc belongs on the factory and on every exported function
meant for a caller, and can be skipped on type members whose name already says
it.

## Tests

`bun:test`, in `packages/core/test/engine-<name>.test.ts`, imported through the
workspace alias:

```ts
import { createThing } from "@openplan/core/engine/<name>/index"
```

Cover these:

- the happy path,
- documented edge cases: empty input, at capacity, expired, negative,
- determinism, meaning the same inputs twice produce deep-equal output,
- the drop counter matching the capacity that was exceeded,
- every failure union member the API documents.

No real time in a test. Advance a fake `now` instead. No `setTimeout`, no
`sleep`, no network, no temp files.
