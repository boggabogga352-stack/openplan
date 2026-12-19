export type ProfileErrorReason = "name" | "ms" | "ok" | "meta" | "agent" | "capacity" | "threshold"

/** A malformed profiler option or sample. Nothing was recorded when this is thrown. */
export class ProfileError extends Error {
  readonly _tag = "ProfileError"
  readonly reason: ProfileErrorReason

  constructor(reason: ProfileErrorReason, message: string) {
    super(message)
    this.name = "ProfileError"
    this.reason = reason
  }
}