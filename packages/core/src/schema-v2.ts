import { z } from "zod";

import { ModelFamily } from "./family.js";
import {
  BenchmarkResult,
  DateString,
  JsonValue,
  ModelLink,
  ModelWeights,
} from "./schema.js";

export const ModelTypeV2Values = [
  "chat",
  "image",
  "video",
  "embedding",
  "reranking",
  "decision",
  "transcription",
  "speech",
  "realtime",
  "extraction",
  // Non-speech audio generation (music, sound effects); text-to-speech is `speech`.
  "audio",
] as const;

export const ModelTypeV2 = z.enum(ModelTypeV2Values);
export type ModelTypeV2 = z.infer<typeof ModelTypeV2>;

export const MediaModalityV2Values = [
  "text",
  "image",
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/heic",
  "image/heif",
  "image/svg+xml",
  "image/bmp",
  "image/tiff",
  "image/avif",
  "audio",
  "audio/wav",
  "audio/mpeg",
  "audio/mp3",
  "audio/ogg",
  "audio/flac",
  "audio/aac",
  "audio/mp4",
  "audio/webm",
  "video",
  "video/mp4",
  "video/webm",
  "video/quicktime",
  "video/mpeg",
  "video/x-msvideo",
  "application/pdf",
] as const;

// MIME types are a standard, open set, so any well-formed one is accepted
// alongside the listed values.
const MimeTypeV2 = z
  .string()
  .regex(/^(text|image|audio|video|application)\/[A-Za-z0-9.+-]+$/, "Must be a MIME type");

export const InputModalityV2Values = MediaModalityV2Values;
export const InputModalityV2 = z.union([z.enum(InputModalityV2Values), MimeTypeV2]);
export type InputModalityV2 = z.infer<typeof InputModalityV2>;

export const OutputModalityV2Values = [
  ...MediaModalityV2Values,
  "decision",
  "embedding",
  "reranking",
] as const;
export const OutputModalityV2 = z.union([z.enum(OutputModalityV2Values), MimeTypeV2]);
export type OutputModalityV2 = z.infer<typeof OutputModalityV2>;

export const ModalitiesV2 = z
  .object({
    input: z.array(InputModalityV2),
    output: z.array(OutputModalityV2),
  })
  .strict();

export type ModalitiesV2 = z.infer<typeof ModalitiesV2>;

export const ModelFamilyV2 = ModelFamily;
export type ModelFamilyV2 = z.infer<typeof ModelFamilyV2>;

export const ToolChoiceV2 = z.enum(["auto", "none", "required", "tool"]);
export type ToolChoiceV2 = z.infer<typeof ToolChoiceV2>;

// Input formats for custom (free-form) tools, whose input is plain text instead
// of JSON: `text` is unconstrained, `lark` and `regex` constrain it with a grammar.
export const ToolFreeformV2Values = [
  "text",
  "lark",
  "regex",
] as const;

export const ToolFreeformV2 = z.enum(ToolFreeformV2Values);
export type ToolFreeformV2 = z.infer<typeof ToolFreeformV2>;

// How a model takes tools. These depend on the API, so the v2 API publishes them
// on each API (`api[<protocol>].capabilities.tools`), not on the model.
// `freeform` lists the formats an API accepts for custom tools; leaving it out
// means the API has no free-form tools.
// Tool changes an API accepts mid-conversation, as a message in the history,
// without changing the leading tool list. `add` declares a tool not declared
// before, `remove` withdraws a declared tool, and `replace` declares a tool under
// a name declared before (a redefinition, or re-adding a removed tool).
export const ToolUpdateV2 = z.enum(["add", "remove", "replace"]);
export type ToolUpdateV2 = z.infer<typeof ToolUpdateV2>;

export const ToolDetailsV2 = z
  .object({
    strict: z.boolean().optional(),
    choice: z.array(ToolChoiceV2).optional(),
    search: z.boolean().optional(),
    freeform: z.array(ToolFreeformV2).optional(),
    updates: z.array(ToolUpdateV2).optional(),
    // The API lets the model keep working past a client tool call and takes the
    // call's result in a later request: OpenAI Responses `async: true` tools,
    // Anthropic Messages `tool_result.status: "running"` plus the wait tool.
    async: z.boolean().optional(),
  })
  .strict();

export type ToolDetailsV2 = z.infer<typeof ToolDetailsV2>;

// A file's top-level tool details hold on every API the model lists; an
// `[api.<protocol>]` table can replace any of them for that API. Files may leave
// `updates` out, which means none (callers fold every change into the leading
// tool list), and `async`, which means false.
export const AuthoredToolsSupportV2 = z.discriminatedUnion("supported", [
  z.object({ supported: z.literal(false) }).strict(),
  z.object({ supported: z.literal(true), ...ToolDetailsV2.shape }).strict(),
]);

export type AuthoredToolsSupportV2 = z.infer<typeof AuthoredToolsSupportV2>;

