import { describe, expect, test } from "bun:test"
import { Effect, Layer } from "effect"
import { AISDK } from "@openplan/core/aisdk"
import { Integration } from "@openplan/core/integration"
import { ID, Info, Model, Ref, VariantID } from "@openplan/core/model"
import { ModelResolver } from "@openplan/core/model-resolver"
import { Provider } from "@openplan/core/provider"
import { Npm } from "@openplan/util/npm"
import { noIdentities } from "./fixture/identity"
import { it } from "./lib/effect"

const unused = () => Effect.die("unused")

interface ModelOptions {
  readonly providerID?: Provider.ID
  readonly released?: number
  readonly packageName?: string | null
  readonly text?: boolean
  readonly enabled?: boolean
  readonly type?: Model.Type
  readonly variants?: readonly string[]
}

function model(id: string, options: ModelOptions = {}): Info {
  return Info.make({
    id: ID.make(id),
    modelID: ID.make(id),
    providerID: options.providerID ?? Provider.ID.make("test"),
    name: id,
    package: options.packageName === undefined ? "@openplan/ai/providers/mistral" : (options.packageName ?? undefined),
    settings: { apiKey: "fixture-key", baseURL: "https://fixture.example/v1" },
    headers: {},
    body: {},
    capabilities: {
      tools: true,
      input: options.text === false ? ["image"] : ["text"],
      output: options.text === false ? ["image"] : ["text"],
    },
    variants: (options.variants ?? []).map((id) => ({ id: VariantID.make(id) })),
    time: { released: options.released ?? 0 },
    cost: [],
    status: "active",
    enabled: options.enabled ?? true,
    limit: { context: 100, output: 20 },
    ...(options.type === undefined ? {} : { type: options.type }),
  })
}

interface Catalog {
  chat?: readonly Info[]
  media?: readonly Info[]
  default?: Info
}

// A catalog whose `chat` array identity changes with a config revision, as Model.available() does. Test catalogs
// hold only enabled models, so the mock returns the array verbatim and the resolver's memo can key on its identity.
const resolverLayer = (catalog: Catalog) =>
  ModelResolver.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.mock(Provider.Service, { get: () => Effect.succeed(undefined) }),
        Layer.mock(Model.Service, {
          get: (providerID, modelID) =>
            Effect.succeed(
              (catalog.chat ?? []).find((model) => model.providerID === providerID && model.id === modelID),
            ),
          all: () => Effect.succeed(catalog.chat ?? []),
          available: (types) =>
            Effect.succeed(
              types === undefined || types.length === 0
                ? (catalog.chat ?? [])
                : [
                    ...(types.includes("chat") ? (catalog.chat ?? []) : []),
                    ...(catalog.media ?? []).filter((model) => types.includes(model.type ?? "chat")),
                  ],
            ),
          default: () => Effect.succeed(catalog.default),
        }),
        Layer.mock(Integration.Service, {
          revision: () => 0,
          connection: {
            active: () => Effect.undefined,
            resolve: unused,
            key: unused,
            external: unused,
            activate: unused,
            remove: unused,
            status: unused,
          },
          oauth: { connect: unused, status: unused, complete: unused, cancel: unused },
          command: { connect: unused, status: unused, cancel: unused },
        }),
        noIdentities,
        Layer.mock(Npm.Service, { add: unused, which: unused }),
        Layer.mock(AISDK.Service, { hook: { sdk: unused, language: unused }, model: unused }),
      ),
    ),
  )

const withCatalog = <A, E>(catalog: Catalog, effect: (resolver: ModelResolver.Interface) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    return yield* effect(yield* ModelResolver.Service)
  }).pipe(Effect.provide(resolverLayer(catalog)))

