# Engine conventions

`packages/core/src/engine` is a second layer of backend capabilities next to
`packages/core/src/autonomy`. Autonomy answers "how should the agent plan and
delegate"; the engine answers "how should the process itself behave" — caching,
routing, limits and observability.

Every module here follows the same rules.

## Hard rules

1. **No dependencies.** Only TypeScript. No `effect`, no `zod`, no workspace
   imports, no imports from other engine modules. A module must be usable from a
   test file with a single import.
2. **No ambient state.** No `Date.now()`, no `Math.random()`, no `process.env`,
   no module-level mutable state. Time and randomness are constructor
   parameters (`now: () => number`, `seed: number`).
3. **Determinism.** Same inputs produce the same outputs, including iteration
   order. Every list a module returns is sorted by an explicit key. Maps are
   converted to sorted arrays before they leave the module.
4. **Bounded memory.** Anything that accumulates takes a `capacity` and reports
   what it dropped (`dropped`, `evicted`, `truncated` counters). Nothing grows
   without a ceiling.
5. **Failures are values.** Expected failures are returned as discriminated
   unions, not thrown. `throw` is reserved for programmer error (bad capacity,
   capacity <= 0).
6. **No IO.** No file system, no network, no subprocess. Where a module needs
   side effects it takes a function.

## File layout

```
packages/core/src/engine/<name>/index.ts     public surface: types + factory
packages/core/src/engine/<name>/*.ts         helper modules (optional)
packages/core/test/engine-<name>.test.ts     tests
```

`index.ts` starts with a block comment that explains what the module answers,
the invariant it keeps, and one usage sketch. Follow the tone of
`packages/core/src/engine/breaker/index.ts`.

## API shape

- One factory per module: `create<Thing>(options): <Thing>`.
- Options are a readonly interface with explicit defaults documented in the
  comment; every numeric option has a sane default so `create<Thing>()` works.
- The returned handle is readonly. No class instances escaping: plain objects
  with function properties, so they can be structurally cloned in a test.
- Types are exported. Use `interface` for shapes and `type` for unions.
- Errors are `class XError extends Error` with a stable `code: string`, or a
  `RangeError`/`TypeError` for programmer error.

## Style

- Prettier: 2 spaces, no semicolons, 120 columns, double quotes.
- `const` over `let`; no `any`; exhaustive `switch` with a `never` check.
- Named exports only; no default exports.
- Comments explain *why*, never restate the code. Keep them sparse and factual.
- JSDoc on the factory and on every exported function a caller is expected to
  use; skip it on type members whose name is self-explanatory.

## Tests

`bun:test`, imported through the workspace alias:

```ts
import { createBreaker } from "@openplan/core/engine/breaker/index"
```

Cover, at minimum:

- the happy path,
- each documented edge case (empty input, at capacity, expired, negative),
- determinism: the same inputs twice produce deep-equal output,
- bounded memory: capacity is never exceeded and the drop counter matches,
- the failure union members that the API documents.

Tests must not use real time: pass a fake `now` that the test advances. No
`setTimeout`, no `sleep`, no network, no temp files.
