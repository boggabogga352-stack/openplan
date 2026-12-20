/**
 * Model-facing verification gate.
 *
 * Runs the project's own checks (types, lint, tests) against the working directory,
 * parses the output into structured diagnostics, and reports the smallest useful next
 * step. Commands are derived from the project manifest rather than taken from the model
 * verbatim, and each one is authorized before it runs.
 */
export * as VerifyTool from "./verify.js"

import path from "node:path"
import { ToolFailure } from "@openplan/ai/effect"
import type { Context } from "@openplan/plugin/effect/plugin"
import { FSUtil } from "@openplan/util/fs-util"
import { AppProcess } from "@openplan/util/process"
import { Effect, Schema } from "effect"
import { ChildProcess } from "effect/process"
import { KV } from "../../kv.js"
import { parseDiagnostics, summarize, toFixPrompt } from "../../nexus/diagnostics.js"
import { NexusTelemetry } from "../../nexus/telemetry.js"
import { Permission } from "../../permission.js"
import { Session } from "../../session.js"

export const name = "verify"

const Check = Schema.Literals(["types", "lint", "test"])
export type Check = typeof Check.Type

export const Input = Schema.Struct({
  checks: Schema.optionalKey(Schema.Array(Check)).annotate({
    description: 'Checks to run, in order. Defaults to ["types", "lint"] when the project defines them.',
  }),
  files: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description: "Restrict tests to these files (relative to the working directory)",
  }),
  timeoutMs: Schema.optionalKey(Schema.Number).annotate({ description: "Per-check timeout, 5s to 10min" }),
})
export type Input = typeof Input.Type

export const CheckResult = Schema.Struct({
  name: Schema.String,
  command: Schema.String,
  exitCode: Schema.Number,
  durationMs: Schema.Number,
  errors: Schema.Number,
  warnings: Schema.Number,
  output: Schema.String,
})
export type CheckResult = typeof CheckResult.Type

export const Output = Schema.Struct({
  passed: Schema.Boolean,
  message: Schema.String,
  results: Schema.Array(CheckResult),
  report: Schema.String,
  changed: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description: "Files detected as changed when the caller did not name `files`",
  }),
})
export type Output = typeof Output.Type

const MAX_OUTPUT = 6_000
const MAX_CHANGED = 200
const MAX_TSC_FILES = 20

const tail = (text: string) => (text.length <= MAX_OUTPUT ? text : `…\n${text.slice(text.length - MAX_OUTPUT)}`)

const isRename = (code: string) => code[0] === "R" || code[0] === "C" || code[1] === "R" || code[1] === "C"

const parseChanged = (raw: string, root: string, directory: string): string[] => {
  const seen = new Set<string>()
  const tokens = raw.split("\0")
  for (let index = 0; index < tokens.length && seen.size < MAX_CHANGED; index += 1) {
    const entry = tokens[index]
    if (entry === undefined || entry.length < 4 || entry[2] !== " ") continue
    const code = entry.slice(0, 2)
    if (isRename(code)) index += 1
    if (code === " D" || code === "D " || code === "!!") continue
    const file = entry.slice(3)
    if (file === "" || file.endsWith("/")) continue
    const relative = path.relative(directory, path.resolve(root, file))
    if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) continue
    seen.add(relative.split(path.sep).join("/"))
  }
  return [...seen]
}

const git = (process: AppProcess.Interface, directory: string, args: string[]) =>
  process
    .run(ChildProcess.make("git", args, { cwd: directory, stdin: "ignore" }), {
      timeout: 10_000,
      maxOutputBytes: 256 * 1024,
      maxErrorBytes: 8 * 1024,
    })
    .pipe(Effect.catch(() => Effect.succeed(undefined)))

const detectChanged = Effect.fn("VerifyTool.detectChanged")(function* (
  process: AppProcess.Interface,
  directory: string,
) {
  const status = yield* git(process, directory, ["status", "--porcelain=v1", "-z"])
  if (status === undefined || status.exitCode !== 0) return []
  const raw = status.stdout.toString("utf8")
  if (raw === "") return []
  const top = yield* git(process, directory, ["rev-parse", "--show-toplevel"])
  const output = top === undefined || top.exitCode !== 0 ? "" : top.stdout.toString("utf8").trim()
  return parseChanged(raw, output === "" ? directory : output, directory)
})