export const ToolsSupportV2 = z.object({ supported: z.boolean() }).strict();

export type ToolsSupportV2 = z.infer<typeof ToolsSupportV2>;

export const ReasoningEffortV2Values = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "default",
] as const;

export const ReasoningEffortV2 = z.enum(ReasoningEffortV2Values);
export type ReasoningEffortV2 = z.infer<typeof ReasoningEffortV2>;

export const ReasoningDefaultV2 = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("toggle"),
      value: z.boolean(),
    })
    .strict(),
  z
    .object({
      type: z.literal("effort"),
      value: ReasoningEffortV2,
    })
    .strict(),
  z
    .object({
      type: z.literal("budget"),
      value: z.number(),
    })
    .strict(),
]);

export type ReasoningDefaultV2 = z.infer<typeof ReasoningDefaultV2>;

export const ReasoningSupportV2 = z.discriminatedUnion("supported", [
  z
    .object({
      supported: z.literal(false),
    })
    .strict(),
  z
    .object({
      supported: z.literal(true),
      default: ReasoningDefaultV2.optional(),
      toggle: z.boolean().optional(),
      effort: z.array(ReasoningEffortV2).optional(),
      budget: z
        .object({
          min: z.number().optional(),
          max: z.number().optional(),
        })
        .strict()
        .optional(),
    })
    .strict(),
]);

export type ReasoningSupportV2 = z.infer<typeof ReasoningSupportV2>;

export type DurationUnitV2 = "ms" | "s" | "m" | "h" | "d";
export type DurationStringV2 = `${number}${DurationUnitV2}`;

export const DurationStringV2 = z
  .string()
  .regex(
    /^\d+(ms|s|m|h|d)$/,
    "Must be a duration like 5m, 30m, 1h, 24h",
  ) as z.ZodType<DurationStringV2>;

export const CacheTargetV2Values = [
  "tools",
  "system",
  "messages",
] as const;

export const CacheTargetV2 = z.enum(CacheTargetV2Values);
export type CacheTargetV2 = z.infer<typeof CacheTargetV2>;

export const ImplicitCacheV2 = z.union([
  z.literal(true),
  z
    .object({
      ttl: z.array(DurationStringV2).optional(),
      min_tokens: z.number().int().min(0).optional(),
    })
    .strict(),
]);

export type ImplicitCacheV2 = z.infer<typeof ImplicitCacheV2>;

export const ExplicitCacheV2 = z.union([
  z.literal(true),
  z
    .object({
      ttl: z.array(DurationStringV2).optional(),
      max_breakpoints: z.number().int().min(1).optional(),
      targets: z.array(CacheTargetV2).optional(),
      min_tokens: z.number().int().min(0).optional(),
    })
    .strict(),
]);

export type ExplicitCacheV2 = z.infer<typeof ExplicitCacheV2>;

export const CacheSupportV2 = z.union([
  z.literal(false),
  z
    .object({
      implicit: ImplicitCacheV2.optional(),
      explicit: ExplicitCacheV2.optional(),
    })
    .strict()
    .refine((cache) => cache.implicit !== undefined || cache.explicit !== undefined, {
      message: "List at least one cache kind (implicit or explicit), or set cache = false",
    }),
]);

export type CacheSupportV2 = z.infer<typeof CacheSupportV2>;

export const ServiceTierV2Values = [
  "flex",
  "priority",
  "fast",
  "ultrafast",
  "standby",
] as const;

export const ServiceTierV2 = z.enum(ServiceTierV2Values);
export type ServiceTierV2 = z.infer<typeof ServiceTierV2>;

// Files may leave `system_updates` / `effort_updates` out, which means false.
// The API always states them.
export const AuthoredCapabilitiesV2 = z
  .object({
    tools: AuthoredToolsSupportV2,
    reasoning: ReasoningSupportV2,
    cache: CacheSupportV2.optional(),
    structured_output: z.boolean().optional(),
    temperature: z.boolean().optional(),
    top_p: z.boolean().optional(),
    top_k: z.boolean().optional(),
    system_updates: z.boolean().optional(),
    effort_updates: z.boolean().optional(),
    store: z.boolean().optional(),
    stream_usage: z.boolean().optional(),
    prompt_cache_key: z.boolean().optional(),
    service_tier: z.array(ServiceTierV2).optional(),
    // The host's batch API (asynchronous requests, results later) serves the model. Its
    // price is `[[cost.multipliers]]` under `when = { batch = { equals = true } }`; the batch
    // API to call follows from the provider. Left out means it doesn't.
    batch: z.boolean().optional(),
  })
  .strict();

export const CapabilitiesV2 = AuthoredCapabilitiesV2.extend({
  tools: ToolsSupportV2,
  system_updates: z.boolean(),
  effort_updates: z.boolean(),
}).strict();

export type CapabilitiesV2 = z.infer<typeof CapabilitiesV2>;