describe("ModelResolver.explain", () => {
  it.effect("names the rule that matched", () =>
    withCatalog({ chat: [model("alpha")], default: model("alpha") }, (resolver) =>
      Effect.gen(function* () {
        const explanation = yield* resolver.explain()
        expect(explanation.selected).toEqual({ providerID: Provider.ID.make("test"), modelID: ID.make("alpha") })
        expect(explanation.attempts.map((attempt) => [attempt.rule, attempt.outcome])).toEqual([
          ["default", "selected"],
        ])
        expect(explanation.reason).toBe("matched default: test/alpha")
      }),
    ),
  )

  it.effect("names every rejected candidate when the fallback chain finds a text model", () =>
    withCatalog(
      {
        chat: [
          model("no-package", { packageName: null, released: 300 }),
          model("pixels", { text: false, released: 300 }),
          model("alpha", { released: 300 }),
        ],
      },
      (resolver) =>
        Effect.gen(function* () {
          const explanation = yield* resolver.explain()
          expect(explanation.selected?.modelID).toBe(ID.make("alpha"))
          expect(explanation.attempts.map((attempt) => [attempt.rule, attempt.outcome])).toEqual([
            ["default", "skipped"],
            ["first-text", "selected"],
          ])
          expect(explanation.attempts[1]?.rejected.map((candidate) => candidate.reason).sort()).toEqual([
            "no-package",
            "not-text",
          ])
          expect(explanation.reason).toBe("matched first-text: test/alpha")
        }),
    ),
  )

  it.effect("names the reason chain instead of a bare failure", () =>
    withCatalog({ chat: [model("no-package", { packageName: null }), model("pixels", { text: false })] }, (resolver) =>
      Effect.gen(function* () {
        const explanation = yield* resolver.explain()
        expect(explanation.selected).toBeUndefined()
        expect(explanation.reason).toContain("default: no configured default")
        expect(explanation.reason).toContain("first-text:")
        expect(explanation.reason).toContain("has no provider package")
        expect(explanation.reason).toContain("does not support text input and output")

        const failure = ModelResolver.noModelMatched(explanation)
        expect(failure).toBeInstanceOf(ModelResolver.NoModelMatchedError)
        expect(failure.message).toBe(`No model matched: ${explanation.reason}`)
        expect(failure.message).toContain("test/no-package")
        expect(failure.message).toContain("test/pixels")
      }),
    ),
  )

  it.effect("explains a missing explicit ref and a ref to another model type", () =>
    withCatalog({ chat: [model("alpha")], media: [model("poster", { type: "image", text: false })] }, (resolver) =>
      Effect.gen(function* () {
        const missing = yield* resolver.explain(Ref.make({ providerID: Provider.ID.make("test"), id: ID.make("nope") }))
        expect(missing.selected).toBeUndefined()
        expect(missing.attempts[0]?.rejected).toEqual([
          {
            providerID: Provider.ID.make("test"),
            modelID: ID.make("nope"),
            reason: "missing",
            detail: '"test/nope" is not an available model',
          },
        ])
        expect(missing.reason).toBe('explicit: "test/nope" did not resolve ("test/nope" is not an available model)')

        const media = yield* resolver.explain(Ref.make({ providerID: Provider.ID.make("test"), id: ID.make("poster") }))
        expect(media.attempts[0]?.rejected[0]?.reason).toBe("not-chat")
        expect(media.reason).toContain("is an image model")
      }),
    ),
  )

  it.effect("explains an unavailable variant and accepts the default variant", () =>
    withCatalog({ chat: [model("alpha", { variants: ["low", "high"] })] }, (resolver) =>
      Effect.gen(function* () {
        const unknown = yield* resolver.explain(
          Ref.make({ providerID: Provider.ID.make("test"), id: ID.make("alpha"), variant: VariantID.make("unknown") }),
        )
        expect(unknown.selected).toBeUndefined()
        expect(unknown.attempts[0]?.rejected[0]?.reason).toBe("variant-unavailable")
        expect(unknown.reason).toContain('has no variant "unknown" (available: high, low)')

        const fallback = yield* resolver.explain(
          Ref.make({ providerID: Provider.ID.make("test"), id: ID.make("alpha"), variant: VariantID.make("default") }),
        )
        expect(fallback.selected?.modelID).toBe(ID.make("alpha"))
      }),
    ),
  )

  it.effect("keeps explicit and fallback selections unchanged", () =>
    withCatalog({ chat: [model("beta", { released: 100 }), model("alpha", { released: 200 })] }, (resolver) =>
      Effect.gen(function* () {
        const explicit = yield* resolver.resolve(
          Ref.make({ providerID: Provider.ID.make("test"), id: ID.make("beta") }),
        )
        expect(explicit?.ref).toEqual({ providerID: Provider.ID.make("test"), id: ID.make("beta") })
        const fallback = yield* resolver.resolve()
        expect(fallback?.ref).toEqual({ providerID: Provider.ID.make("test"), id: ID.make("alpha") })
        expect(
          yield* resolver.resolve(Model.Ref.make({ providerID: Provider.ID.make("test"), id: ID.make("nope") })),
        ).toBeUndefined()
      }),
    ),
  )

  it.effect("does not reuse a cached analysis after the catalog revision changes", () => {
    const catalog: Catalog = { chat: [model("alpha")] }
    return Effect.gen(function* () {
      const resolver = yield* ModelResolver.Service
      const first = yield* resolver.explain()
      expect(first.selected?.modelID).toBe(ID.make("alpha"))

      catalog.chat = [model("beta")]
      const second = yield* resolver.explain()
      expect(second.selected?.modelID).toBe(ID.make("beta"))
      expect(second.selected?.modelID).not.toBe(ID.make("alpha"))

      const repeated = yield* resolver.explain()
      expect(repeated).toEqual(second)
    }).pipe(Effect.provide(resolverLayer(catalog)))
  })
})

