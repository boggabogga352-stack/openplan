export * as ModelResolver from "./model-resolver.js"

import { makeLocationNode } from "@openplan/util/effect/app-node"
import {
  ai,
  type LanguageModel,
  type DecisionModel,
  type ImageModel,
  type TranscriptionModel,
  type SpeechModel,
  type VideoModel,
  AIError,
  ProviderID,
} from "@openplan/ai/effect"
import { Context, Effect, Layer, Schema, Struct } from "effect"
import { AISDK } from "./aisdk.js"
import { AISDKNative } from "./aisdk-native.js"
import { Credential } from "./credential.js"
import { Identity } from "./identity.js"
import { Integration } from "./integration.js"
import { Capabilities, Compatibility, ID, Info, Model, Ref, VariantID } from "./model.js"
import type { RuntimeInfo } from "./model.js"
import { Npm } from "@openplan/util/npm"
import { isRecord } from "@openplan/util/record"
import { Provider } from "./provider.js"
import { ProviderPackages } from "./provider-packages.js"

export class VariantUnavailableError extends Schema.TaggedError<VariantUnavailableError>()(
  "SessionRunnerModel.VariantUnavailableError",
  {
    providerID: Provider.ID,
    modelID: ID,
    variant: VariantID,
  },
) {
  override get message() {
    return `Variant unavailable for ${this.providerID}/${this.modelID}: ${this.variant}`
  }
}

export class UnsupportedPackageError extends Schema.TaggedError<UnsupportedPackageError>()(
  "SessionRunnerModel.UnsupportedPackageError",
  {
    providerID: Provider.ID,
    modelID: ID,
    package: Schema.String,
  },
) {
  override get message() {
    return `Unsupported package for ${this.providerID}/${this.modelID}: ${this.package}`
  }
}

export const InitializationPhase = Schema.Literals(["load", "init", "construct"])
export type InitializationPhase = typeof InitializationPhase.Type

/** Provider settings are missing, conflicting, or unsupported; the provider's own message tells the user what to fix. */
export class ModelConfigurationError extends Schema.TaggedError<ModelConfigurationError>()(
  "SessionRunnerModel.ModelConfigurationError",
  {
    providerID: Provider.ID,
    modelID: ID,
    package: Schema.String,
    detail: Schema.String,
  },
) {
  override get message() {
    return `Cannot initialize ${this.providerID}/${this.modelID}: ${this.detail}`
  }
}

/** A supported package failed unexpectedly while loading or constructing the model. */
export class ModelInitializationError extends Schema.TaggedError<ModelInitializationError>()(
  "SessionRunnerModel.ModelInitializationError",
  {
    providerID: Provider.ID,
    modelID: ID,
    package: Schema.String,
    phase: InitializationPhase,
    detail: Schema.String,
  },
) {
  override get message() {
    return `Cannot initialize ${this.providerID}/${this.modelID}: ${this.detail}`
  }
}

export class UnresolvedProviderVariablesError extends Schema.TaggedError<UnresolvedProviderVariablesError>()(
  "SessionRunnerModel.UnresolvedProviderVariablesError",
  {
    providerID: Provider.ID,
    modelID: ID,
    variables: Schema.Array(Schema.String),
  },
) {
  override get message() {
    return `Cannot initialize ${this.providerID}/${this.modelID}: ${this.variables.join(", ")} ${this.variables.length === 1 ? "is" : "are"} required to resolve the provider endpoint`
  }
}

export class UnsupportedCompactionError extends Schema.TaggedError<UnsupportedCompactionError>()(
  "SessionRunnerModel.UnsupportedCompactionError",
  {
    providerID: Provider.ID,
    modelID: ID,
    route: Schema.String,
  },
) {
  override get message() {
    return `Provider compaction is not supported by ${this.providerID}/${this.modelID} (${this.route})`
  }
}

export type Error =
  | VariantUnavailableError
  | UnsupportedPackageError
  | ModelConfigurationError
  | ModelInitializationError
  | UnresolvedProviderVariablesError
  | UnsupportedCompactionError
  | Integration.AuthorizationError

export interface Resolved {
  /** Route-level model for provider requests; its id is the provider API model id, which may differ from the catalog id. */
  readonly model: LanguageModel
  /** Selected catalog identity. Durable records and displays must use this, never the API model id. */
  readonly ref: Ref
  /** The stored credential the route authenticates with. Unset for an environment key or an identity token. */
  readonly credentialID?: Credential.ID
  /** Catalog capabilities used to shape requests before provider lowering. */
  readonly capabilities: Capabilities
  /** Catalog pricing in dollars per million tokens. */
  readonly cost: Info["cost"]
  /** Catalog token limits used by Core for context management. */
  readonly limit: Info["limit"]
  /** Model policy overrides the provider policy; omitted means summary compaction. */
  readonly compaction?: Provider.Compaction
  /** Prompt-cache settings from the provider, model and variant; omitted keeps the provider defaults. */
  readonly cache?: Provider.Cache
  /** Provider transport policy; omitted means HTTP. */
  readonly transport?: Provider.Transport
  /** Milliseconds without streamed data before a WebSocket exchange fails; `false` disables the limit. */
  readonly chunkTimeout?: number | false
  /** An AI SDK provider's own `fetch`, which each request on the model sends through as its `http.fetch`. */
  readonly fetch?: typeof globalThis.fetch
}

