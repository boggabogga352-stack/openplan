/**
 * Autonomy toolkit: the backend capabilities that let an agent plan, delegate,
 * self-check and recover without a human in the loop.
 *
 * Every subsystem here is self-contained, model-free and deterministic: it is
 * pure logic plus injected IO, so it can be tested without a provider and
 * reasoned about without a transcript. Nothing in this folder imports the UI.
 *
 * Layout (one folder per capability):
 *   planner     task DAG, waves, critical path
 *   scheduler   priority + ageing fairness for parallel jobs
 *   budget      hierarchical token/time/cost budget with rollup
 *   pool        lease pool for isolated working directories
 *   contract    typed delegation contracts for subagents
 *   consensus   picking among N candidate answers
 *   quality     rubric scoring of a candidate answer
 *   verify      checking that claims in prose are actually backed by evidence
 *   review      risk review of a unified diff before finishing
 *   recovery    failure taxonomy and recovery playbooks
 *   journal     append-only event log for long-running work
 *   ledger      idempotency ledger so retries cannot duplicate side effects
 *   replay      record/replay tapes for deterministic tests
 *   pager       hot/warm/cold context memory under a byte budget
 *   compress    model-free context compression
 *   prefetch    predicting which files a task will need
 *   graph       repo symbol/dependency graph
 *   gaps        untested exported symbols
 *   profile     span aggregation and percentile reporting
 *   patchplan   minimal-edit planning
 *   prompts     versioned prompt templates with scoring
 *   registry    self-describing capability catalogue with health
 */
export * as budget from "./budget/index.js"
export * as compress from "./compress/index.js"
export * as consensus from "./consensus/index.js"
export * as contract from "./contract/index.js"
export * as gaps from "./gaps/index.js"
export * as graph from "./graph/index.js"
export * as journal from "./journal/index.js"
export * as ledger from "./ledger/index.js"
export * as pager from "./pager/index.js"
export * as patchplan from "./patchplan/index.js"
export * as planner from "./planner/index.js"
export * as pool from "./pool/index.js"
export * as prefetch from "./prefetch/index.js"
export * as profile from "./profile/index.js"
export * as prompts from "./prompts/index.js"
export * as quality from "./quality/index.js"
export * as recovery from "./recovery/index.js"
export * as registry from "./registry/index.js"
export * as replay from "./replay/index.js"
export * as review from "./review/index.js"
export * as scheduler from "./scheduler/index.js"
export * as verify from "./verify/index.js"