export const ImageLimitV2 = z
  .object({
    max_per_message: z.number().min(0).optional(),
    max_per_request: z.number().min(0).optional(),
    max_bytes: z.number().min(0).optional(),
    min_width: z.number().min(0).optional(),
    min_height: z.number().min(0).optional(),
    max_width: z.number().min(0).optional(),
    max_height: z.number().min(0).optional(),
  })
  .strict();

export type ImageLimitV2 = z.infer<typeof ImageLimitV2>;

export const PdfLimitV2 = z
  .object({
    max_per_request: z.number().min(0).optional(),
    max_bytes: z.number().min(0).optional(),
    max_pages: z.number().min(0).optional(),
  })
  .strict();

export type PdfLimitV2 = z.infer<typeof PdfLimitV2>;

export const LimitV2 = z
  .object({
    context: z.number().min(0).optional(),
    input: z.number().min(0).optional(),
    output: z.number().min(0).optional(),
    request_bytes: z.number().min(0).optional(),
    image: ImageLimitV2.optional(),
    pdf: PdfLimitV2.optional(),
  })
  .strict();

export type LimitV2 = z.infer<typeof LimitV2>;

export const SdkV2 = z
  .object({
    aisdk: z.string().optional(),
    opencodeai: z.string().optional(),
  })
  .strict();

export type SdkV2 = z.infer<typeof SdkV2>;

export const ReasoningFieldV2Values = [
  "reasoning",
  "reasoning_content",
  "reasoning_text",
  "reasoning_details",
] as const;

export const ReasoningFieldV2 = z.enum(ReasoningFieldV2Values);
export type ReasoningFieldV2 = z.infer<typeof ReasoningFieldV2>;

export const MaxTokensFieldV2Values = [
  "max_completion_tokens",
  "max_tokens",
] as const;

export const MaxTokensFieldV2 = z.enum(MaxTokensFieldV2Values);
export type MaxTokensFieldV2 = z.infer<typeof MaxTokensFieldV2>;

export const CompatibilityV2 = z
  .object({
    reasoning_field: ReasoningFieldV2.optional(),
    // `chat-completions` only: the field that caps output tokens. Unset means OpenAI's current
    // `max_completion_tokens`; "max_tokens" marks hosts that only take the older field.
    max_tokens_field: MaxTokensFieldV2.optional(),
    // `systemone` only: where the host wants media (images, audio, video), named
    // after where it goes in the request body. "assets" (the default): TypeSafe's
    // `assets` map, referenced by name from `state`, with the
    // `TypeSafe-Danger-Zone-Images: true` header. "state": media items
    // (`image_url`, `input_audio`, `video_url`) inside a `state` list. "root": one
    // top-level list per media kind (`images`, `audio`, `videos`) next to `state`.
    media_input: z.enum(["assets", "state", "root"]).optional(),
  })
  .strict();

export type CompatibilityV2 = z.infer<typeof CompatibilityV2>;

export const CapabilitiesOverrideV2 = AuthoredCapabilitiesV2.partial();
export type CapabilitiesOverrideV2 = z.infer<typeof CapabilitiesOverrideV2>;

// API-only efforts never reach the model-wide v1 list or become a default.
const ApiReasoningV2 = z.discriminatedUnion("supported", [
  ReasoningSupportV2.options[0],
  ReasoningSupportV2.options[1].extend({
    effort: z.array(z.enum([...ReasoningEffortV2Values, "disabled"])).optional(),
  }),
]);

// Capabilities that hold on one API but not on others the model lists. The
// model's top-level capabilities apply to every API; a value here replaces the
// top-level one for that field on this API.
export const AuthoredApiCapabilitiesV2 = z
  .object({
    system_updates: z.boolean().optional(),
    effort_updates: z.boolean().optional(),
    reasoning: ApiReasoningV2.optional(),
    tools: ToolDetailsV2.optional(),
  })
  .strict();

export type AuthoredApiCapabilitiesV2 = z.infer<typeof AuthoredApiCapabilitiesV2>;

// `tools` is set on every API of a model that supports tools: the model's
// top-level tool details merged with the API table's, with `updates` and `async`
// always stated (`[]` when the API accepts no tool changes, `false` when it has no
// async tool calls).
export const ApiCapabilitiesV2 = AuthoredApiCapabilitiesV2.extend({
  tools: ToolDetailsV2.extend({ updates: z.array(ToolUpdateV2), async: z.boolean() }).strict().optional(),
}).strict();

export type ApiCapabilitiesV2 = z.infer<typeof ApiCapabilitiesV2>;

export const ApiBaseUrlV2 = z.union([
  z.string().url("Must be a valid URL"),
  z.string().regex(/^\$\{[A-Z0-9_]+\}/, "Must be a valid URL or env var template"),
]);