export type MediaError =
  | VariantUnavailableError
  | UnsupportedPackageError
  | ModelConfigurationError
  | ModelInitializationError
  | UnresolvedProviderVariablesError
  | Integration.AuthorizationError

/** The rule that can select a model, in the order they are tried. */
export type ResolutionRule = "explicit" | "default" | "first-text"

/** Why a considered model was not selected. */
export type RejectionReason = "missing" | "not-chat" | "no-package" | "not-text" | "variant-unavailable"

export interface RejectedCandidate {
  readonly providerID: Provider.ID
  readonly modelID: ID
  readonly reason: RejectionReason
  /** One line naming the model and the condition it failed, for logs and user-facing errors. */
  readonly detail: string
}

export interface ResolutionAttempt {
  readonly rule: ResolutionRule
  readonly outcome: "selected" | "rejected" | "skipped"
  /** One line: what the rule looked at and what it concluded. */
  readonly detail: string
  /** Candidates this rule considered and did not select, in a deterministic order. */
  readonly rejected: readonly RejectedCandidate[]
}

/** The resolution chain: which rule matched, and every candidate the other rules rejected and why. */
export interface Explanation {
  readonly requested?: Ref
  readonly attempts: readonly ResolutionAttempt[]
  readonly selected?: { readonly providerID: Provider.ID; readonly modelID: ID }
  /** One line: the matched rule, or every rule's reason when no model matched. */
  readonly reason: string
}

/** No model matched; `reason` carries the whole resolution chain instead of a bare message. */
export class NoModelMatchedError extends Schema.TaggedError<NoModelMatchedError>()(
  "SessionRunnerModel.NoModelMatchedError",
  {
    requested: Schema.optional(Ref),
    reason: Schema.String,
  },
) {
  override get message() {
    return this.requested
      ? `No model matched ${this.requested.providerID}/${this.requested.id}: ${this.reason}`
      : `No model matched: ${this.reason}`
  }
}

/** The error for a caller to raise when `explain` or `resolve` finds no model: its message names each rule. */
export const noModelMatched = (explanation: Explanation) =>
  new NoModelMatchedError({
    ...(explanation.requested === undefined ? {} : { requested: explanation.requested }),
    reason: explanation.reason,
  })

export interface Interface {
  readonly resolve: (requested?: Ref) => Effect.Effect<Resolved | undefined, Error>
  /** Reports the resolution chain without constructing the model, so a miss names every rule and rejected candidate. */
  readonly explain: (requested?: Ref) => Effect.Effect<Explanation>
  /** The model used when nothing is selected: the configured default, or the first available text model. */
  readonly fallback: () => Effect.Effect<Info | undefined>
  readonly resolveModel: (model: Info, variant?: VariantID) => Effect.Effect<Resolved, Error>
  /** An enabled image model by ref, or undefined when no image model has that ref. */
  readonly resolveImage: (ref: Ref) => Effect.Effect<ImageModel | undefined, MediaError>
  /** An enabled video model by ref, or undefined when no video model has that ref. */
  readonly resolveVideo: (ref: Ref) => Effect.Effect<VideoModel | undefined, MediaError>
  /** An enabled decision model by ref, or undefined when no decision model has that ref. */
  readonly resolveDecision: (ref: Ref) => Effect.Effect<DecisionModel | undefined, MediaError>
  /** An enabled transcription model by ref, or undefined when no transcription model has that ref. */
  readonly resolveTranscription: (ref: Ref) => Effect.Effect<TranscriptionModel | undefined, MediaError>
  /** An enabled speech model by ref, or undefined when no speech model has that ref. */
  readonly resolveSpeech: (ref: Ref) => Effect.Effect<SpeechModel | undefined, MediaError>
}

export class Service extends Context.Service<Service, Interface>()("@openplan/ModelResolver") {}

// Variant resolution adds request-local overlays without changing the committed model snapshot.
export const withVariant = (
  model: Info,
  variantID: VariantID | undefined,
): Effect.Effect<Info, VariantUnavailableError> => {
  const id = variantID === "default" ? undefined : variantID
  const variant = model.variants?.find((item) => item.id === id)
  if (!variant && id !== undefined)
    return Effect.fail(
      new VariantUnavailableError({
        providerID: model.providerID,
        modelID: model.id,
        variant: id,
      }),
    )
  return Effect.succeed(
    variant
      ? {
          ...model,
          // Config accepts unknown variant keys, so drop `cache` here too; a variant can't change the prompt cache.
          settings: Provider.mergeOverlay(
            model.settings,
            Provider.modelSettings(variant.settings && Struct.omit(variant.settings, ["cache"])),
          ),
          headers: Provider.mergeHeaders(model.headers, variant.headers),
          body: Provider.mergeOverlay(model.body, variant.body),
        }
      : model,
  )
}

export interface Dependencies {
  readonly loadPackage?: (specifier: string) => Effect.Effect<Provider.Package, Provider.LoadError>
  readonly loadAISDK?: (model: RuntimeInfo) => Effect.Effect<LanguageModel, AISDK.InitError>
}

