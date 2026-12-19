# Examples

Small runnable programs for every public API of `@openplan/ai`, with the Promise version (`<name>.ts`) next to the
Effect version (`<name>.effect.ts`) wherever the API exists on both entry points. They import only public paths
(`@openplan/ai`, `@openplan/ai/effect`, `@openplan/ai/providers`, `@openplan/ai/apis`, `@openplan/ai/testing`).

| Topic                    | Examples                                                                                                                                                                             |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [basics](basics)         | `text`, `generate`, `stream` and `collect`, conversations, finish reasons, raw events, the message model                                                                             |
| [tools](tools)           | `ai.loop`, tool calls you run yourself, Zod / Valibot / JSON Schema tools, freeform tools, async tools                                                                               |
| [media](media)           | images (and previews, and jobs), speech, transcription (and jobs), video (polled, streamed, jobs), embeddings, decisions, `Media` inputs and asset helpers, media `request` builders |
| [providers](providers)   | built-in providers and package paths, every provider and wire API, `Provider.make`, custom `Api.make`                                                                                |
| [errors](errors)         | the `reason` union, `isRetryable`, `retryAfterMs` and retries, incomplete answers                                                                                                    |
| [http](http)             | client and per-call middleware, timeouts in milliseconds and `Duration`s, `native` options, `http` overlays                                                                          |
| [websocket](websocket)   | a WebSocket pool with `closeIdleAfter` behind `AI.make({ webSocket })` / `WebSocket.Service`                                                                                         |
| [compaction](compaction) | `ai.compact` with the endpoint and the streamed checkpoint                                                                                                                           |
| [testing](testing)       | `TestLLM`, `TestAI` and `compileRequest`; a fake `fetch` for the Promise API                                                                                                         |

[`tutorial.ts`](tutorial.ts) is a longer walkthrough of the Effect API (`bun examples/tutorial.ts <example>`).

## Running

Each file runs on its own with the provider's key in the environment:

```sh
OPENAI_API_KEY=... bun examples/basics/text.ts
OPENAI_API_KEY=... bun examples/basics/text.effect.ts
```

## How they run in tests

[`test/examples.test.ts`](../test/examples.test.ts) runs every example offline against recorded HTTP and WebSocket
traffic in `test/fixtures/recordings/examples/<topic>/<name>.json`. The examples take their transport from one place:

- A Promise example exports `main(fetch?)` and builds its client with `const ai = AI.make({ fetch })`. With no
  argument that is the default `ai`; the test passes a `fetch` that answers from the cassette. The WebSocket example
  also takes a `connector`.
- An Effect example exports `program`, which needs `AI.Service`, and runs it with `AI.layerFetch` when started
  directly. The test provides `AI.layerWith(<recorded HttpClient>)` instead. An example that builds its own services
  exports `layer(base)` too.

The Promise and Effect versions of an example share one cassette, so they must send the same requests. Without a
cassette, and outside CI, the test records one live with the key from the environment. Media and transcription jobs
replay copies of `xai-video` and `assemblyai-transcription` recordings with the running polls dropped, so replay never
waits between polls; `errors/retry` starts with a hand-written 429.

## Snippets for docs

Mark the part of an example docs should show with `// #region <id>` and `// #endregion`; regions with the same id in
one file join, so a snippet can include the imports. Then:

- `bun script/examples.ts snippets` prints every region as JSON, keyed `<topic>/<file>#<id>` with its file and code,
  for the docs site to read.
- A block in `README.md` preceded by `<!-- example: <topic>/<file>#<id> -->` is that region;
  `bun script/examples.ts readme` refreshes them and the test fails when one is stale.

## Parity with `openplan-ai` (Rust)

Every Promise example here has a Rust twin in `packages/ai-rs/crates/openplan-ai/examples/<topic>_<name>.rs` with the
same `#region` ids and shared cassettes. Intentional differences:

- **TypeScript-only:** `testing/test-ai.effect.ts`, `testing/test-llm.effect.ts` (Effect-only test doubles), and
  `tutorial.ts` (interactive Effect walkthrough).
- **Rust-only:** 14 provider-focused examples (`providers_alibaba.rs`, `providers_amazon_bedrock.rs`,
  `providers_anthropic.rs`, `providers_anthropic_cache.rs`, `providers_anthropic_compatible.rs`,
  `providers_anthropic_pdf.rs`, `providers_azure.rs`, `providers_google.rs`, `providers_google_vertex.rs`,
  `providers_meta.rs`, `providers_minimax.rs`, `providers_moonshot.rs`, `providers_tier1_fleet.rs`, and
  `providers_zai.rs`) demonstrating typed Rust provider handles and per-provider option structs.

