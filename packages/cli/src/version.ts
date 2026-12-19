import { Option, Schema } from "effect"

declare const OPENPLAN_VERSION: string
declare const OPENPLAN_CHANNEL: string
declare const OPENPLAN_ARTIFACT: string
declare const OPENPLAN_RELEASE_HIGHLIGHTS: string

const version = typeof OPENPLAN_VERSION === "string" ? OPENPLAN_VERSION : "local"
const channel = typeof OPENPLAN_CHANNEL === "string" ? OPENPLAN_CHANNEL : "local"
const artifact = typeof OPENPLAN_ARTIFACT === "string" ? OPENPLAN_ARTIFACT : "cli"
// Stable release builds embed the release notes' Highlights; every other build has none.
const highlights =
  typeof OPENPLAN_RELEASE_HIGHLIGHTS === "string"
    ? Option.getOrElse(
        Schema.decodeUnknownOption(
          Schema.fromJsonString(Schema.Array(Schema.Struct({ title: Schema.String, body: Schema.String }))),
        )(OPENPLAN_RELEASE_HIGHLIGHTS),
        () => [],
      )
    : []

export {
  version as OPENPLAN_VERSION,
  channel as OPENPLAN_CHANNEL,
  artifact as OPENPLAN_ARTIFACT,
  highlights as OPENPLAN_HIGHLIGHTS,
}
export const OPENPLAN_LOCAL = channel === "local"