export const fromCatalogModel = (
  model: RuntimeInfo,
  credential?: Credential.Value,
  dependencies?: Dependencies,
): Effect.Effect<
  LanguageModel,
  | UnsupportedPackageError
  | ModelConfigurationError
  | ModelInitializationError
  | UnresolvedProviderVariablesError
  | UnsupportedCompactionError
> =>
  resolveCatalogModel(model, credential, dependencies).pipe(
    Effect.flatMap((resolved) => validateProviderVariables(model, resolved)),
    Effect.flatMap((resolved) => {
      // Reject provider compaction policies up front so the misconfiguration surfaces before any step runs.
      if (
        model.settings?.compaction?.type !== "native" ||
        ai.canCompact(resolved, { mechanism: "trigger" }) ||
        ai.canCompact(resolved)
      )
        return Effect.succeed(resolved)
      return Effect.fail(
        new UnsupportedCompactionError({ providerID: model.providerID, modelID: model.id, route: resolved.api.name }),
      )
    }),
  )

const resolveCatalogModel = Effect.fn("ModelResolver.resolveCatalogModel")(function* (
  model: RuntimeInfo,
  credential?: Credential.Value,
  dependencies?: Dependencies,
) {
  if (Provider.isAISDK(model.package)) {
    const resolved = prepareRuntimeModel(model)
    const loadAISDK = dependencies?.loadAISDK
    if (!loadAISDK) return yield* unsupported(resolved)
    const settings = yield* prepareProviderSettings(
      resolved,
      Provider.mergeOverlay(
        resolved.settings,
        nativeCredentialSettings(resolved, resolved.package ?? "", credential),
      ) ?? {},
    )
    return yield* loadAISDK({ ...resolved, settings }).pipe(
      Effect.mapError((error) => initialization(resolved, "init", error.cause)),
    )
  }
  const { resolved, configured, module, settings } = yield* loadCatalogPackage(model, credential, dependencies)
  const built = yield* Effect.try({
    try: () => module.model(resolved.modelID ?? resolved.id, settings),
    catch: (cause) => constructionError(resolved, cause),
  })
  return yield* Effect.try({
    try: () => {
      const timeouts = Provider.timeouts(configured, resolved.family)
      const base = resolved.compatibility
        ? capabilities(built.capabilities, resolved.compatibility)
        : built.capabilities
      // An API from `Api.make` reads `native` itself, so its options keep the names they were given.
      const typed = built.api.nativeKeys
      return {
        ...built,
        provider: ProviderID.make(resolved.canonical ?? resolved.providerID),
        // The catalog's freeform formats decide whether the AI package sends a tool as raw text, and with which grammar.
        capabilities: {
          ...base,
          tools: { ...base?.tools, freeform: model.capabilities.freeform ?? [] },
          ...(model.capabilities.temperature === undefined ? {} : { temperature: model.capabilities.temperature }),
        },
        compatibility: resolved.compatibility
          ? Object.assign({}, built.compatibility, Struct.omit(resolved.compatibility, CAPABILITY_KEYS))
          : built.compatibility,
        // Timeouts and body encoding are transport policy, so they land on the model's options instead of package settings.
        options: {
          ...built.options,
          native:
            typed === undefined || built.options?.native === undefined
              ? built.options?.native
              : AISDKNative.nativeOptions(built.options.native, typed),
          http: {
            ...built.options?.http,
            timeout: { total: timeouts.timeout, headers: timeouts.headerTimeout, chunk: timeouts.chunkTimeout },
            encoding: defaultEncoding(resolved, configured, built.api.baseURL),
            tls: Provider.tls(configured),
          },
        },
      }
    },
    catch: (cause) => constructionError(resolved, cause),
  })
})

// Config `compatibility` keys the AI package reads as model capabilities.
const CAPABILITY_KEYS = [
  "supportsPromptCacheKey",
  "streamUsage",
  "supportsEffortUpdates",
  "supportsSystemUpdates",
  "supportsThinkingBlockBinding",
  "cacheFormat",
] as const

const capabilities = (base: LanguageModel["capabilities"], compatibility: Compatibility) => {
  // A cache format declares the endpoint takes inline markers: Anthropic's on tools, system and messages, Alibaba's
  // without tools. It wins over the API's own placement.
  const explicit =
    compatibility.cacheFormat === undefined
      ? {}
      : { explicit: { targets: compatibility.cacheFormat === "alibaba" ? QWEN_TARGETS : ANTHROPIC_TARGETS } }
  const affinity =
    "supportsPromptCacheKey" in compatibility && base?.cache !== false
      ? { affinity: compatibility.supportsPromptCacheKey }
      : {}
  const reasoning = {
    ...("supportsEffortUpdates" in compatibility ? { updates: compatibility.supportsEffortUpdates } : {}),
    ...("supportsThinkingBlockBinding" in compatibility
      ? { blockBinding: compatibility.supportsThinkingBlockBinding }
      : {}),
  }
  return {
    ...base,
    ...(compatibility.cacheFormat !== undefined || "affinity" in affinity
      ? { cache: { ...(base?.cache === false ? {} : base?.cache), ...affinity, ...explicit } }
      : {}),
    ...("streamUsage" in compatibility ? { streamUsage: compatibility.streamUsage } : {}),
    ...(Object.keys(reasoning).length > 0 ? { reasoning: { ...base?.reasoning, ...reasoning } } : {}),
    ...("supportsSystemUpdates" in compatibility ? { systemUpdates: compatibility.supportsSystemUpdates } : {}),
  }
}