## Every export

Generated by `bun script/examples.ts audit` from the runtime exports of each public entry point and the methods of each
`ai`; type-only exports aren't listed. `bun script/examples.ts unused` prints the ones no example uses.

<!-- prettier-ignore-start -->
<!-- audit -->
| Export | Entry points | Promise examples | Effect examples | Coverage |
| --- | --- | --- | --- | --- |
| `AI` | `@openplan/ai` `@openplan/ai/effect` | [basics/conversation](basics/conversation.ts), [basics/generate](basics/generate.ts), [basics/outcomes](basics/outcomes.ts) and 36 more | [basics/conversation](basics/conversation.effect.ts), [basics/generate](basics/generate.effect.ts), [basics/messages](basics/messages.effect.ts) and 37 more | both |
| `AIError` | `@openplan/ai` `@openplan/ai/effect` | [errors/incomplete](errors/incomplete.ts), [errors/reasons](errors/reasons.ts), [errors/retry](errors/retry.ts) and 3 more | [providers/custom-api](providers/custom-api.effect.ts), [testing/test-llm](testing/test-llm.effect.ts) | both |
| `Api` | `@openplan/ai` `@openplan/ai/effect` | [providers/custom-api](providers/custom-api.ts) | [providers/custom-api](providers/custom-api.effect.ts) | both |
| `CompactionPart` | `@openplan/ai` `@openplan/ai/effect` | [basics/messages](basics/messages.ts) | [basics/messages](basics/messages.effect.ts) | both |
| `EffortPart` | `@openplan/ai` `@openplan/ai/effect` | [basics/messages](basics/messages.ts) | [basics/messages](basics/messages.effect.ts) | both |
| `Media` | `@openplan/ai` `@openplan/ai/effect` | [media/inputs](media/inputs.ts) | [media/inputs](media/inputs.effect.ts), [testing/test-ai](testing/test-ai.effect.ts) | both |
| `MediaPart` | `@openplan/ai` `@openplan/ai/effect` | — | — | not covered |
| `Message` | `@openplan/ai` `@openplan/ai/effect` | [basics/conversation](basics/conversation.ts), [basics/generate](basics/generate.ts), [basics/messages](basics/messages.ts) and 8 more | [basics/conversation](basics/conversation.effect.ts), [basics/generate](basics/generate.effect.ts), [basics/messages](basics/messages.effect.ts) and 9 more | both |
| `ModelID` | `@openplan/ai` `@openplan/ai/effect` | [basics/messages](basics/messages.ts) | [basics/messages](basics/messages.effect.ts) | both |
| `Provider` | `@openplan/ai` `@openplan/ai/effect` | [providers/catalog](providers/catalog.ts), [providers/custom-api](providers/custom-api.ts), [providers/provider-make](providers/provider-make.ts) | [providers/catalog](providers/catalog.effect.ts), [providers/custom-api](providers/custom-api.effect.ts), [providers/provider-make](providers/provider-make.effect.ts) | both |
| `ProviderID` | `@openplan/ai` `@openplan/ai/effect` | — | [basics/messages](basics/messages.effect.ts) | Effect only |
| `ReasoningEfforts` | `@openplan/ai` `@openplan/ai/effect` | [basics/messages](basics/messages.ts) | [basics/messages](basics/messages.effect.ts) | both |
| `ReasoningPart` | `@openplan/ai` `@openplan/ai/effect` | [basics/messages](basics/messages.ts) | [basics/messages](basics/messages.effect.ts) | both |
| `Secret` | `@openplan/ai` `@openplan/ai/effect` | [providers/built-in](providers/built-in.ts) | [providers/built-in](providers/built-in.effect.ts) | both |
| `StreamEvent` | `@openplan/ai` `@openplan/ai/effect` | [providers/custom-api](providers/custom-api.ts) | [providers/custom-api](providers/custom-api.effect.ts), [testing/test-llm](testing/test-llm.effect.ts) | both |
| `SystemPart` | `@openplan/ai` `@openplan/ai/effect` | [basics/messages](basics/messages.ts) | [basics/messages](basics/messages.effect.ts) | both |
| `TextPart` | `@openplan/ai` `@openplan/ai/effect` | [basics/messages](basics/messages.ts) | [basics/messages](basics/messages.effect.ts) | both |
| `ToolCallPart` | `@openplan/ai` `@openplan/ai/effect` | [basics/messages](basics/messages.ts) | [basics/messages](basics/messages.effect.ts) | both |
| `ToolDefinition` | `@openplan/ai` `@openplan/ai/effect` | [basics/messages](basics/messages.ts) | [basics/messages](basics/messages.effect.ts) | both |
| `ToolEntry` | `@openplan/ai` `@openplan/ai/effect` | — | — | not covered |
| `ToolNamespace` | `@openplan/ai` `@openplan/ai/effect` | — | — | not covered |
| `ToolResultPart` | `@openplan/ai` `@openplan/ai/effect` | [basics/messages](basics/messages.ts) | [basics/messages](basics/messages.effect.ts) | both |
| `ToolResultValue` | `@openplan/ai` `@openplan/ai/effect` | — | — | not covered |
| `WebSocket` | `@openplan/ai` `@openplan/ai/effect` | [websocket/pool](websocket/pool.ts) | [websocket/pool](websocket/pool.effect.ts) | both |
| `ai` | `@openplan/ai` `@openplan/ai/effect` | [basics/messages](basics/messages.ts), [basics/stream](basics/stream.ts), [basics/text](basics/text.ts) and 7 more | [basics/conversation](basics/conversation.effect.ts), [basics/generate](basics/generate.effect.ts), [basics/messages](basics/messages.effect.ts) and 38 more | both |
| `isContextOverflow` | `@openplan/ai` `@openplan/ai/effect` | [errors/reasons](errors/reasons.ts) | [errors/reasons](errors/reasons.effect.ts) | both |
| `isRetryable` | `@openplan/ai` `@openplan/ai/effect` | [errors/reasons](errors/reasons.ts) | [errors/reasons](errors/reasons.effect.ts) | both |
| `tool` | `@openplan/ai` `@openplan/ai/effect` | [tools/async-tools](tools/async-tools.ts), [tools/bash-agent](tools/bash-agent.ts), [tools/freeform](tools/freeform.ts) and 3 more | [testing/test-llm](testing/test-llm.effect.ts), [tools/async-tools](tools/async-tools.effect.ts), [tools/bash-agent](tools/bash-agent.effect.ts) and 4 more | both |
| `ai.bytes` | `@openplan/ai` `@openplan/ai/effect` | [media/google-interactions-image](media/google-interactions-image.ts), [media/image](media/image.ts), [media/inputs](media/inputs.ts) and 1 more | [media/google-interactions-image](media/google-interactions-image.effect.ts), [media/image](media/image.effect.ts), [media/inputs](media/inputs.effect.ts) and 1 more | both |
| `ai.base64` | `@openplan/ai` `@openplan/ai/effect` | [media/inputs](media/inputs.ts) | [media/inputs](media/inputs.effect.ts) | both |
| `ai.dataUrl` | `@openplan/ai` `@openplan/ai/effect` | [media/inputs](media/inputs.ts) | [media/inputs](media/inputs.effect.ts) | both |
| `ai.chunks` | `@openplan/ai` `@openplan/ai/effect` | [media/inputs](media/inputs.ts) | [media/inputs](media/inputs.effect.ts) | both |
| `ai.materialize` | `@openplan/ai` `@openplan/ai/effect` | [media/inputs](media/inputs.ts), [media/video](media/video.ts) | [media/inputs](media/inputs.effect.ts), [media/video](media/video.effect.ts) | both |
| `ai.file` | `@openplan/ai` `@openplan/ai/effect` | [media/decisions](media/decisions.ts), [media/inputs](media/inputs.ts), [media/transcription-jobs](media/transcription-jobs.ts) and 1 more | [media/decisions](media/decisions.effect.ts), [media/inputs](media/inputs.effect.ts), [media/transcription-jobs](media/transcription-jobs.effect.ts) and 1 more | both |
| `ai.write` | `@openplan/ai` `@openplan/ai/effect` | [media/image](media/image.ts), [media/inputs](media/inputs.ts), [media/speech](media/speech.ts) and 1 more | [media/inputs](media/inputs.effect.ts) | both |
| `ai.request` | `@openplan/ai` `@openplan/ai/effect` | [basics/conversation](basics/conversation.ts), [basics/messages](basics/messages.ts), [basics/stream](basics/stream.ts) and 3 more | [basics/conversation](basics/conversation.effect.ts), [basics/messages](basics/messages.effect.ts), [basics/stream](basics/stream.effect.ts) and 4 more | both |
| `ai.generate` | `@openplan/ai` `@openplan/ai/effect` | [basics/conversation](basics/conversation.ts), [basics/generate](basics/generate.ts), [basics/outcomes](basics/outcomes.ts) and 6 more | [basics/conversation](basics/conversation.effect.ts), [basics/generate](basics/generate.effect.ts), [basics/outcomes](basics/outcomes.effect.ts) and 7 more | both |
| `ai.text` | `@openplan/ai` `@openplan/ai/effect` | [basics/text](basics/text.ts), [errors/incomplete](errors/incomplete.ts), [errors/reasons](errors/reasons.ts) and 9 more | [basics/text](basics/text.effect.ts), [errors/incomplete](errors/incomplete.effect.ts), [errors/reasons](errors/reasons.effect.ts) and 9 more | both |
| `ai.stream` | `@openplan/ai` `@openplan/ai/effect` | [basics/raw-events](basics/raw-events.ts), [basics/stream](basics/stream.ts) | [basics/raw-events](basics/raw-events.effect.ts), [basics/stream](basics/stream.effect.ts) | both |
| `ai.loop` | `@openplan/ai` `@openplan/ai/effect` | [tools/bash-agent](tools/bash-agent.ts), [tools/loop](tools/loop.ts), [tools/schemas](tools/schemas.ts) | [testing/test-llm](testing/test-llm.effect.ts), [tools/bash-agent](tools/bash-agent.effect.ts), [tools/loop](tools/loop.effect.ts) and 1 more | both |
| `ai.collect` | `@openplan/ai` `@openplan/ai/effect` | [basics/stream](basics/stream.ts), [tools/loop](tools/loop.ts), [tools/schemas](tools/schemas.ts) | [basics/stream](basics/stream.effect.ts), [testing/test-llm](testing/test-llm.effect.ts), [tools/bash-agent](tools/bash-agent.effect.ts) and 2 more | both |
| `ai.compact` | `@openplan/ai` `@openplan/ai/effect` | [compaction/checkpoint](compaction/checkpoint.ts), [compaction/endpoint](compaction/endpoint.ts) | [compaction/checkpoint](compaction/checkpoint.effect.ts), [compaction/endpoint](compaction/endpoint.effect.ts) | both |
| `ai.canCompact` | `@openplan/ai` `@openplan/ai/effect` | [compaction/endpoint](compaction/endpoint.ts) | [compaction/checkpoint](compaction/checkpoint.effect.ts) | both |
| `ai.image.request` | `@openplan/ai` `@openplan/ai/effect` | [media/requests](media/requests.ts) | [media/requests](media/requests.effect.ts) | both |
| `ai.image.generate` | `@openplan/ai` `@openplan/ai/effect` | [media/google-interactions-image](media/google-interactions-image.ts), [media/image](media/image.ts) | [media/google-interactions-image](media/google-interactions-image.effect.ts), [media/image](media/image.effect.ts), [testing/test-ai](testing/test-ai.effect.ts) | both |
| `ai.image.stream` | `@openplan/ai` `@openplan/ai/effect` | [media/image-stream](media/image-stream.ts) | [media/image-stream](media/image-stream.effect.ts) | both |
| `ai.image.start` | `@openplan/ai` `@openplan/ai/effect` | [media/image-jobs](media/image-jobs.ts) | [media/image-jobs](media/image-jobs.effect.ts) | both |
| `ai.image.status` | `@openplan/ai` `@openplan/ai/effect` | [media/image-jobs](media/image-jobs.ts) | [media/image-jobs](media/image-jobs.effect.ts) | both |
| `ai.image.result` | `@openplan/ai` `@openplan/ai/effect` | [media/image-jobs](media/image-jobs.ts) | [media/image-jobs](media/image-jobs.effect.ts) | both |
| `ai.image.cancel` | `@openplan/ai` `@openplan/ai/effect` | [media/image-jobs](media/image-jobs.ts) | [media/image-jobs](media/image-jobs.effect.ts) | both |
| `ai.decision.request` | `@openplan/ai` `@openplan/ai/effect` | [media/requests](media/requests.ts) | [media/requests](media/requests.effect.ts) | both |
| `ai.decision.generate` | `@openplan/ai` `@openplan/ai/effect` | [media/decisions](media/decisions.ts) | [media/decisions](media/decisions.effect.ts) | both |
| `ai.embedding.request` | `@openplan/ai` `@openplan/ai/effect` | [media/requests](media/requests.ts) | [media/requests](media/requests.effect.ts) | both |
| `ai.embedding.generate` | `@openplan/ai` `@openplan/ai/effect` | [media/embeddings](media/embeddings.ts) | [media/embeddings](media/embeddings.effect.ts) | both |
| `ai.video.request` | `@openplan/ai` `@openplan/ai/effect` | [media/requests](media/requests.ts) | [media/requests](media/requests.effect.ts) | both |
| `ai.video.generate` | `@openplan/ai` `@openplan/ai/effect` | [media/video](media/video.ts) | [media/video](media/video.effect.ts) | both |
| `ai.video.stream` | `@openplan/ai` `@openplan/ai/effect` | [media/video-stream](media/video-stream.ts) | [media/video-stream](media/video-stream.effect.ts) | both |
| `ai.video.start` | `@openplan/ai` `@openplan/ai/effect` | [media/video-jobs](media/video-jobs.ts) | [media/video-jobs](media/video-jobs.effect.ts) | both |
| `ai.video.status` | `@openplan/ai` `@openplan/ai/effect` | [media/video-jobs](media/video-jobs.ts) | [media/video-jobs](media/video-jobs.effect.ts) | both |
| `ai.video.result` | `@openplan/ai` `@openplan/ai/effect` | [media/video-jobs](media/video-jobs.ts) | [media/video-jobs](media/video-jobs.effect.ts) | both |
| `ai.video.cancel` | `@openplan/ai` `@openplan/ai/effect` | [media/video-jobs](media/video-jobs.ts) | [media/video-jobs](media/video-jobs.effect.ts) | both |
| `ai.speech.request` | `@openplan/ai` `@openplan/ai/effect` | [media/requests](media/requests.ts) | [media/requests](media/requests.effect.ts) | both |
| `ai.speech.generate` | `@openplan/ai` `@openplan/ai/effect` | [media/speech](media/speech.ts) | [media/speech](media/speech.effect.ts) | both |
| `ai.speech.stream` | `@openplan/ai` `@openplan/ai/effect` | [media/speech](media/speech.ts) | [media/speech](media/speech.effect.ts) | both |
| `ai.transcription.request` | `@openplan/ai` `@openplan/ai/effect` | [media/requests](media/requests.ts) | [media/requests](media/requests.effect.ts) | both |
| `ai.transcription.generate` | `@openplan/ai` `@openplan/ai/effect` | [media/transcription](media/transcription.ts) | [media/transcription](media/transcription.effect.ts) | both |
| `ai.transcription.stream` | `@openplan/ai` `@openplan/ai/effect` | [media/transcription](media/transcription.ts) | [media/transcription](media/transcription.effect.ts) | both |
| `ai.transcription.start` | `@openplan/ai` `@openplan/ai/effect` | [media/transcription-jobs](media/transcription-jobs.ts) | [media/transcription-jobs](media/transcription-jobs.effect.ts) | both |
| `ai.transcription.status` | `@openplan/ai` `@openplan/ai/effect` | [media/transcription-jobs](media/transcription-jobs.ts) | [media/transcription-jobs](media/transcription-jobs.effect.ts) | both |
| `ai.transcription.result` | `@openplan/ai` `@openplan/ai/effect` | [media/transcription-jobs](media/transcription-jobs.ts) | [media/transcription-jobs](media/transcription-jobs.effect.ts) | both |
| `ai.transcription.cancel` | `@openplan/ai` `@openplan/ai/effect` | [media/transcription-jobs](media/transcription-jobs.ts) | [media/transcription-jobs](media/transcription-jobs.effect.ts) | both |
| `AIErrorReason` | `@openplan/ai/effect` | — | — | not covered |
| `AssistantMessage` | `@openplan/ai/effect` | — | — | not covered |
| `CacheHint` | `@openplan/ai/effect` | — | — | not covered |
| `CachePolicy` | `@openplan/ai/effect` | — | — | not covered |
| `CachePolicyObject` | `@openplan/ai/effect` | — | — | not covered |
| `CacheTTL` | `@openplan/ai/effect` | — | — | not covered |
| `ChoiceAnswer` | `@openplan/ai/effect` | — | — | not covered |
| `ChoiceQuestion` | `@openplan/ai/effect` | — | — | not covered |
| `ChoiceValue` | `@openplan/ai/effect` | — | — | not covered |
| `CompactionCheckpointResponse` | `@openplan/ai/effect` | — | — | not covered |
| `CompactionResponse` | `@openplan/ai/effect` | — | — | not covered |
| `ContentBlockID` | `@openplan/ai/effect` | — | — | not covered |
| `ContentPart` | `@openplan/ai/effect` | — | — | not covered |
| `DecisionAnswer` | `@openplan/ai/effect` | — | — | not covered |
| `DecisionErrorAnswer` | `@openplan/ai/effect` | — | — | not covered |
| `DecisionErrorReason` | `@openplan/ai/effect` | — | — | not covered |
| `DecisionJsonPart` | `@openplan/ai/effect` | — | — | not covered |
| `DecisionMediaPart` | `@openplan/ai/effect` | — | — | not covered |
| `DecisionModelSchema` | `@openplan/ai/effect` | — | — | not covered |
| `DecisionPart` | `@openplan/ai/effect` | — | — | not covered |
| `DecisionQuestion` | `@openplan/ai/effect` | — | — | not covered |
| `DecisionResponse` | `@openplan/ai/effect` | — | — | not covered |
| `DecisionTextPart` | `@openplan/ai/effect` | — | — | not covered |
| `EmbeddingModelSchema` | `@openplan/ai/effect` | — | — | not covered |
| `EmbeddingResponse` | `@openplan/ai/effect` | — | — | not covered |
| `EmbeddingValue` | `@openplan/ai/effect` | — | — | not covered |
| `Finish` | `@openplan/ai/effect` | — | — | not covered |
| `FinishDetails` | `@openplan/ai/effect` | — | — | not covered |
| `FinishReason` | `@openplan/ai/effect` | — | — | not covered |
| `Freeform` | `@openplan/ai/effect` | — | — | not covered |
| `GenerationOptions` | `@openplan/ai/effect` | — | — | not covered |
| `HttpContext` | `@openplan/ai/effect` | — | — | not covered |
| `HttpRateLimitDetails` | `@openplan/ai/effect` | — | — | not covered |
| `HttpTimeout` | `@openplan/ai/effect` | — | — | not covered |
| `ImageAspectRatio` | `@openplan/ai/effect` | — | — | not covered |
| `ImageEvent` | `@openplan/ai/effect` | — | — | not covered |
| `ImageModelSchema` | `@openplan/ai/effect` | — | — | not covered |
| `ImageResponse` | `@openplan/ai/effect` | — | — | not covered |
| `JsonSchema` | `@openplan/ai/effect` | — | — | not covered |
| `LanguageModelSchema` | `@openplan/ai/effect` | — | — | not covered |
| `MediaEvent` | `@openplan/ai/effect` | — | — | not covered |
| `MessageRole` | `@openplan/ai/effect` | — | — | not covered |
| `NativeMetadata` | `@openplan/ai/effect` | — | — | not covered |
| `NativeOptions` | `@openplan/ai/effect` | — | — | not covered |
| `PartialResponse` | `@openplan/ai/effect` | — | — | not covered |
| `PredicateAnswer` | `@openplan/ai/effect` | — | — | not covered |
| `PredicateQuestion` | `@openplan/ai/effect` | — | — | not covered |
| `RawEvent` | `@openplan/ai/effect` | — | — | not covered |
| `ReasoningDelta` | `@openplan/ai/effect` | — | — | not covered |
| `ReasoningEffort` | `@openplan/ai/effect` | — | — | not covered |
| `ReasoningEnd` | `@openplan/ai/effect` | — | — | not covered |
| `ReasoningStart` | `@openplan/ai/effect` | — | — | not covered |
| `RequestEncoding` | `@openplan/ai/effect` | — | — | not covered |
| `ResponseID` | `@openplan/ai/effect` | — | — | not covered |
| `ScoreAnswer` | `@openplan/ai/effect` | — | — | not covered |
| `ScoreQuestion` | `@openplan/ai/effect` | — | — | not covered |
| `SpeechEvent` | `@openplan/ai/effect` | — | — | not covered |
| `SpeechModelSchema` | `@openplan/ai/effect` | — | — | not covered |
| `SpeechResponse` | `@openplan/ai/effect` | — | — | not covered |
| `SpeechTimestamp` | `@openplan/ai/effect` | — | — | not covered |
| `SpeechVoice` | `@openplan/ai/effect` | — | — | not covered |
| `StepFinish` | `@openplan/ai/effect` | — | — | not covered |
| `StepStart` | `@openplan/ai/effect` | — | — | not covered |
| `SystemMessage` | `@openplan/ai/effect` | — | — | not covered |
| `TextDelta` | `@openplan/ai/effect` | — | — | not covered |
| `TextEnd` | `@openplan/ai/effect` | — | — | not covered |
| `TextStart` | `@openplan/ai/effect` | — | — | not covered |
| `TimeoutScope` | `@openplan/ai/effect` | — | — | not covered |
| `ToolCall` | `@openplan/ai/effect` | — | — | not covered |
| `ToolCallID` | `@openplan/ai/effect` | — | — | not covered |
| `ToolChanges` | `@openplan/ai/effect` | — | — | not covered |
| `ToolChoice` | `@openplan/ai/effect` | — | — | not covered |
| `ToolFailure` | `@openplan/ai/effect` | — | [tools/bash-agent](tools/bash-agent.effect.ts) | Effect only |
| `ToolInputDelta` | `@openplan/ai/effect` | — | — | not covered |
| `ToolInputEnd` | `@openplan/ai/effect` | — | — | not covered |
| `ToolInputError` | `@openplan/ai/effect` | — | — | not covered |
| `ToolInputStart` | `@openplan/ai/effect` | — | — | not covered |
| `ToolMessage` | `@openplan/ai/effect` | — | — | not covered |
| `ToolResult` | `@openplan/ai/effect` | — | — | not covered |
| `ToolRuntime` | `@openplan/ai/effect` | — | — | not covered |
| `TranscriptionEvent` | `@openplan/ai/effect` | — | — | not covered |
| `TranscriptionModelSchema` | `@openplan/ai/effect` | — | — | not covered |
| `TranscriptionResponse` | `@openplan/ai/effect` | — | — | not covered |
| `TranscriptionSegment` | `@openplan/ai/effect` | — | — | not covered |
| `TranscriptionTimestamps` | `@openplan/ai/effect` | — | — | not covered |
| `TranscriptionWord` | `@openplan/ai/effect` | — | — | not covered |
| `TransportOperation` | `@openplan/ai/effect` | — | — | not covered |
| `TransportType` | `@openplan/ai/effect` | — | — | not covered |
| `Usage` | `@openplan/ai/effect` | — | — | not covered |
| `UserMessage` | `@openplan/ai/effect` | — | — | not covered |
| `VideoAspectRatio` | `@openplan/ai/effect` | — | — | not covered |
| `VideoEvent` | `@openplan/ai/effect` | — | — | not covered |
| `VideoModelSchema` | `@openplan/ai/effect` | — | — | not covered |
| `VideoResponse` | `@openplan/ai/effect` | — | — | not covered |
| `Test` | `@openplan/ai/testing` | — | [testing/test-llm](testing/test-llm.effect.ts) | Effect only |
| `TestAI` | `@openplan/ai/testing` | — | [testing/test-ai](testing/test-ai.effect.ts) | Effect only |
| `TestLLM` | `@openplan/ai/testing` | — | [testing/test-ai](testing/test-ai.effect.ts), [testing/test-llm](testing/test-llm.effect.ts) | Effect only |
| `compileRequest` | `@openplan/ai/testing` | — | [testing/test-ai](testing/test-ai.effect.ts) | Effect only |
| `complete` | `@openplan/ai/testing` | — | [testing/test-llm](testing/test-llm.effect.ts) | Effect only |
| `failAfter` | `@openplan/ai/testing` | — | [testing/test-llm](testing/test-llm.effect.ts) | Effect only |
| `hangAfter` | `@openplan/ai/testing` | — | [testing/test-llm](testing/test-llm.effect.ts) | Effect only |
| `layer` | `@openplan/ai/testing` | — | [testing/test-llm](testing/test-llm.effect.ts) | Effect only |
| `stop` | `@openplan/ai/testing` | — | [testing/test-llm](testing/test-llm.effect.ts) | Effect only |
| `text` | `@openplan/ai/testing` | — | [testing/test-ai](testing/test-ai.effect.ts), [testing/test-llm](testing/test-llm.effect.ts) | Effect only |
| `textWithUsage` | `@openplan/ai/testing` | — | [testing/test-llm](testing/test-llm.effect.ts) | Effect only |
| `toolCall` | `@openplan/ai/testing` | — | [testing/test-llm](testing/test-llm.effect.ts) | Effect only |
| `toolCalls` | `@openplan/ai/testing` | — | [testing/test-llm](testing/test-llm.effect.ts) | Effect only |
| `ChatCompletions` | `@openplan/ai/apis` | [providers/catalog](providers/catalog.ts), [providers/provider-make](providers/provider-make.ts) | [providers/catalog](providers/catalog.effect.ts), [providers/provider-make](providers/provider-make.effect.ts) | both |
| `CohereChat` | `@openplan/ai/apis` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `Converse` | `@openplan/ai/apis` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `Gemini` | `@openplan/ai/apis` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `Interactions` | `@openplan/ai/apis` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `Messages` | `@openplan/ai/apis` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `MistralChat` | `@openplan/ai/apis` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `OpenAIEmbeddings` | `@openplan/ai/apis` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `OpenAIImages` | `@openplan/ai/apis` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `Responses` | `@openplan/ai/apis` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `SystemOne` | `@openplan/ai/apis` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `Extraction` | `@openplan/ai/experimental` | — | — | not covered |
| `ExtractionResponse` | `@openplan/ai/experimental` | — | — | not covered |
| `Realtime` | `@openplan/ai/experimental` | — | — | not covered |
| `cloudflareWorkersAIExtractionModel` | `@openplan/ai/experimental` | — | — | not covered |
| `alibaba` | `@openplan/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `amazonBedrock` | `@openplan/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `anthropic` | `@openplan/ai/providers` | [providers/built-in](providers/built-in.ts), [tools/bash-agent](tools/bash-agent.ts) | [providers/built-in](providers/built-in.effect.ts), [tools/bash-agent](tools/bash-agent.effect.ts) | both |
| `anthropicCompatible` | `@openplan/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `assemblyai` | `@openplan/ai/providers` | [media/requests](media/requests.ts), [media/transcription-jobs](media/transcription-jobs.ts) | [media/requests](media/requests.effect.ts), [media/transcription-jobs](media/transcription-jobs.effect.ts) | both |
| `azure` | `@openplan/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `baseten` | `@openplan/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `byteplus` | `@openplan/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `cartesia` | `@openplan/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `cerebras` | `@openplan/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `cloudflareAIGateway` | `@openplan/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `cloudflareWorkersAI` | `@openplan/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `cohere` | `@openplan/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `deepgram` | `@openplan/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `deepinfra` | `@openplan/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `deepseek` | `@openplan/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `digitalocean` | `@openplan/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `elevenlabs` | `@openplan/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `fireworks` | `@openplan/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `google` | `@openplan/ai/providers` | [media/google-interactions-image](media/google-interactions-image.ts), [providers/built-in](providers/built-in.ts) | [media/google-interactions-image](media/google-interactions-image.effect.ts), [providers/built-in](providers/built-in.effect.ts) | both |
| `googleVertex` | `@openplan/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `groq` | `@openplan/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `meta` | `@openplan/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `minimax` | `@openplan/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `mistral` | `@openplan/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `moonshot` | `@openplan/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `openai` | `@openplan/ai/providers` | [basics/conversation](basics/conversation.ts), [basics/generate](basics/generate.ts), [basics/messages](basics/messages.ts) and 29 more | [basics/conversation](basics/conversation.effect.ts), [basics/generate](basics/generate.effect.ts), [basics/messages](basics/messages.effect.ts) and 30 more | both |
| `openaiCompatible` | `@openplan/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `openplan` | `@openplan/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `openrouter` | `@openplan/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `togetherai` | `@openplan/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `typesafeAI` | `@openplan/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `venice` | `@openplan/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `vercelAIGateway` | `@openplan/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `volcengine` | `@openplan/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `xai` | `@openplan/ai/providers` | [media/requests](media/requests.ts), [media/video-jobs](media/video-jobs.ts), [media/video-stream](media/video-stream.ts) and 1 more | [media/requests](media/requests.effect.ts), [media/video-jobs](media/video-jobs.effect.ts), [media/video-stream](media/video-stream.effect.ts) and 1 more | both |
| `zai` | `@openplan/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
| `zaiCodingPlan` | `@openplan/ai/providers` | [providers/catalog](providers/catalog.ts) | [providers/catalog](providers/catalog.effect.ts) | both |
<!-- /audit -->
<!-- prettier-ignore-end -->
