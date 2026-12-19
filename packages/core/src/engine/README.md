# Engine

Runtime machinery for the agent loop. `autonomy/` answers what the agent should
do next; `engine/` answers how the process behaves while it does it.

| Module    | The question it answers                                |
| --------- | ------------------------------------------------------ |
| `cache`   | have we already computed this exact thing              |
| `router`  | which model should answer this request                 |
| `breaker` | should this provider be called at all right now        |
| `limiter` | how many calls per second may this key make            |
| `retry`   | is this error worth another attempt, and when          |
| `metrics` | what do the numbers look like as Prometheus text       |
| `redact`  | where are the secrets in this string                   |

## Rules these follow

Every module is dependency-free (TypeScript and nothing else), deterministic
(time and randomness are constructor parameters), bounded (anything that grows
takes a capacity and reports what it dropped), and free of IO. Failures are
returned as tagged unions, not thrown. Nothing here imports the UI or the
server.

The full rules are in [CONVENTIONS.md](CONVENTIONS.md). They exist because it is
much easier to trust a retry policy you can replay than one that reads the clock
behind your back.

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
above as data, sorted by name, for a health page or an API description.

## Tests

```bash
cd packages/core
bun test test/engine-smoke.test.ts
```

The smoke suite imports every module, checks the catalogue matches the folders,
and exercises one path through each family: the clock-injected modules (cache,
breaker, limiter, retry), model routing, and the observability pair (metrics,
redaction).