// The request path appended to `base_url`, set only where a host departs from
// its protocol's usual path: `systemone` normally posts to
// `{base_url}/systemone`, Inception's System One API is `{base_url}/decisions`.
export const ApiPathV2 = z.string().regex(/^\//, "Must start with /");

// An API's wire transport. Left out, it is the protocol's usual HTTP transport;
// Responses can also be served over its persistent WebSocket mode.
export const ApiTransportV2 = z.enum(["http", "websocket"]);
export type ApiTransportV2 = z.infer<typeof ApiTransportV2>;

export const ApiEntryV2 = z
  .object({
    base_url: ApiBaseUrlV2,
    path: ApiPathV2.optional(),
    transport: ApiTransportV2.optional(),
    sdk: SdkV2.optional(),
    compatibility: CompatibilityV2.optional(),
    capabilities: ApiCapabilitiesV2.optional(),
  })
  .strict();

export type ApiEntryV2 = z.infer<typeof ApiEntryV2>;

export const ApiProtocolV2Values = [
  "chat-completions",
  "responses",
  "messages",
  "converse",
  "generate-content",
  "interactions",
  "cohere-chat",
  "systemone",
  "decisions",
  // Gemini Decisions API: `POST /v1beta/decisions` (`input` content blocks, `questions` map).
  "gemini-decisions",
  "evaluate",
  "workers-ai-run",
  "images",
  "videos",
  "realtime",
  "live",
  // Google Live API: the `BidiGenerateContent` WebSocket.
  "bidi-generate-content",
  // Google Live Interactions API: `/v1beta/interactions/{id}:webrtc` (WebRTC) and `/v1beta/interactions/live` (WebSocket).
  "live-interactions",
  // Google Lyria RealTime: the `BidiGenerateMusic` WebSocket.
  "bidi-generate-music",
  "rerank",
  "speech",
  "transcriptions",
  "embeddings",
  "embed-content",
  // Vertex AI `publishers/google/models/{model}:predict` (`instances` in, `predictions` out).
  "predict",
  "contextualized-embeddings",
  // Amazon Bedrock InvokeModel: `POST /model/{modelId}/invoke` with the model's own request body.
  "invoke-model",
  // Amazon Bedrock StartAsyncInvoke: `POST /async-invoke` (`modelInput` in, results written to S3).
  "start-async-invoke",
  // Amazon Bedrock InvokeModelWithBidirectionalStream: `POST /model/{modelId}/invoke-with-bidirectional-stream` (HTTP/2 event stream).
  "invoke-model-with-bidirectional-stream",
  "fim",
  "moderations",
  "ocr",
] as const;

export const ApiProtocolV2 = z.enum(ApiProtocolV2Values);
export type ApiProtocolV2 = z.infer<typeof ApiProtocolV2>;

export const ApiV2 = z.record(ApiProtocolV2, ApiEntryV2);
export type ApiV2 = z.infer<typeof ApiV2>;

// Prices are USD per 1M for `token` and `character`, and per 1 unit otherwise.
export const CostUnitV2Values = [
  "token",
  "character",
  "image",
  "megapixel",
  "second",
  "minute",
] as const;

export const CostUnitV2 = z.enum(CostUnitV2Values);
export type CostUnitV2 = z.infer<typeof CostUnitV2>;

export const HolidayV2Values = ["CN", "US", "CA"] as const;

export const HolidayV2 = z.enum(HolidayV2Values);
export type HolidayV2 = z.infer<typeof HolidayV2>;

export const UtcDayV2Values = [
  "mon",
  "tue",
  "wed",
  "thu",
  "fri",
  "sat",
  "sun",
] as const;

export const UtcDayV2 = z.enum(UtcDayV2Values);
export type UtcDayV2 = z.infer<typeof UtcDayV2>;

export const SearchContextSizeV2Values = ["low", "medium", "high"] as const;

export const SearchContextSizeV2 = z.enum(SearchContextSizeV2Values);
export type SearchContextSizeV2 = z.infer<typeof SearchContextSizeV2>;

const PriceV2 = z.number().min(0, "Price cannot be negative");

const CostConditionValueV2 = z.union([z.string(), z.number(), z.boolean()]);

// Strings compare lexicographically, so ISO dates (`date`) and "HH:MM" times work.
const CostComparableV2 = z.union([z.number(), z.string()]);

// Exactly one operator per condition.
export const CostConditionV2 = z.union([
  z.object({ equals: CostConditionValueV2 }).strict(),
  z.object({ in: z.array(CostConditionValueV2) }).strict(),
  z.object({ gt: CostComparableV2 }).strict(),
  z.object({ gte: CostComparableV2 }).strict(),
  z.object({ lt: CostComparableV2 }).strict(),
  z.object({ lte: CostComparableV2 }).strict(),
  z.object({ min_items: z.number().int().min(0) }).strict(),
]);

export type CostConditionV2 = z.infer<typeof CostConditionV2>;

function choiceCondition<T extends z.ZodTypeAny>(value: T) {
  return z.union([
    z.object({ equals: value }).strict(),
    z.object({ in: z.array(value) }).strict(),
  ]);
}

export const CostConditionKeyV2Values = [
  "context",
  "duration",
  "megapixels",
  "input_images",
  "service_tier",
  "region",
  "date",
  "utc_days",
  "utc_hours",
  "holiday",
  "thinking",
  "resolution",
  "quality",
  "aspect_ratio",
  "generate_audio",
  "mode",
  "input_video",
  "fps",
  "steps",
  "search_context_size",
  "speaker_labels",
  "keyterms_prompt",
  "domain",
  "websocket",
  "style",
  "voice_control",
  "batch",
] as const;

export const CostConditionKeyV2 = z.enum(CostConditionKeyV2Values);
export type CostConditionKeyV2 = z.infer<typeof CostConditionKeyV2>;

const CostConditionsV2 = z
  .object({
    context: CostConditionV2,
    duration: CostConditionV2,
    megapixels: CostConditionV2,
    input_images: CostConditionV2,
    service_tier: choiceCondition(ServiceTierV2),
    region: CostConditionV2,
    date: CostConditionV2,
    utc_days: choiceCondition(UtcDayV2),
    utc_hours: CostConditionV2,
    holiday: choiceCondition(HolidayV2),
    thinking: CostConditionV2,
    resolution: CostConditionV2,
    quality: CostConditionV2,
    aspect_ratio: CostConditionV2,
    generate_audio: CostConditionV2,
    mode: CostConditionV2,
    input_video: CostConditionV2,
    fps: CostConditionV2,
    steps: CostConditionV2,
    search_context_size: choiceCondition(SearchContextSizeV2),
    speaker_labels: CostConditionV2,
    keyterms_prompt: CostConditionV2,
    domain: CostConditionV2,
    websocket: CostConditionV2,
    style: CostConditionV2,
    voice_control: CostConditionV2,
    // The request ran in the host's batch API (`capabilities.batch`).
    batch: z.object({ equals: z.boolean() }).strict(),
  } satisfies Record<(typeof CostConditionKeyV2Values)[number], z.ZodTypeAny>)
  .partial();

export type CostWhenV2 = z.infer<typeof CostConditionsV2> & {
  all?: CostWhenV2[];
  any?: CostWhenV2[];
  not?: CostWhenV2;
};

export const CostWhenV2: z.ZodType<CostWhenV2> = z.lazy(() =>
  CostConditionsV2.extend({
    all: z.array(CostWhenV2).optional(),
    any: z.array(CostWhenV2).optional(),
    not: CostWhenV2.optional(),
  }).strict(),
);

export const CachePricesV2 = z
  .object({
    read: PriceV2.optional(),
    write: z.union([PriceV2, z.record(DurationStringV2, PriceV2)]).optional(),
    storage: PriceV2.optional(),
  })
  .strict();

export type CachePricesV2 = z.infer<typeof CachePricesV2>;

export const CacheCostV2 = CachePricesV2.extend({
  explicit: CachePricesV2.optional(),
}).strict();

export type CacheCostV2 = z.infer<typeof CacheCostV2>;

const InputPricesV2 = z
  .object({
    price: PriceV2,
    cache: CacheCostV2.optional(),
  })
  .strict();

export const InputCostV2 = z
  .object({ unit: CostUnitV2.optional() })
  .extend(InputPricesV2.shape)
  .extend({
    overrides: z
      .array(
        z
          .object({ when: CostWhenV2 })
          .extend(InputPricesV2.partial().shape)
          .strict(),
      )
      .optional(),
  })
  .strict();

export type InputCostV2 = z.infer<typeof InputCostV2>;

const OutputPricesV2 = z
  .object({
    price: PriceV2,
    reasoning: PriceV2.optional(),
  })
  .strict();

export const OutputCostV2 = z
  .object({ unit: CostUnitV2.optional() })
  .extend(OutputPricesV2.shape)
  .extend({
    overrides: z
      .array(
        z
          .object({ when: CostWhenV2 })
          .extend(OutputPricesV2.partial().shape)
          .strict(),
      )
      .optional(),
  })
  .strict();

export type OutputCostV2 = z.infer<typeof OutputCostV2>;

export const ModalityCostV2 = z
  .object({
    input: InputCostV2.optional(),
    output: OutputCostV2.optional(),
  })
  .strict();

export type ModalityCostV2 = z.infer<typeof ModalityCostV2>;

const WebSearchPricesV2 = z
  .object({
    price: PriceV2,
  })
  .strict();

// USD per 1,000 web searches (or search requests, as the host bills them).
export const WebSearchCostV2 = WebSearchPricesV2.extend({
  overrides: z
    .array(
      z
        .object({ when: CostWhenV2 })
        .extend(WebSearchPricesV2.partial().shape)
        .strict(),
    )
    .optional(),
}).strict();

export type WebSearchCostV2 = z.infer<typeof WebSearchCostV2>;

// A plain number multiplies every price in the cost, `web_search` included; an object
// (e.g. `{ text = 2, audio = 2 }`) multiplies only the prices it names.
export type CostFactorV2 = number | { [key: string]: CostFactorV2 };

export const CostFactorV2: z.ZodType<CostFactorV2> = z.lazy(() =>
  z.union([
    z.number().min(0, "Factor cannot be negative"),
    z.record(CostFactorV2),
  ]),
);

export const CostMultiplierV2 = z
  .object({
    when: CostWhenV2,
    factor: CostFactorV2,
  })
  .strict();

export type CostMultiplierV2 = z.infer<typeof CostMultiplierV2>;

// Matching overrides merge field by field (nested objects included) in order, then
// every matching multiplier applies. Rules with unknown condition keys are skipped.
export const CostV2 = z
  .object({
    text: ModalityCostV2.optional(),
    image: ModalityCostV2.optional(),
    audio: ModalityCostV2.optional(),
    video: ModalityCostV2.optional(),
    web_search: WebSearchCostV2.optional(),
    multipliers: z.array(CostMultiplierV2).optional(),
  })
  .strict();

export type CostV2 = z.infer<typeof CostV2>;

export const ExperimentalModeV2 = z
  .object({
    // The service tier this mode runs on, when it differs from the mode name.
    service_tier: ServiceTierV2.optional(),
    cost: CostV2.optional(),
    capabilities: CapabilitiesOverrideV2.optional(),
    body: z.record(JsonValue).optional(),
    headers: z.record(z.string()).optional(),
  })
  .strict();

export type ExperimentalModeV2 = z.infer<typeof ExperimentalModeV2>;

export const ExperimentalV2 = z
  .object({
    modes: z.record(ExperimentalModeV2).optional(),
  })
  .catchall(JsonValue);

export type ExperimentalV2 = z.infer<typeof ExperimentalV2>;

export const ModelV2 = z
  .object({
    id: z.string(),
    canonical_id: z.string().optional(),
    type: ModelTypeV2,
    name: z.string().min(1, "Model name cannot be empty"),
    description: z.string().min(1, "Model description cannot be empty"),
    family: ModelFamilyV2.optional(),
    open_weights: z.boolean(),
    knowledge: DateString.optional(),
    release_date: DateString,
    last_updated: DateString,
    deprecation_date: DateString.optional(),
    status: z.enum(["alpha", "beta", "deprecated"]).optional(),
    modalities: ModalitiesV2,
    capabilities: CapabilitiesV2,
    limit: LimitV2.optional(),
    cost: CostV2.optional(),
    api: ApiV2,
    // The API we recommend for this model when the client supports it: the
    // file's `recommended_api`, else the first API. It's an opinion, not the
    // default; `api`'s order still says which API to fall back to.
    recommended_api: ApiProtocolV2,
    experimental: ExperimentalV2.optional(),
    metadata: z.record(JsonValue).optional(),
  })
  .strict();

export type ModelV2 = z.infer<typeof ModelV2>;

// Lab files only hold what is true of the model on every host. Everything else
// (reasoning controls, structured output, cache, service tiers…) is per provider.
export const LabCapabilitiesV2 = z
  .object({
    tools: AuthoredToolsSupportV2,
    reasoning: z.object({ supported: z.boolean() }).strict(),
    temperature: z.boolean(),
    top_p: z.boolean(),
    top_k: z.boolean(),
  })
  .strict();

export type LabCapabilitiesV2 = z.infer<typeof LabCapabilitiesV2>;

// Authored lab model file (`models/<lab>/<model>.toml`): provider-agnostic facts
// that hosts inherit through `base_model`.
export const LabModelV2 = z
  .object({
    // Published in the v2 API only; v1 output leaves the model out.
    v2_only: z.boolean().optional(),
    id: z.string(),
    type: ModelTypeV2.optional(),
    name: z.string().min(1, "Model name cannot be empty"),
    description: z.string().min(1, "Model description cannot be empty"),
    family: ModelFamilyV2.optional(),
    open_weights: z.boolean(),
    knowledge: DateString.optional(),
    release_date: DateString,
    last_updated: DateString.optional(),
    modalities: ModalitiesV2,
    capabilities: LabCapabilitiesV2,
    limit: LimitV2,
    license: z.string().min(1, "License cannot be empty").optional(),
    links: z.array(ModelLink).optional(),
    weights: z.array(ModelWeights).optional(),
    benchmarks: z.array(BenchmarkResult).optional(),
    metadata: z.record(JsonValue).optional(),
  })
  .strict();

export type LabModelV2 = z.infer<typeof LabModelV2>;

// Lab metadata file (`labs/<lab>/lab.toml`): facts about the lab itself, shown
// on the website's lab pages. Not part of the v1 or v2 API output.
export const LabMetadataV2 = z
  .object({
    name: z.string().min(1, "Lab name cannot be empty").optional(),
    description: z.string().min(1, "Lab description cannot be empty").optional(),
  })
  .strict()
  .refine((lab) => lab.name !== undefined || lab.description !== undefined, {
    message: "Lab metadata needs a name or a description",
  });

export type LabMetadataV2 = z.infer<typeof LabMetadataV2>;

// `sdk.opencodeai` (and provider.toml's `opencodeai`) is an `@opencode/ai` entry
// point: `@opencode/ai/providers/<path>` for a provider's chat, responses,
// messages, images, videos, decisions, transcriptions or speech model
// (`@opencode/ai/providers/openai/chat`, `@opencode/ai/providers/openrouter/images`;
// System One decision hosts without their own package use
// `@opencode/ai/providers/typesafe-ai/decisions`, and hosts of OpenAI's
// transcription or speech API without their own use
// `@opencode/ai/providers/openai-compatible/transcriptions` or `/speech`).
// `@opencode/ai/protocols/<name>` is still accepted, though no entry uses one.
// `"none"` (here or in `sdk.aisdk`) says no package
// supports the API: nothing is filled in and the v2 output has no such key.
export const OpencodePackageV2 = z.union([
  z.literal("none"),
  z
    .string()
    .regex(
      /^@opencode\/ai\/(providers|protocols)\/[a-z0-9-]+(\/[a-z0-9-]+)*$/,
      "Must be \"none\" or an @opencode/ai/providers/... or @opencode/ai/protocols/... entry point",
    ),
]);

// A provider model file's APIs. Its `[api.<protocol>]` tables are the model's
// complete list, in order, and replace the provider's default API. Anything a
// table leaves out comes from the provider: `base_url` from `api` (or the SDK's
// default URL), `sdk.aisdk` from `npm`, `sdk.opencodeai` from `opencodeai`.
// `"none"` stops a package from being filled in. v1 only gets the first table,
// and never its `path`.
export const AuthoredApiEntryV2 = z
  .object({
    // Kept for v1 compatibility only; v2 omits this API entry.
    v1_only: z.boolean().optional(),
    base_url: ApiBaseUrlV2.optional(),
    path: ApiPathV2.optional(),
    transport: ApiTransportV2.optional(),
    sdk: z
      .object({
        aisdk: z.string().min(1).optional(),
        opencodeai: OpencodePackageV2.optional(),
      })
      .strict()
      .optional(),
    compatibility: CompatibilityV2.pick({ reasoning_field: true, max_tokens_field: true })
      .strict()
      .extend({ media_input: CompatibilityV2.shape.media_input })
      .optional(),
    capabilities: AuthoredApiCapabilitiesV2.optional(),
    // Legacy, v1-only: the v1 `provider.shape` of a file that states its SDK's
    // default protocol (Responses on `@ai-sdk/openai`). It only keeps that
    // published v1 field unchanged; the v2 API never emits it.
    legacy_shape: z.enum(["responses", "completions"]).optional(),
    // Legacy, v1-only: v1's bare `interleaved: true`. The v2 API never emits it;
    // replaying reasoning is the default there.
    legacy_interleaved: z.literal(true).optional(),
  })
  .strict();

export type AuthoredApiEntryV2 = z.infer<typeof AuthoredApiEntryV2>;

// Compatibility fields that only mean something on one protocol.
const COMPATIBILITY_PROTOCOLS = {
  reasoning_field: "chat-completions",
  max_tokens_field: "chat-completions",
  media_input: "systemone",
} as const;

export const AuthoredApisV2 = z
  .record(ApiProtocolV2, AuthoredApiEntryV2)
  .superRefine((tables, ctx) => {
    for (const [protocol, table] of Object.entries(tables)) {
      for (const field of Object.keys(COMPATIBILITY_PROTOCOLS) as (keyof typeof COMPATIBILITY_PROTOCOLS)[]) {
        const allowed = COMPATIBILITY_PROTOCOLS[field];
        if (table.compatibility?.[field] === undefined || protocol === allowed) continue;
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [protocol, "compatibility", field],
          message: `compatibility.${field} is only allowed on [api.${allowed}], not [api.${protocol}]`,
        });
      }
      if (table.transport === undefined || protocol === "responses") continue;
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [protocol, "transport"],
        message: `transport is only allowed on [api.responses], not [api.${protocol}]`,
      });
    }
  });