const ANTHROPIC_TARGETS = ["tools", "system", "messages"] as const
const QWEN_TARGETS = ["system", "messages"] as const

const gzipProviders = new Set<string>([Provider.ID.openplan, "openplan-go"])

const isOpenplanHost = (value: string | undefined) => {
  if (!value || !URL.canParse(value)) return false
  const url = new URL(value)
  if (url.protocol !== "https:") return false
  const host = url.hostname.toLowerCase()
  return host === "openplan.ai" || host.endsWith(".openplan.ai")
}

const defaultEncoding = (
  resolved: RuntimeInfo,
  configured: Readonly<Record<string, unknown>>,
  baseURL: string | undefined,
) => {
  const explicit = Provider.encoding(configured)
  if (explicit !== undefined) return explicit
  if (["1", "true"].includes(globalThis.process?.env?.OPENPLAN_DISABLE_GZIP?.toLowerCase() ?? "")) return undefined
  return gzipProviders.has(resolved.canonical ?? resolved.providerID) && isOpenplanHost(baseURL)
    ? ("gzip" as const)
    : undefined
}

// Connection settings a provider's plugin sets or reads for the whole provider, which only its own package paths take.
// Its models on other packages (Azure's Claude models on anthropic-compatible) would send them as provider options.
const CONNECTION_SETTINGS: Record<string, { package: string; keys: ReadonlyArray<string> }> = {
  [Provider.ID.azure]: {
    package: "@openplan/ai/providers/azure",
    keys: ["resourceName", "apiVersion", "useDeploymentBasedUrls"],
  },
  [Provider.ID.googleVertex]: { package: "@openplan/ai/providers/google-vertex", keys: ["project", "location"] },
  "cloudflare-workers-ai": { package: "@openplan/ai/providers/cloudflare-workers-ai", keys: ["accountId"] },
}

const foreignConnectionKeys = (model: RuntimeInfo, specifier: string) => {
  const connection = CONNECTION_SETTINGS[model.providerID]
  return connection === undefined || specifier.startsWith(connection.package) ? [] : connection.keys
}

/** Settings and package loading shared by every model type: credentials, variables, canonical provider, overlays. */
const loadCatalogPackage = Effect.fn("ModelResolver.loadCatalogPackage")(function* (
  model: RuntimeInfo,
  credential?: Credential.Value,
  dependencies?: Dependencies,
) {
  const resolved = prepareRuntimeModel(model)
  const configured = resolved.settings ?? {}
  const specifier = Provider.packageName(resolved.package)
  if (!specifier || Provider.isAISDK(specifier)) return yield* unsupported(resolved)
  const mapped = yield* prepareProviderSettings(resolved, Provider.nativeSettings(configured))
  const module = yield* (dependencies?.loadPackage ?? Provider.loadPackage)(specifier).pipe(
    Effect.mapError((error) => initialization(resolved, "load", error.cause)),
  )
  const settings = {
    ...Struct.omit(mapped, [
      ...AISDKNative.sdkSettings,
      ...foreignConnectionKeys(resolved, specifier),
      ...(credential ? ["accessToken", "apiKey", "authToken"] : []),
    ]),
    ...(resolved.canonical === undefined ? {} : { provider: resolved.canonical }),
    ...nativeCredentialSettings(resolved, specifier, credential),
    headers: resolved.headers,
    // `extraBody` is the AI SDK spelling of `body`; a key in both takes the `body` value.
    body: isRecord(mapped.extraBody) ? Provider.mergeOverlay(mapped.extraBody, resolved.body) : resolved.body,
  }
  // The AI SDK's `includeUsage: false` turns off `stream_options` for hosts that reject it; `compatibility` wins.
  const compatibility =
    configured.includeUsage === false ? { streamUsage: false, ...resolved.compatibility } : resolved.compatibility
  return { resolved: { ...resolved, compatibility }, configured, module, settings }
})

type MediaModel = ImageModel | VideoModel | DecisionModel | TranscriptionModel | SpeechModel

// models.dev and Console name a transcription model's wire protocol instead of a provider package. The generic entrypoint
// serves that protocol on any host at the model's base URL.
const transcriptionEntrypoints: ReadonlyMap<string, string> = new Map([
  ["@openplan/ai/protocols/openai-transcription", "@openplan/ai/providers/openai-compatible/transcriptions"],
])

/**
 * Builds an image, video, decision, transcription or speech model from its catalog package. The entrypoint
 * (`providers/<P>/images`) exports the same `model(modelID, settings)` as chat; a package that returns another kind of
 * model cannot serve this type.
 */
