/**
 * Model-facing impact analysis: what a change can break, and which tests to run.
 *
 * Builds a reverse import graph for the working directory, then reports the transitive
 * dependents of the named files plus the tests that reach them. This keeps verification
 * proportional to the change instead of running an entire suite.
 */
export * as ImpactTool from "./impact.js"

import path from "node:path"
import { ToolFailure } from "@openplan/ai/effect"
import type { Context } from "@openplan/plugin/effect/plugin"
import { FSUtil } from "@openplan/util/fs-util"
import { Effect, Schema } from "effect"
import { impact } from "../../nexus/impact.js"
import { Permission } from "../../permission.js"
import { Session } from "../../session.js"

export const name = "impact"

export const Input = Schema.Struct({
  changed: Schema.Array(Schema.String).annotate({
    description: "Files you changed or are about to change, relative to the working directory",
  }),
  limit: Schema.optionalKey(Schema.Number).annotate({ description: "Maximum source files to index, default 600" }),
})
export type Input = typeof Input.Type

export const Output = Schema.Struct({
  risk: Schema.Literals(["low", "medium", "high"]),
  message: Schema.String,
  affected: Schema.Array(Schema.String),
  tests: Schema.Array(Schema.String),
  reasons: Schema.Array(Schema.String),
})
export type Output = typeof Output.Type

const SOURCES = "**/*.{ts,tsx,js,jsx,mjs,cjs,py,rs,go,java,rb,cs,kt,swift,php}"
const MAX_FILE_CHARS = 60_000

export const Plugin = {
  id: "openplan.tool.impact",
  effect: Effect.fn("ImpactTool.Plugin")(function* (ctx: Context) {
    const fs = yield* FSUtil.Service
    const sessions = yield* Session.Service
    const permission = yield* Permission.Service

    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name,
          options: { codemode: true },
          description: [
            "Report which files and tests are affected by a set of changed files.",
            "",
            "Builds the import graph of the working directory and walks it in reverse, so you can run the smallest sufficient set of tests and review the real blast radius before calling a change done. Risk is high for wide fan-out or barrel/config changes.",
          ].join("\n"),
          input: Input,
          output: Output,
          execute: (input, context) =>
            Effect.gen(function* () {
              const changed = input.changed.map((file) => file.trim()).filter((file) => file !== "")
              if (changed.length === 0) return yield* new ToolFailure({ message: "Name at least one changed file." })
              yield* permission
                .assert({
                  action: name,
                  resources: changed,
                  save: ["*"],
                  ...Permission.invocation(context),
                })
                .pipe(Effect.mapError((error) => new ToolFailure({ message: "Unable to analyze impact", error })))

              const session = yield* sessions
                .get(context.sessionID)
                .pipe(Effect.mapError((error) => new ToolFailure({ message: "Session not found", error })))
              const directory = session.location.directory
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
                .slice(0, Math.max(1, Math.min(Number.isFinite(input.limit) ? (input.limit ?? 600) : 600, 1_200)))

              const files = yield* Effect.forEach(
                paths,
                (file) =>
                  fs.readFileStringSafe(file).pipe(
                    Effect.map((text) => ({
                      path: path.relative(directory, file).replaceAll("\\", "/"),
                      text: (text ?? "").slice(0, MAX_FILE_CHARS),
                    })),
                    Effect.orElseSucceed(() => ({
                      path: path.relative(directory, file).replaceAll("\\", "/"),
                      text: "",
                    })),
                  ),
                { concurrency: 16 },
              )

              const report = impact(files, changed)
              return {
                output: {
                  risk: report.risk,
                  message: report.summary,
                  affected: report.affected,
                  tests: report.tests,
                  reasons: report.reasons,
                },
                content: [
                  report.summary,
                  report.tests.length === 0 ? "" : `Suggested tests:\n${report.tests.map((test) => `- ${test}`).join("\n")}`,
                  report.reasons.length === 0 ? "" : `Reasons:\n${report.reasons.map((reason) => `- ${reason}`).join("\n")}`,
                ]
                  .filter((part) => part !== "")
                  .join("\n\n"),
              }
            }).pipe(
              Effect.mapError((error) =>
                error instanceof ToolFailure ? error : new ToolFailure({ message: "Unable to analyze impact", error }),
              ),
            ),
        }),
      )
      .pipe(Effect.orDie)
  }),
}