// Authored provider model file (`providers/<provider>/models/<model>.toml`). With
// `base_model`, it holds only what differs from the lab file. Without it, it is a
// full definition.
export const AuthoredModelV2 = z
  .object({
    // Published in the v2 API only; v1 output leaves the model out.
    v2_only: z.boolean().optional(),
    // Published in the v1 API only; v2 output leaves the model out (e.g. legacy un-invokable IDs kept for v1 compatibility).
    v1_only: z.boolean().optional(),
    id: z.string(),
    base_model: z.string().min(1, "Base model cannot be empty").optional(),
    base_model_omit: z.array(z.string()).optional(),
    type: ModelTypeV2.optional(),
    name: z.string().min(1, "Model name cannot be empty").optional(),
    description: z.string().min(1, "Model description cannot be empty").optional(),
    family: ModelFamilyV2.optional(),
    open_weights: z.boolean().optional(),
    knowledge: DateString.optional(),
    release_date: DateString.optional(),
    last_updated: DateString.optional(),
    status: z.enum(["alpha", "beta", "deprecated"]).optional(),
    modalities: ModalitiesV2.optional(),
    capabilities: CapabilitiesOverrideV2.optional(),
    limit: LimitV2.optional(),
    cost: CostV2.optional(),
    api: AuthoredApisV2.optional(),
    // v2 only: the API we recommend when the client supports it. Must name one
    // of the file's own `[api.<protocol>]` tables; the v2 API publishes the
    // first one when it's left out.
    recommended_api: ApiProtocolV2.optional(),
    experimental: ExperimentalV2.optional(),
    metadata: z.record(JsonValue).optional(),
  })
  .strict()
  .superRefine((model, ctx) => {
    if (model.v1_only === true && model.v2_only === true)
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["v1_only"],
        message: "A model cannot set both v1_only and v2_only",
      });
    if (model.capabilities?.batch !== true && costConditions(model.cost).some(namesBatch))
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["capabilities", "batch"],
        message: "A batch price (a multiplier or override on `batch`) needs capabilities.batch = true",
      });
    if (
      model.recommended_api !== undefined &&
      model.api?.[model.recommended_api]?.v1_only === true &&
      model.v1_only !== true
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["recommended_api"],
        message: `recommended_api = "${model.recommended_api}" cannot reference a v1_only [api.${model.recommended_api}] table`,
      });
      return;
    }
    if (model.recommended_api === undefined || model.api?.[model.recommended_api] !== undefined) return;
    const tables = Object.keys(model.api ?? {});
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["recommended_api"],
      message:
        tables.length === 0
          ? `recommended_api = "${model.recommended_api}" needs an [api.${model.recommended_api}] table, but the model has no [api.*] tables`
          : `recommended_api = "${model.recommended_api}" must name one of the model's [api.*] tables: ${tables.join(", ")}`,
    });
  });

