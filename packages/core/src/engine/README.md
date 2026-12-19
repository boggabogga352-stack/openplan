# Engine

The runtime machinery under the agent loop. `autonomy/` decides what the agent
should do next. `engine/` decides how the process behaves while it does it:
what was already computed, which provider answers, how fast one key may call,
what the numbers say, what must never reach a log.

Seven modules are live.

| Module    | Question                                         |
| --------- | ------------------------------------------------ |
| `cache`   | have we already computed this exact thing        |
| `router`  | which model should answer this request           |
| `breaker` | should this provider be called at all right now  |
| `limiter` | how many calls per second may this key make      |
| `retry`   | is this error worth another attempt, and when    |
| `metrics` | what do the numbers look like as Prometheus text |
| `redact`  | where are the secrets in this string             |

## One shape, seven times

Every module is dependency-free TypeScript and does no IO. A factory takes an
options object and returns a readonly handle of plain functions, so a handle can
be copied into a test and compared field by field. Time and randomness arrive as
constructor parameters (`now`, `seed`) because a retry policy you cannot replay
is a retry policy you cannot debug.

Anything that grows takes a `capacity` and a counter for what it dropped. A
cache that quietly becomes a memory leak is worse than one that reports
evictions, and the counter is the only honest answer to "is the cache working".
Expected failures come back as tagged unions. `throw` is left for a caller
mistake, a capacity of zero or a router with no candidates, which no amount of
retrying will fix.

Nothing in this folder imports the UI or the server. The full rules are in
[CONVENTIONS.md](CONVENTIONS.md).

## Using one

```ts
import { createBreaker } from "@openplan/core/engine/breaker/index"

let at = 0
const breaker = createBreaker({ failureThreshold: 3, openMs: 30_000, now: () => at })

breaker.failure("502")
breaker.failure("502")
breaker.failure("502")
breaker.allow() // { ok: false, retryAfterMs: 30000, state: "open" }
```

## The catalogue

`import { capabilities } from "@openplan/core/engine/index"` returns the table
above as data, sorted by name. Import order never changes it, so a health page
or an API description can render it straight from the array.

## Tests

```bash
cd packages/core
bun test test/engine-smoke.test.ts
```

The smoke suite imports every live module, checks that the catalogue matches the
folders on disk, and walks one path through each family: the clock-injected
modules, the router, metrics and redact.

## Still landing

Fifteen more modules sit in the tree and will be published one at a time:
`audit`, `chunker`, `cost`, `evaluate`, `evidence`, `experiment`, `guard`,
`health`, `memory`, `patch`, `queue`, `shellrisk`, `singleflight`, `tokens` and
`workflow`. They are built to the same conventions, and `capabilities` will grow
to match as each one ships.
