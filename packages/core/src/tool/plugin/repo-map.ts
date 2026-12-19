/**
 * Model-facing repo map: a ranked, compact view of the codebase before reading files.
 *
 * Cheaper than glob + read loops: one call scores every source file by import
 * centrality, symbol density, and the current focus, then returns the few that matter.
 */
export * as RepoMapTool from "./repo-map.js"

import path from "node:path"
import { ToolFailure } from "@openplan/ai/effect"
import type { Context } from "@openplan/plugin/effect/plugin"
import { FSUtil } from "@openplan/util/fs-util"
import { Effect, Schema } from "effect"
import { KV } from "../../kv.js"
import { buildRepoMap } from "../../nexus/repomap.js"
import { NexusTelemetry } from "../../nexus/telemetry.js"
import { Permission } from "../../permission.js"
import { Session } from "../../session.js"

export const name = "repo_map"

export const Input = Schema.Struct({
  focus: Schema.optionalKey(Schema.String).annotate({
    description: "What you are working on, such as a feature, symbol, or failing test name",
  }),
  changed: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description: "Paths you already know are relevant, relative to the working directory",
  }),
  limit: Schema.optionalKey(Schema.Number).annotate({ description: "How many files to return, 1-120" }),
})
export type Input = typeof Input.Type

export const Output = Schema.Struct({
  message: Schema.String,
  map: Schema.String,
  tokens: Schema.Number,
  files: Schema.Array(
    Schema.Struct({ path: Schema.String, score: Schema.Number, symbols: Schema.Array(Schema.String) }),
  ),
})
export type Output = typeof Output.Type

const SOURCES = "**/*.{ts,tsx,js,jsx,mjs,cjs,py,rs,go,java,rb,cs,kt,swift,php,md,json,toml,yaml,yml}"
const MAX_CANDIDATES = 800
const MAX_FILE_CHARS = 160_000

export const Plugin = {
  id: "openplan.tool.repo-map",
  effect: Effect.fn("RepoMapTool.Plugin")(function* (ctx: Context) {
    const fs = yield* FSUtil.Service
    const kv = yield* KV.Service
    const sessions = yield* Session.Service
    const permission = yield* Permission.Service

    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name,
          options: { codemode: true },
          description: [
            "Rank the files in the working directory by how central and relevant they are, without reading them individually.",
            "",
            "Scores combine import centrality, exported symbols, your `focus` text, and files you mark as `changed`. Use it first when you land in an unfamiliar repository, or after a large change to decide what to review. Then read the few files it returns.",
          ].join("\n"),
          input: Input,
          output: Output,
          execute: (input, context) =>
            Effect.gen(function* () {
              yield* permission
                .assert({
                  action: name,
                  resources: ["*"],
                  save: ["*"],
                  ...Permission.invocation(context),
                })
                .pipe(Effect.mapError((error) => new ToolFailure({ message: "Unable to map the repository", error })))

              const session = yield* sessions
                .get(context.sessionID)
                .pipe(Effect.mapError((error) => new ToolFailure({ message: "Session not found", error })))
              const directory = session.location.directory
              const started = Date.now()
              const paths = (yield* fs
                .scan(SOURCES, {
                  cwd: directory,
                  absolute: true,
                  include: "file",
                  dot: false,
                  ignore: FSUtil.ignoreGlobs,
                })
                .pipe(
                  Effect.mapError((error) => new ToolFailure({ message: "Unable to scan the working directory", error })),
                ))
                .toSorted()
                .slice(0, MAX_CANDIDATES)
              if (paths.length === 0)
                return yield* new ToolFailure({ message: "No source files found in the working directory." })

              const files = yield* Effect.forEach(
                paths,
                (file) =>
                  fs.readFileStringSafe(file).pipe(
                    Effect.map((text) => ({
                      path: path.relative(directory, file).replaceAll("\\", "/"),
                      text: text === undefined ? "" : text.slice(0, MAX_FILE_CHARS),
                    })),
                    Effect.orElseSucceed(() => ({ path: path.relative(directory, file).replaceAll("\\", "/"), text: "" })),
                  ),
                { concurrency: 16 },
              ).pipe(Effect.map((entries) => entries.filter((entry) => entry.text !== "")))

              const limit = Math.max(1, Math.min(input.limit ?? 40, 120))
              const map = buildRepoMap(files, {
                ...(input.focus === undefined ? {} : { focus: input.focus }),
                ...(input.changed === undefined ? {} : { changed: input.changed }),
                limit,
              })
              yield* NexusTelemetry.observe(kv, "repomap.duration_ms", Date.now() - started)
              yield* NexusTelemetry.increment(kv, "repomap.calls")
              yield* NexusTelemetry.increment(kv, "repomap.files", files.length)

              const message = `Mapped ${files.length} files; the top ${map.files.length} are shown.`
              return {
                output: {
                  message,
                  map: map.text,
                  tokens: map.tokens,
                  files: map.files.map((file) => ({ path: file.path, score: file.score, symbols: file.symbols })),
                },
                content: `${message}\n\n${map.text}`,
              }
            }).pipe(
              Effect.mapError((error) =>
                error instanceof ToolFailure ? error : new ToolFailure({ message: "Unable to map the repository", error }),
              ),
            ),
        }),
      )
      .pipe(Effect.orDie)
  }),
}