describe("ModelResolver.textCandidates", () => {
  const alpha = model("alpha", { released: 0 })
  const beta = model("beta", { released: 0 })
  const gamma = model("gamma", { released: 100 })

  test("picks the newest model and breaks equal release times by provider and id", () => {
    const first = ModelResolver.textCandidates([alpha, beta, gamma])
    const second = ModelResolver.textCandidates([gamma, beta, alpha])
    expect(first.pick?.id).toBe(ID.make("gamma"))
    expect(second.pick?.id).toBe(ID.make("gamma"))

    const tie = ModelResolver.textCandidates([beta, alpha])
    const reordered = ModelResolver.textCandidates([alpha, beta])
    expect(tie.pick?.id).toBe(ID.make("alpha"))
    expect(reordered.pick?.id).toBe(ID.make("alpha"))
    expect(tie.ordered.map((model) => model.id)).toEqual(reordered.ordered.map((model) => model.id))
    expect(tie.rejected).toEqual(reordered.rejected)
  })

  test("keeps a free catalog's ranking that puts an older model first", () => {
    const free = { providerID: Provider.ID.openplan }
    const older = model("preferred", { ...free, released: 0 })
    const newer = model("newer", { ...free, released: 100 })
    expect(ModelResolver.textCandidates([older, newer]).pick?.id).toBe(ID.make("preferred"))
    // A paid catalog has no such ranking; the total order wins.
    expect(
      ModelResolver.textCandidates([model("preferred", { released: 0 }), model("newer", { released: 100 })]).pick?.id,
    ).toBe(ID.make("newer"))
  })

  test("memoizes by snapshot array and recomputes for a new one", () => {
    const snapshot = [alpha, beta]
    expect(ModelResolver.textCandidates(snapshot) === ModelResolver.textCandidates(snapshot)).toBe(true)
    expect(ModelResolver.textCandidates(snapshot) === ModelResolver.textCandidates([...snapshot])).toBe(false)
    expect(ModelResolver.textCandidates([...snapshot]).pick).toBe(ModelResolver.textCandidates(snapshot).pick)
  })
})