const fromCatalogMedia = Effect.fn("ModelResolver.fromCatalogMedia")(function* <Runtime extends MediaModel>(
  model: RuntimeInfo,
  is: (model: LanguageModel | MediaModel) => model is Runtime,
  credential?: Credential.Value,
  dependencies?: Dependencies,
) {
  const { resolved, configured, module, settings } = yield* loadCatalogPackage(model, credential, dependencies)
  const timeouts = Provider.timeouts(configured, resolved.family)
  const runtime = yield* Effect.try({
    try: (): LanguageModel | MediaModel => module.model(resolved.modelID ?? resolved.id, settings),
    catch: (cause) => constructionError(resolved, cause),
  })
  // Catalog and config compatibility tell a decision route how its host takes media, as chat does above.
  const mediaInput = resolved.compatibility?.mediaInput
  const adapted =
    runtime.kind === "decision" && mediaInput !== undefined
      ? { ...runtime, compatibility: { ...runtime.compatibility, mediaInput } }
      : runtime
  if (!is(adapted)) return yield* unsupported(resolved)
  return {
    ...adapted,
    options: {
      ...adapted.options,
      http: {
        ...adapted.options?.http,
        timeout: { total: timeouts.timeout, headers: timeouts.headerTimeout, chunk: timeouts.chunkTimeout },
        tls: Provider.tls(configured),
      },
    },
  }
})

const byKind =
  <K extends MediaModel["kind"]>(kind: K) =>
  (model: LanguageModel | MediaModel): model is Extract<MediaModel, { readonly kind: K }> =>
    model.kind === kind

const constructionError = (model: RuntimeInfo, cause: unknown) =>
  cause instanceof AIError && cause.reason._tag === "ProviderConfiguration"
    ? new ModelConfigurationError({
        providerID: model.providerID,
        modelID: model.id,
        package: model.package ?? "unknown",
        detail: cause.message,
      })
    : initialization(model, "construct", cause)

function prepareRuntimeModel(model: RuntimeInfo) {
  if (model.settings?.apiKey !== "") return model
  return { ...model, settings: Struct.omit(model.settings, ["apiKey"]) }
}

function validateProviderVariables(
  model: RuntimeInfo,
  resolved: LanguageModel,
): Effect.Effect<LanguageModel, UnresolvedProviderVariablesError> {
  const baseURL = resolved.api.baseURL
  if (typeof baseURL !== "string") return Effect.succeed(resolved)
  const failure = unresolvedProviderVariables(model, baseURL)
  return failure ? Effect.fail(failure) : Effect.succeed(resolved)
}

function prepareProviderSettings(
  model: RuntimeInfo,
  settings: Readonly<Record<string, unknown>>,
): Effect.Effect<Readonly<Record<string, unknown>>, UnresolvedProviderVariablesError> {
  const baseURL = settings.baseURL
  if (typeof baseURL !== "string") return Effect.succeed(settings)
  return prepareProviderURL(model, baseURL, settings).pipe(
    Effect.map((prepared) => (prepared === baseURL ? settings : { ...settings, baseURL: prepared })),
  )
}

function prepareProviderURL(
  model: RuntimeInfo,
  baseURL: string,
  settings: Readonly<Record<string, unknown>>,
): Effect.Effect<string, UnresolvedProviderVariablesError> {
  if (!baseURL.includes("${")) return Effect.succeed(baseURL)
  // Catalog Bedrock URLs are model settings while `region` is a provider setting, so they only meet here.
  const prepared = baseURL.replace(
    /\$\{([^}]+)\}/g,
    (placeholder, name: string) =>
      (name === "AWS_REGION" && typeof settings.region === "string" ? settings.region : process.env[name]) ??
      placeholder,
  )
  const failure = unresolvedProviderVariables(model, prepared)
  return failure ? Effect.fail(failure) : Effect.succeed(prepared)
}

function unresolvedProviderVariables(model: RuntimeInfo, baseURL: string) {
  const variables = new Set(Array.from(baseURL.matchAll(/\$\{([^}]+)\}/g), (match) => match[1]))
  if (variables.size === 0) return
  return new UnresolvedProviderVariablesError({
    providerID: model.providerID,
    modelID: model.id,
    variables: Array.from(variables),
  })
}

const nativeCredentialSettings = (model: RuntimeInfo, specifier: string, credential: Credential.Value | undefined) => {
  if (!credential) return {}
  if (credential.type === "key") return { apiKey: credential.key }
  if (credential.type === "oauth") return tokenSettings(specifier, credential.access)
  // The Bedrock plugin projects the saved profile into settings; SigV4 keeps an ambient bearer token from taking over.
  if (ProviderPackages.get(specifier)?.auth === "sigv4") return { auth: "sigv4" }
  // The Azure plugin's request hooks replace this with an Entra ID token from the Azure CLI; it only gets the
  // request past the package's own credential check.
  if (model.providerID === Provider.ID.azure) return tokenSettings(specifier, "azure-cli")
  return {}
}

const tokenSettings = (specifier: string, token: string) => ({
  [ProviderPackages.oauthTokenKey(specifier)]: token,
})

const unsupported = (model: RuntimeInfo) =>
  new UnsupportedPackageError({
    providerID: model.providerID,
    modelID: model.id,
    package: model.package ?? "unknown",
  })

const initialization = (model: RuntimeInfo, phase: InitializationPhase, cause: unknown) =>
  new ModelInitializationError({
    providerID: model.providerID,
    modelID: model.id,
    package: model.package ?? "unknown",
    phase,
    detail: causeMessage(cause) ?? `${phase} failed for ${model.package ?? "unknown"}`,
  })

// Unexpected throws still carry the most useful diagnosis in their message; a stack or an unknown value does not.
const causeMessage = (cause: unknown): string | undefined => {
  if (typeof cause === "string") return cause.trim() || undefined
  if (!(cause instanceof globalThis.Error)) return undefined
  const message = cause.message.trim()
  if (message) return message
  return causeMessage(cause.cause)
}