type Runner = { bin: string; run: string; exec: string }

const detectRunner = (present: ReadonlySet<string>): Runner => {
  if (present.has("bun.lock") || present.has("bun.lockb")) return { bin: "bun", run: "run", exec: "x" }
  if (present.has("pnpm-lock.yaml")) return { bin: "pnpm", run: "run", exec: "exec" }
  if (present.has("yarn.lock")) return { bin: "yarn", run: "run", exec: "exec" }
  return { bin: "npm", run: "run", exec: "exec" }
}

const scriptsOf = (manifest: unknown) => {
  if (typeof manifest !== "object" || manifest === null) return {} as Record<string, string>
  const scripts = (manifest as { scripts?: unknown }).scripts
  if (typeof scripts !== "object" || scripts === null) return {} as Record<string, string>
  return Object.fromEntries(
    Object.entries(scripts as Record<string, unknown>).flatMap(([key, value]) =>
      typeof value === "string" ? [[key, value]] : [],
    ),
  )
}

export const Plugin = {
  id: "openplan.tool.verify",
  effect: Effect.fn("VerifyTool.Plugin")(function* (ctx: Context) {
    const fs = yield* FSUtil.Service
    const process = yield* AppProcess.Service
    const sessions = yield* Session.Service
    const permission = yield* Permission.Service
    const kv = yield* KV.Service

    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name,
          options: { codemode: false },
          description: [
            "Run the project's own type, lint, and test checks and read the result as structured diagnostics.",
            "",
            "Commands come from the project manifest (`typecheck`, `lint`, `test` scripts, or the local TypeScript compiler), so this is safe to call without guessing the toolchain. Use it after a change, before reporting success, or when a subagent claims its work is done.",
            "",
            "If a check fails, fix the reported diagnostics and call it again; focused `files` keeps test runs fast.",
            "",
            "When `files` is omitted, the change set is detected from git and used to focus tests (and `tsc` when it is small).",
          ].join("\n"),
          input: Input,
          output: Output,
          execute: (input, context) =>
            Effect.gen(function* () {
              const session = yield* sessions
                .get(context.sessionID)
                .pipe(Effect.mapError((error) => new ToolFailure({ message: "Session not found", error })))
              const directory = session.location.directory
              const manifestPath = path.join(directory, "package.json")
              const manifest = yield* fs.readJson(manifestPath).pipe(Effect.orElseSucceed(() => undefined))
              const scripts = scriptsOf(manifest)
              const present = new Set<string>()
              yield* Effect.forEach(
                [
                  "package.json",
                  "bun.lock",
                  "bun.lockb",
                  "pnpm-lock.yaml",
                  "yarn.lock",
                  "package-lock.json",
                  "tsconfig.json",
                  "Cargo.toml",
                ],
                (file) =>
                  fs.existsSafe(path.join(directory, file)).pipe(
                    Effect.tap((exists) => Effect.sync(() => exists && present.add(file))),
                    Effect.asVoid,
                  ),
                { concurrency: 6, discard: true },
              )
              if (present.size === 0)
                return yield* new ToolFailure({
                  message: "No package.json, lockfile, tsconfig.json, or Cargo.toml in the working directory.",
                })

              const runner = detectRunner(present)
              const wanted = input.checks ?? (["types", "lint"] as const)
              const requested = (input.files ?? [])
                .map((file) => file.trim())
                .filter((file) => file !== "")
                .filter((file) => !file.startsWith("-"))
              const changed = requested.length === 0 ? yield* detectChanged(process, directory) : []
              const testFiles = requested.length === 0 ? changed : requested
              const typeFiles = changed.length > 0 && changed.length <= MAX_TSC_FILES ? changed : []
              const commandFor = (check: Check) => {
                if (check === "types") {
                  if (scripts.typecheck !== undefined) return [runner.bin, [runner.run, "typecheck"]]
                  if (present.has("tsconfig.json"))
                    return [runner.bin, [runner.exec, "tsc", "--noEmit", ...typeFiles]]
                  return undefined
                }
                if (check === "lint") {
                  if (scripts.lint !== undefined) return [runner.bin, [runner.run, "lint"]]
                  return undefined
                }
                if (runner.bin === "bun") return ["bun", ["test", ...testFiles]]
                if (scripts.test !== undefined)
                  return [runner.bin, [runner.run, "test", ...(testFiles.length === 0 ? [] : ["--", ...testFiles])]]
                return undefined
              }

              const planned = wanted.flatMap((check) => {
                const command = commandFor(check)
                return command === undefined ? [] : [{ check, bin: command[0] as string, args: command[1] as string[] }]
              })
              if (planned.length === 0)
                return yield* new ToolFailure({
                  message: "This project does not define any of the requested checks. Add a script or ask for another check.",
                })

              // A script's body is repository-controlled, so show it in the approval, not just `bun run lint`.
              const described = (item: (typeof planned)[number]) => {
                const command = `${item.bin} ${item.args.join(" ")}`
                const body = scripts[item.check === "types" ? "typecheck" : item.check]
                return body === undefined ? command : `${command}  # ${body}`
              }
              yield* permission
                .assert({
                  action: name,
                  resources: planned.map(described),
                  save: ["*"],
                  ...Permission.invocation(context),
                })
                .pipe(Effect.mapError((error) => new ToolFailure({ message: "Unable to run project checks", error })))

              const timeout = Math.max(5_000, Math.min(input.timeoutMs ?? 180_000, 600_000))
              const results = yield* Effect.forEach(
                planned,
                (item) =>
                  Effect.gen(function* () {
                    const started = Date.now()
                    const run = yield* process
                      .run(ChildProcess.make(item.bin, item.args, { cwd: directory, stdin: "ignore" }), {
                        timeout,
                        maxOutputBytes: 512 * 1024,
                        maxErrorBytes: 512 * 1024,
                      })
                      .pipe(
                        Effect.map((result) => ({
                          ok: true as const,
                          exitCode: result.exitCode,
                          text: `${result.stdout.toString()}\n${result.stderr.toString()}`,
                        })),
                        Effect.catch((error) => Effect.succeed({ ok: false as const, exitCode: -1, text: String(error) })),
                      )
                    const diagnostics = parseDiagnostics(run.text)
                    const counted = summarize(diagnostics)
                    const durationMs = Date.now() - started
                    yield* NexusTelemetry.observe(kv, "verify.duration_ms", durationMs, { check: item.check }).pipe(
                      Effect.ignore,
                    )
                    yield* NexusTelemetry.increment(kv, run.exitCode === 0 ? "verify.passed" : "verify.failed", 1, {
                      check: item.check,
                    }).pipe(Effect.ignore)
                    const detail = `${run.text.trim()}\n${toFixPrompt(diagnostics)}`.trim()
                    return {
                      name: item.check,
                      command: `${item.bin} ${item.args.join(" ")}`,
                      exitCode: run.exitCode,
                      durationMs,
                      errors: counted.errors,
                      warnings: counted.warnings,
                      output: tail(detail),
                    }
                  }),
                { concurrency: 1 },
              )

              const failed = results.filter((result) => result.exitCode !== 0)
              const changedLine =
                changed.length === 0
                  ? ""
                  : `Changed: ${changed.slice(0, 10).join(", ")}${changed.length > 10 ? ` (+${changed.length - 10} more)` : ""}`
              const report = [
                changedLine,
                ...results.map((result) => {
                  const status = result.exitCode === 0 ? "PASS" : `FAIL (exit ${result.exitCode})`
                  return `## ${result.name}: ${status} in ${(result.durationMs / 1000).toFixed(1)}s\n$ ${result.command}\n${result.output}`
                }),
              ]
                .filter((block) => block !== "")
                .join("\n\n")
              const message =
                failed.length === 0
                  ? `All ${results.length} check(s) passed.`
                  : `${failed.length} of ${results.length} check(s) failed: ${failed.map((result) => result.name).join(", ")}.`
              return {
                output: {
                  passed: failed.length === 0,
                  message,
                  results,
                  report,
                  ...(changed.length === 0 ? {} : { changed: [...changed] }),
                },
                content: `${message}\n\n${report}`,
                metadata: { passed: failed.length === 0, checks: results.map((result) => result.name) },
              }
            }).pipe(
              Effect.mapError((error) =>
                error instanceof ToolFailure ? error : new ToolFailure({ message: "Unable to run project checks", error }),
              ),
            ),
        }),
      )
      .pipe(Effect.orDie)
  }),
}