export type AuthoredModelV2 = z.infer<typeof AuthoredModelV2>;

/** Every condition in a cost: its multipliers' and every price override's. */
export function costConditions(cost: CostV2 | undefined): CostWhenV2[] {
  if (cost === undefined) return [];
  const sides = [cost.text, cost.image, cost.audio, cost.video].flatMap((modality) => [modality?.input, modality?.output]);
  return [
    ...(cost.multipliers ?? []).map((rule) => rule.when),
    ...[...sides, cost.web_search].flatMap((prices) => (prices?.overrides ?? []).map((override) => override.when)),
  ];
}

/** Whether a price condition names `batch`, at any depth of `all`, `any` and `not`. */
export function namesBatch(when: CostWhenV2): boolean {
  return (
    when.batch !== undefined ||
    (when.all ?? []).some(namesBatch) ||
    (when.any ?? []).some(namesBatch) ||
    (when.not !== undefined && namesBatch(when.not))
  );
}

export const ProviderV2 = z
  .object({
    id: z.string(),
    name: z.string().min(1, "Provider name cannot be empty"),
    doc: z
      .string()
      .min(
        1,
        "Please provide a link to the provider documentation where models are listed",
      ),
    env: z.array(z.string()),
    models: z.record(ModelV2),
  })
  .strict();