export const resolveModel = (
  model: Info,
  variant: VariantID | undefined,
  credential?: Credential.Value,
  dependencies?: Dependencies,
) => withVariant(model, variant).pipe(Effect.flatMap((model) => fromCatalogModel(model, credential, dependencies)))

export const hasPackage = (model: Info) => Boolean(model.package)

const MEDIA_TYPES = ["image", "video", "decision", "transcription", "speech"] as const

const identity = (model: Pick<Info, "providerID" | "id">) => `${model.providerID}/${model.id}`

// Code-unit comparison: unlike localeCompare it never depends on the host locale.
const compare = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0)

// A total order: newest first, then provider and catalog id, so ties never depend on Map iteration order.
const newerFirst = (left: Info, right: Info) =>
  right.time.released - left.time.released || compare(left.providerID, right.providerID) || compare(left.id, right.id)

export interface TextCandidates {
  /** Every available model in a total order that does not depend on catalog or config key order. */
  readonly ordered: readonly Info[]
  /** The first available text model with a provider package, as `fallback` selects it. */
  readonly pick: Info | undefined
  /** Every available model that cannot be picked, with the condition it failed. */
  readonly rejected: readonly RejectedCandidate[]
}

const textCandidateCache = new WeakMap<readonly Info[], TextCandidates>()

// The catalog reorders a signed-out catalog of free models so a new launch becomes the default. That ranking is the
// only reordering `fallback` must keep; it only applies when every model is a free OpenPlan model.
const isFreeModel = (model: Info) =>
  model.providerID === Provider.ID.openplan && !model.cost.some((cost) => cost.input > 0)

const isReleaseOrder = (models: readonly Info[]) =>
  models.every((model, index) => index === 0 || models[index - 1]!.time.released >= model.time.released)

/**
 * Deterministic analysis of the available chat models. Memoized by the snapshot array identity: a config
 * revision produces a new array, so a cached analysis can never describe an older revision.
 */
export const textCandidates = (models: readonly Info[]): TextCandidates => {
  const cached = textCandidateCache.get(models)
  if (cached) return cached
  const ordered = Object.freeze([...models].sort(newerFirst))
  const rejected: RejectedCandidate[] = []
  for (const model of ordered) {
    if (!hasPackage(model))
      rejected.push({
        providerID: model.providerID,
        modelID: model.id,
        reason: "no-package",
        detail: `"${identity(model)}" has no provider package`,
      })
    else if (!Model.supportsText(model))
      rejected.push({
        providerID: model.providerID,
        modelID: model.id,
        reason: "not-text",
        detail: `"${identity(model)}" does not support text input and output`,
      })
  }
  const eligible = ordered.filter((model) => hasPackage(model) && Model.supportsText(model))
  const incoming = models.filter((model) => hasPackage(model) && Model.supportsText(model))
  // Keep a free catalog's own ranking; otherwise the total order decides, including ties on release time.
  const ranked = models.length > 0 && models.every(isFreeModel) && !isReleaseOrder(incoming)
  const pick = ranked ? incoming[0] : eligible[0]
  const result: TextCandidates = Object.freeze({ ordered, pick, rejected: Object.freeze(rejected) })
  textCandidateCache.set(models, result)
  return result
}

const summarizeRejections = (rejected: readonly RejectedCandidate[], limit = 5) => {
  if (rejected.length === 0) return ""
  const shown = rejected.slice(0, limit).map((candidate) => candidate.detail)
  const rest = rejected.length - shown.length
  return ` (${shown.join("; ")}${rest > 0 ? `; and ${rest} more` : ""})`
}

const variantProblem = (model: Info, variant: VariantID | undefined) => {
  const id = variant === "default" ? undefined : variant
  if (id === undefined || model.variants.some((item) => item.id === id)) return undefined
  if (model.variants.length === 0) return "has no variants, so a variant cannot be selected"
  const available = model.variants
    .map((item) => String(item.id))
    .sort(compare)
    .join(", ")
  return `has no variant "${id}" (available: ${available})`
}

const summarize = (attempts: readonly ResolutionAttempt[], selected: Explanation["selected"]) => {
  if (selected !== undefined) {
    const matched = attempts.find((attempt) => attempt.outcome === "selected")
    return `matched ${matched?.rule ?? "unknown"}: ${selected.providerID}/${selected.modelID}`
  }
  return attempts.map((attempt) => `${attempt.rule}: ${attempt.detail}`).join("; ")
}

const explainWith = (
  requested: Ref | undefined,
  attempts: readonly ResolutionAttempt[],
  selected: Info | undefined,
): Explanation => {
  const chain = Object.freeze(
    attempts.map((attempt) =>
      Object.freeze({
        ...attempt,
        rejected: Object.freeze([...attempt.rejected]),
      }),
    ),
  )
  const match = selected === undefined ? undefined : { providerID: selected.providerID, modelID: selected.id }
  return Object.freeze({
    ...(requested === undefined ? {} : { requested }),
    attempts: chain,
    ...(match === undefined ? {} : { selected: match }),
    reason: summarize(chain, match),
  })
}

