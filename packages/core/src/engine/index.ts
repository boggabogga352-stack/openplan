/**
 * Engine toolkit: the runtime machinery underneath the agent loop.
 *
 * `autonomy` decides what the agent should do next. `engine` decides how the
 * process survives doing it: what is cached, which model answers, how fast a
 * provider may be called, what is measured, what is redacted.
 *
 * Every module here is dependency-free, deterministic and bounded: time and
 * randomness are injected, results are sorted, and anything that accumulates
 * has a ceiling it reports against. Nothing imports the UI or the server, so a
 * module can be used from a test with one import.
 *
 *   cache     bounded TTL + LRU cache, and memoization on top
 *   router    model selection from quality, cost, latency and reliability
 *   breaker   circuit breaker over provider failures
 *   limiter   token-bucket rate limits, per key when needed
 *   retry     backoff, jitter and error classification
 *   metrics   counters, gauges, histograms and Prometheus text
 *   redact    secret detection and redaction for logs and tool output
 */
export * as breaker from "./breaker/index.js"
export * as cache from "./cache/index.js"
export * as limiter from "./limiter/index.js"
export * as metrics from "./metrics/index.js"
export * as redact from "./redact/index.js"
export * as retry from "./retry/index.js"
export * as router from "./router/index.js"

/** What each module answers, for a capability listing or a health page. */
export interface Capability {
  readonly name: string
  readonly question: string
}

/**
 * The catalogue of what this folder provides. Sorted by name and static, so a
 * listing or an OpenAPI description never depends on import order.
 */
export const capabilities: readonly Capability[] = [
  { name: "breaker", question: "should this provider be called at all right now" },
  { name: "cache", question: "have we already computed this exact thing" },
  { name: "limiter", question: "how many calls per second may this key make" },
  { name: "metrics", question: "what do the numbers look like as Prometheus text" },
  { name: "redact", question: "where are the secrets in this string" },
  { name: "retry", question: "is this error worth another attempt, and when" },
  { name: "router", question: "which model should answer this request" },
]