export type ProviderV2 = z.infer<typeof ProviderV2>;

export const ProviderIndexEntryV2 = z
  .object({
    id: z.string(),
    name: z.string().min(1, "Provider name cannot be empty"),
    doc: z
      .string()
      .min(
        1,
        "Please provide a link to the provider documentation where models are listed",
      ),
    env: z.array(z.string()),
    hash: z.string().regex(/^[0-9a-f]{16}$/, "Must be a 16-character lowercase hex SHA-256 prefix"),
    bytes: z.number().int().min(0),
    model_count: z.number().int().min(1),
    types: z.array(ModelTypeV2),
  })
  .strict();

export type ProviderIndexEntryV2 = z.infer<typeof ProviderIndexEntryV2>;

export const CatalogIndexV2 = z
  .object({
    version: z.literal(1),
    providers: z.record(ProviderIndexEntryV2),
  })
  .strict();

export type CatalogIndexV2 = z.infer<typeof CatalogIndexV2>;

// The schemas above are closed so `bun validate` catches typos. The API itself
// keeps growing (new keys, new values in these lists), so clients should read it
// as `PublishedProviderV2`: every list is open and every object may have more keys.
type IsUnion<T, U = T> = T extends unknown ? ([U] extends [T] ? false : true) : never;

export type Open<T> = [T] extends [string]
  ? true extends IsUnion<T>
    ? T | (string & {})
    : T
  : T extends readonly (infer U)[]
    ? Open<U>[]
    : T extends object
      ? { [K in keyof T]: Open<Exclude<T[K], undefined>> } & { [key: string]: unknown }
      : T;

export type PublishedProviderV2 = Open<ProviderV2>;