/** Resolves catalog selections into runtime models for the current Location. */
export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const providers = yield* Provider.Service
    const models = yield* Model.Service
    const integrations = yield* Integration.Service
    const identities = yield* Identity.Service
    const npm = yield* Npm.Service
    const aisdk = yield* AISDK.Service
    const dependencies: Dependencies = {
      loadPackage: (specifier) => Provider.loadPackage(specifier, npm),
      loadAISDK: (model) => aisdk.model(model),
    }
    const prepare = Effect.fn("ModelResolver.prepare")(function* (selected: Info, variant?: VariantID) {
      const provider = yield* providers.get(selected.providerID)
      // Read on every resolve, not when config loads, so each request carries the identity's current token.
      const authorized = <A>(effect: Effect.Effect<A, Identity.Error>) =>
        effect.pipe(Effect.mapError((cause) => new Integration.AuthorizationError({ cause })))
      // Only an identity the provider names explicitly is used; one it doesn't define fails rather than falling back.
      const named = provider?.experimental?.identity
      const token = named === undefined ? undefined : yield* authorized(identities.token(named))
      const connection =
        token === undefined
          ? yield* integrations.connection.active(provider?.integrationID ?? Integration.ID.make(selected.providerID))
          : undefined
      const credential = connection ? yield* integrations.connection.resolve(connection) : undefined
      const selectedVariant = yield* withVariant(selected, variant)
      const headers = yield* authorized(identities.headers(selectedVariant.headers))
      const settings = Provider.mergeOverlay(provider?.settings, Provider.modelSettings(selectedVariant.settings))
      const runtimeInfo: RuntimeInfo =
        named === undefined || token === undefined
          ? { ...selectedVariant, headers, settings }
          : {
              ...selectedVariant,
              headers: Identity.requestHeaders({
                identity: named,
                token,
                headers: selectedVariant.headers,
                filled: headers,
              }),
              // The identity's token replaces any configured key. AI SDK packages require a key, so they get a
              // placeholder that their transport removes before the request leaves; see AISDK.IDENTITY_KEY.
              settings: {
                ...(settings && Struct.omit(settings, ["apiKey", "authToken", "accessToken"])),
                apiKey: Provider.isAISDK(selectedVariant.package) ? AISDK.IDENTITY_KEY : false,
              },
            }
      return {
        provider,
        credential,
        credentialID: connection?.type === "credential" ? connection.id : undefined,
        runtimeInfo,
      }
    })
    const load = Effect.fn("ModelResolver.resolveModel")(function* (selected: Info, variant?: VariantID) {
      const { provider, credential, credentialID, runtimeInfo } = yield* prepare(selected, variant)
      // An enabled provider without a key is a keyless host: the package gets `apiKey: false` and builds no auth. AI SDK
      // packages read their own environment, so they keep their settings.
      const keyless =
        provider?.activation === "enabled" &&
        credential === undefined &&
        !hasConfiguredAuth(runtimeInfo) &&
        usesAPIKeyAuth(runtimeInfo.package) &&
        !Provider.isAISDK(runtimeInfo.package)
      const model = yield* fromCatalogModel(
        keyless ? { ...runtimeInfo, settings: { ...runtimeInfo.settings, apiKey: false } } : runtimeInfo,
        credential,
        dependencies,
      )
      return {
        model,
        ref: Ref.make({
          id: selected.id,
          providerID: selected.providerID,
          ...(variant === undefined ? {} : { variant }),
        }),
        credentialID,
        capabilities: selected.capabilities,
        cost: selected.cost,
        limit: selected.limit,
        compaction: runtimeInfo.settings?.compaction,
        cache: runtimeInfo.settings?.cache,
        // The WebSocket transport can't present a client certificate, so `tls` keeps the model on HTTP.
        transport: Provider.tls(provider?.settings ?? {}) ? "http" : provider?.settings?.transport,
        chunkTimeout: Provider.timeout(provider?.settings?.chunkTimeout),
        fetch: Provider.isAISDK(runtimeInfo.package) ? AISDK.requestFetch(runtimeInfo.settings ?? {}) : undefined,
      }
    })
    const loadMedia = Effect.fnUntraced(function* <K extends MediaModel["kind"]>(ref: Ref, kind: K) {
      const found = (yield* models.available([kind])).find(
        (model) => model.providerID === ref.providerID && model.id === ref.id,
      )
      if (!found) return undefined
      const entrypoint = kind === "transcription" ? transcriptionEntrypoints.get(found.package ?? "") : undefined
      const info = entrypoint ? { ...found, package: entrypoint } : found
      // `@openplan/ai` exports no protocol modules, so a protocol without an entrypoint can't be loaded.
      if (info.package?.startsWith("@openplan/ai/protocols/")) return yield* unsupported(info)
      const { provider, credential, runtimeInfo } = yield* prepare(info, ref.variant)
      // Same no-key rule as chat in `load`.
      const keyless =
        provider?.activation === "enabled" &&
        credential === undefined &&
        !hasConfiguredAuth(runtimeInfo) &&
        usesAPIKeyAuth(runtimeInfo.package)
      return yield* fromCatalogMedia(
        keyless ? { ...runtimeInfo, settings: { ...runtimeInfo.settings, apiKey: false } } : runtimeInfo,
        byKind(kind),
        credential,
        dependencies,
      )
    })
    const fallback = Effect.fn("ModelResolver.fallback")(function* () {
      const model = yield* models.default()
      if (model && hasPackage(model)) return model
      return textCandidates(yield* models.available()).pick
    })
    const explain = Effect.fn("ModelResolver.explain")(function* (requested?: Ref) {
      if (requested !== undefined) {
        const found = yield* models.get(requested.providerID, requested.id)
        if (found === undefined) {
          // A ref can name another model type: those live outside the chat catalog `get` reads.
          const rejected: RejectedCandidate[] = (yield* models.available([...MEDIA_TYPES]))
            .filter((model) => model.providerID === requested.providerID && model.id === requested.id)
            .map((model) => ({
              providerID: model.providerID,
              modelID: model.id,
              reason: "not-chat" as const,
              detail: `"${identity(model)}" is ${model.type === "image" ? "an" : "a"} ${model.type ?? "chat"} model, but session models must be chat models`,
            }))
            .sort((left, right) => compare(left.providerID, right.providerID) || compare(left.modelID, right.modelID))
          if (rejected.length === 0)
            rejected.push({
              providerID: requested.providerID,
              modelID: requested.id,
              reason: "missing",
              detail: `"${requested.providerID}/${requested.id}" is not an available model`,
            })
          return explainWith(
            requested,
            [
              {
                rule: "explicit",
                outcome: "rejected",
                detail: `"${requested.providerID}/${requested.id}" did not resolve${summarizeRejections(rejected)}`,
                rejected,
              },
            ],
            undefined,
          )
        }
        const problem = variantProblem(found, requested.variant)
        if (problem !== undefined) {
          const rejected = [
            {
              providerID: found.providerID,
              modelID: found.id,
              reason: "variant-unavailable" as const,
              detail: `"${identity(found)}" ${problem}`,
            },
          ]
          return explainWith(
            requested,
            [
              {
                rule: "explicit",
                outcome: "rejected",
                detail: `"${identity(found)}" matched by the explicit ref but ${problem}`,
                rejected,
              },
            ],
            undefined,
          )
        }
        return explainWith(
          requested,
          [
            {
              rule: "explicit",
              outcome: "selected",
              detail: `matched the explicit ref "${identity(found)}"${found.enabled ? "" : " (disabled, but an explicit ref still resolves)"}`,
              rejected: [],
            },
          ],
          found,
        )
      }
      const attempts: ResolutionAttempt[] = []
      const model = yield* models.default()
      if (model === undefined) {
        attempts.push({
          rule: "default",
          outcome: "skipped",
          detail: "no configured default, recent session model, or enabled text model",
          rejected: [],
        })
      } else if (!hasPackage(model)) {
        const rejected = [
          {
            providerID: model.providerID,
            modelID: model.id,
            reason: "no-package" as const,
            detail: `"${identity(model)}" has no provider package`,
          },
        ]
        attempts.push({
          rule: "default",
          outcome: "rejected",
          detail: `default model "${identity(model)}" cannot be built${summarizeRejections(rejected)}`,
          rejected,
        })
      } else {
        attempts.push({
          rule: "default",
          outcome: "selected",
          detail: `matched the default model "${identity(model)}"`,
          rejected: [],
        })
        return explainWith(undefined, attempts, model)
      }
      const analysis = textCandidates(yield* models.available())
      attempts.push({
        rule: "first-text",
        outcome: analysis.pick === undefined ? "rejected" : "selected",
        detail:
          analysis.pick === undefined
            ? `no available text model with a provider package${summarizeRejections(analysis.rejected)}`
            : `matched the first available text model "${identity(analysis.pick)}"`,
        rejected: analysis.rejected,
      })
      return explainWith(undefined, attempts, analysis.pick)
    })
    return Service.of({
      resolve: Effect.fn("ModelResolver.resolve")(function* (requested) {
        const selected = requested ? yield* models.get(requested.providerID, requested.id) : yield* fallback()
        if (!selected) return undefined
        return yield* load(selected, requested?.variant)
      }),
      explain,
      fallback,
      resolveModel: load,
      resolveImage: Effect.fn("ModelResolver.resolveImage")(function* (ref) {
        return yield* loadMedia(ref, "image")
      }),
      resolveVideo: Effect.fn("ModelResolver.resolveVideo")(function* (ref) {
        return yield* loadMedia(ref, "video")
      }),
      resolveDecision: Effect.fn("ModelResolver.resolveDecision")(function* (ref) {
        return yield* loadMedia(ref, "decision")
      }),
      resolveTranscription: Effect.fn("ModelResolver.resolveTranscription")(function* (ref) {
        return yield* loadMedia(ref, "transcription")
      }),
      resolveSpeech: Effect.fn("ModelResolver.resolveSpeech")(function* (ref) {
        return yield* loadMedia(ref, "speech")
      }),
    })
  }),
)

function hasConfiguredAuth(model: RuntimeInfo) {
  return [
    model.settings?.apiKey,
    model.settings?.gatewayApiKey,
    model.settings?.authToken,
    model.settings?.accessToken,
  ].some((value) => typeof value === "string" && value !== "")
}

function usesAPIKeyAuth(packageName: string | undefined) {
  return ProviderPackages.usesAPIKeyAuth(packageName)
}

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Provider.node, Model.node, Integration.node, Identity.node, Npm.node, AISDK.node],
})
