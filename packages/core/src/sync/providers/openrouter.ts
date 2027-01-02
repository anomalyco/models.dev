import { z } from "zod";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { describeModel } from "../../describe.js";
import { inferKimiFamily, type ModelFamily, ModelFamilyValues } from "../../family.js";
import { readLabModel } from "../../translate.js";
import { namesBatch, type CostWhenV2 } from "../../schema-v2.js";
import { batchFactor, batchV2Set, withBatchMultiplier, withBatchVariants, type BatchPrice } from "../batch.js";
import type { ExistingModel, SyncProvider, SyncedFullModel, SyncedModel } from "../index.js";

// The bare endpoint lists text-output models only; decision models (output
// modality `decisions`) are returned only when requested explicitly.
// https://openrouter.ai/docs/guides/community/jev
const API_ENDPOINT = "https://openrouter.ai/api/v1/models?output_modalities=text,decisions";
// Speech, transcription, embedding, rerank, image and video models are listed only
// when requested by output modality. Image prices come from each model's Images API
// endpoints, video prices from the video models list.
// https://openrouter.ai/docs/api/api-reference/models/list-all-models-and-their-properties
const MEDIA_API_ENDPOINT = "https://openrouter.ai/api/v1/models?output_modalities=speech,transcription,embeddings,rerank,image,video";
// https://openrouter.ai/docs/api/api-reference/endpoints/list-all-endpoints-for-a-model
const MODEL_ENDPOINTS_URL = (id: string) => `https://openrouter.ai/api/v1/models/${id}/endpoints`;
// https://openrouter.ai/docs/guides/overview/multimodal/image-generation#per-endpoint-records
const IMAGE_ENDPOINTS_URL = (id: string) => `https://openrouter.ai/api/v1/images/models/${id}/endpoints`;
// https://openrouter.ai/docs/guides/overview/multimodal/video-generation#via-the-video-models-api
const VIDEO_MODELS_ENDPOINT = "https://openrouter.ai/api/v1/videos/models";
const MODELS_DIR = path.join(import.meta.dirname, "..", "..", "..", "..", "..", "models");
const OPENROUTER_MODELS_DIR = path.join(import.meta.dirname, "..", "..", "..", "..", "..", "providers", "openrouter", "models");
const modelMetadataByID = new Map<string, Record<string, unknown>>();
const modelMetadataFilesByProvider = new Map<string, Set<string>>();
let allModelMetadataIDs: string[] | undefined;

const CANONICAL_BASE_MODEL_OVERRIDES = {
  "bytedance/dola-seed-2.0-code": "bytedance-seed/seed-2.0-code",
  "openai/gpt-5.6-luna-pro": "openai/gpt-5.6-luna",
  "openai/gpt-5.6-sol-pro": "openai/gpt-5.6-sol",
  "openai/gpt-5.6-terra-pro": "openai/gpt-5.6-terra",
  "openai/gpt-6-astra-pro": "openai/gpt-6-astra",
  "openai/gpt-6-luna-pro": "openai/gpt-6-luna",
  "openai/gpt-6-sol-pro": "openai/gpt-6-sol",
  "openai/gpt-6.1-sol-pro": "openai/gpt-6.1-sol",
  "openai/gpt-6.1-terra-pro": "openai/gpt-6.1-terra",
  "openai/gpt-6.2-astra-pro": "openai/gpt-6.2-astra",
  "openai/gpt-6.2-sol-pro": "openai/gpt-6.2-sol",
  "meta/muse-ember": "meta/muse-ember-1.0",
  "meta/muse-wonder": "meta/muse-wonder-1.0",
  "anthropic/claude-opus-4.7-fast": "anthropic/claude-opus-4-7",
  "anthropic/claude-opus-4.8-fast": "anthropic/claude-opus-4-8",
  "typesafe/jev-1.13": "typesafe/jev-1.13.0",
  "levanto/sage2": "levanto/levanto-sage-2",
  "~typesafe/jev-latest": "typesafe/jev-latest",
  "tngtech/deepseek-r1t2-chimera": "tngtech/deepseek-tng-r1t2-chimera",
} as const;

const DECISION_DESCRIPTION = "Decision model for typed evaluation of shared state";

const OUTPUT_LIMIT_OVERRIDES: Record<string, number> = {
  "minimax/minimax-01": 40_000,
};

// OpenRouter fills max_completion_tokens with 90% of the context when a host publishes no
// output cap (943,718 of 1,048,576; 942,818 of GPT-4.1 Nano's 1,047,576, where OpenAI caps
// output at 32,768). It isn't a real limit, so the lab's output is used instead.
function isPlaceholderForContexts(output: number, contexts: ReadonlyArray<number | null | undefined>) {
  return contexts.some((context) => context !== null && context !== undefined && context > 0 && output === Math.floor((context * 9) / 10));
}

export function isPlaceholderOutputLimit(model: Pick<OpenRouterModel, "context_length" | "top_provider">) {
  const output = model.top_provider.max_completion_tokens;
  if (output === null) return false;
  return isPlaceholderForContexts(output, [model.context_length, model.top_provider.context_length]);
}

// OpenRouter's metadata is stale or omits controls that the upstream routes accept:
// - Mistral Large 4: `none` returns 400 "supported values: high, low, medium" and
//   `reasoning.enabled = false` is rejected the same way (live 2026-10-31).
// - GPT OSS Safeguard 20B: OpenRouter lists `{ mandatory: true }` with no efforts, while its
//   upstream Bedrock and Groq routes take Harmony `low|medium|high` effort
//   (https://huggingface.co/openai/gpt-oss-safeguard-20b,
//   https://docs.aws.amazon.com/bedrock/latest/userguide/model-parameters-openai.html,
//   https://console.groq.com/docs/model/openai/gpt-oss-safeguard-20b).
// - Gemini 2.5 Pro Preview: deprecated route retiring 2026-12-28 (endpoints empty on OpenRouter,
//   so `supports_max_tokens` is omitted), while Gemini 2.5 Pro uses `thinkingBudget` via
//   `reasoning.max_tokens` (https://openrouter.ai/docs/guides/best-practices/reasoning-tokens,
//   https://ai.google.dev/gemini-api/docs/models/gemini-2.5-pro).
// - Cohere Command A+: OpenRouter lists `{ mandatory: false }`, but its sole endpoint is Cohere
//   (`cohere/command-a-plus-05-2026`, https://openrouter.ai/api/v1/models/cohere/command-a-plus/endpoints)
//   and Cohere's POST /v2/chat rejects `thinking.type = "disabled"` with HTTP 400
//   ("thinking must be enabled for this model.", live 2026-12-27).
const REASONING_OVERRIDES: Record<string, NonNullable<OpenRouterModel["reasoning"]>> = {
  "cohere/command-a-plus": { mandatory: true },
  "mistralai/mistral-large-4-0": { mandatory: true, supported_efforts: ["high", "medium", "low"] },
  "openai/gpt-oss-safeguard-20b": { mandatory: true, supported_efforts: ["high", "medium", "low"] },
  "google/gemini-2.5-pro-preview": { mandatory: true, supports_max_tokens: true },
};

const CANONICAL_PROVIDER_PREFIXES = {
  alibaba: { provider: "alibaba", metadata: "alibaba" },
  amazon: { provider: "amazon-bedrock", metadata: "amazon" },
  anthropic: { provider: "anthropic", metadata: "anthropic" },
  baseten: { provider: "baseten", metadata: "baseten" },
  "bytedance-seed": { provider: "bytedance-seed", metadata: "bytedance-seed" },
  cohere: { provider: "cohere", metadata: "cohere" },
  deepseek: { provider: "deepseek", metadata: "deepseek" },
  google: { provider: "google", metadata: "google" },
  inclusionai: { provider: "inclusionai", metadata: "inclusionai" },
  juice: { provider: "magicpath", metadata: "magicpath" },
  langchain: { provider: "langchain", metadata: "langchain" },
  liquid: { provider: "liquid", metadata: "liquid" },
  meta: { provider: "llama", metadata: "meta" },
  "meta-llama": { provider: "llama", metadata: "meta" },
  microsoft: { provider: "microsoft", metadata: "microsoft" },
  minimax: { provider: "minimax", metadata: "minimax" },
  mistralai: { provider: "mistral", metadata: "mistral" },
  "nace-ai": { provider: "nace-ai", metadata: "nace-ai" },
  moonshot: { provider: "moonshotai", metadata: "moonshotai" },
  moonshotai: { provider: "moonshotai", metadata: "moonshotai" },
  openai: { provider: "openai", metadata: "openai" },
  nvidia: { provider: "nvidia", metadata: "nvidia" },
  "particle-ai": { provider: "particle-ai", metadata: "particle-ai" },
  qwen: { provider: "alibaba", metadata: "alibaba" },
  radixark: { provider: "radixark", metadata: "radixark" },
  ricursiveai: { provider: "ricursiveai", metadata: "ricursiveai" },
  sakana: { provider: "sakana", metadata: "sakana" },
  stepfun: { provider: "stepfun", metadata: "stepfun" },
  "stepfun-ai": { provider: "stepfun", metadata: "stepfun" },
  subquadratic: { provider: "subq", metadata: "subquadratic" },
  tencent: { provider: "tencent", metadata: "tencent" },
  thinkingmachines: { provider: "thinkingmachines", metadata: "thinkingmachines" },
  "x-ai": { provider: "xai", metadata: "xai" },
  xai: { provider: "xai", metadata: "xai" },
  spacexai: { provider: "xai", metadata: "xai" },
  xiaomi: { provider: "xiaomi", metadata: "xiaomi" },
  zai: { provider: "zai", metadata: "zhipuai" },
  "z-ai": { provider: "zai", metadata: "zhipuai" },
  "zai-org": { provider: "zai", metadata: "zhipuai" },
} as const;

/**
 * The first-party provider directory for a metadata lab id.
 *
 * `base_model` ids are spelled with the METADATA lab (`zhipuai/glm-4.7-flash`,
 * `meta/llama-...`) while a lab's own reasoning ladder lives under its
 * PROVIDER directory (`providers/zai`, `providers/llama`). The two coincide for
 * most labs and not for these, and a lookup that assumes they coincide fails
 * silently — the caller falls back to whatever it had, which for a relay means
 * publishing the host's enum as if it were the lab's.
 */
export function providerDirForMetadataLab(metadata: string): string {
  for (const entry of Object.values(CANONICAL_PROVIDER_PREFIXES)) {
    if (entry.metadata === metadata) return entry.provider;
  }
  return metadata;
}

/**
 * The OpenRouter model-directory prefixes that carry a metadata lab, in table
 * order — e.g. `alibaba` lives under both `alibaba/` and `qwen/` on OpenRouter,
 * and only the latter is populated.
 */
export function openrouterDirsForMetadataLab(metadata: string): string[] {
  const dirs: string[] = [];
  for (const [prefix, entry] of Object.entries(CANONICAL_PROVIDER_PREFIXES)) {
    if (entry.metadata === metadata) dirs.push(prefix);
  }
  return dirs.length > 0 ? dirs : [metadata];
}

const OpenRouterImageEndpoint = z.object({
  provider_slug: z.string().optional(),
  supported_parameters: z.record(z.object({ values: z.array(z.string()).optional() }).passthrough()).optional(),
  pricing: z.array(z.object({
    billable: z.string(),
    unit: z.string(),
    cost_usd: z.number(),
    variant: z.string().optional(),
  })),
});

export const OpenRouterImageEndpoints = z.object({
  endpoints: z.array(OpenRouterImageEndpoint),
});

export const OpenRouterModelEndpoints = z.object({
  data: z.object({ endpoints: z.array(z.unknown()) }),
});

const OpenRouterEndpointStatus = z.object({ status: z.number() });

const OpenRouterEndpoint = z.object({
  status: z.number(),
  context_length: z.number().nullable().optional(),
  max_completion_tokens: z.number().nullable().optional(),
});

const ENDPOINT_FETCH_CONCURRENCY = 8;

export const OpenRouterVideoModels = z.object({
  data: z.array(z.object({ id: z.string(), pricing_skus: z.record(z.string()).nullable().optional() }).passthrough()),
});

const OpenRouterModelFields = z.object({
  id: z.string(),
  name: z.string(),
  created: z.number(),
  hugging_face_id: z.string().nullable(),
  knowledge_cutoff: z.string().nullable(),
  context_length: z.number(),
  architecture: z.object({
    input_modalities: z.array(z.string()),
    output_modalities: z.array(z.string()),
  }),
  // Passthrough: catalogCost reports price keys it doesn't know.
  pricing: z.object({
    prompt: z.string(),
    completion: z.string(),
    // Per-token image and audio prices (audio is per second on TIME_BILLED_AUDIO models).
    image: z.string().optional(),
    image_token: z.string().optional(),
    audio: z.string().optional(),
    audio_output: z.string().optional(),
    internal_reasoning: z.string().optional(),
    input_cache_read: z.string().optional(),
    input_cache_write: z.string().optional(),
    input_cache_write_1h: z.string().optional(),
    image_output: z.string().optional(),
    web_search: z.string().optional(),
    request: z.string().optional(),
    overrides: z.array(z.object({
      min_prompt_tokens: z.number().optional(),
      prompt: z.string().optional(),
      completion: z.string().optional(),
      input_cache_read: z.string().optional(),
      input_cache_write: z.string().optional(),
      // Time-of-day windows, checked by parseTimeWindow.
      utc_days: z.unknown().optional(),
      utc_start: z.unknown().optional(),
      utc_end: z.unknown().optional(),
    }).passthrough()).optional(),
  }).passthrough(),
  top_provider: z.object({
    context_length: z.number().nullable(),
    max_completion_tokens: z.number().nullable(),
  }),
  supported_parameters: z.array(z.string()),
  // Present on rolling aliases (`~...`), naming the concrete model slug they currently route to.
  alias_target: z.object({ slug: z.string() }).passthrough().nullable().optional(),
  // The date OpenRouter retires the route. A dated route is deprecated; clearing the date clears a deprecated status while keeping other hand-set statuses (such as beta).
  expiration_date: z.string().nullable().optional(),
  // Images API endpoint records, attached by fetchModels for image models.
  image_endpoints: z.array(OpenRouterImageEndpoint).optional(),
  // Set by fetchModels when the model's endpoints page answers 404.
  image_endpoints_missing: z.boolean().optional(),
  // Set by fetchModels on rows only the list fetched without the API key has.
  public_only: z.boolean().optional(),
  // Set by fetchModels on a public-only chat model no shared endpoint serves (BYOK-only or restricted).
  no_endpoints: z.boolean().optional(),
  // Set by fetchModels on a priced chat model that takes no parameters but has a working endpoint.
  served_without_parameters: z.boolean().optional(),
  // Set by fetchModels when top_provider.max_completion_tokens is below the lab cap: the highest
  // effective max_completion_tokens across active (status 0) endpoints, capped at the lab output.
  endpoint_max_completion_tokens: z.number().optional(),
  // Video SKU prices from the video models list, attached by fetchModels for video models.
  video_pricing_skus: z.record(z.string()).optional(),
  reasoning: z
    .object({
      mandatory: z.boolean(),
      supported_efforts: z
        .array(z.enum(["max", "xhigh", "high", "medium", "low", "minimal", "none"]))
        .nullable()
        .optional(),
      supports_max_tokens: z.boolean().optional(),
    })
    .passthrough()
    .optional(),
});

export const OpenRouterModel = OpenRouterModelFields.extend({
  // The model's `<id>:batch` variant, attached by parseModels.
  batch_variant: OpenRouterModelFields.optional(),
  // Set by parseModels on a `:batch` variant whose base model the catalog doesn't list.
  batch_without_base: z.boolean().optional(),
});

export const OpenRouterResponse = z.object({
  data: z.array(OpenRouterModel),
}).passthrough();

export type OpenRouterModel = z.infer<typeof OpenRouterModel>;

export async function fetchOpenRouterModels(modelsDir = OPENROUTER_MODELS_DIR) {
    const headers = process.env.OPENROUTER_API_KEY
      ? { Authorization: `Bearer ${process.env.OPENROUTER_API_KEY}` }
      : undefined;
    const get = async (url: string, auth = true) => {
      const response = await fetch(url, auth ? { headers } : undefined);
      if (!response.ok) {
        throw new Error(`OpenRouter request failed: ${response.status} ${response.statusText}`);
      }
      return response.json();
    };
    // With a key, OpenRouter applies the account's provider and data-policy settings and leaves
    // models out of the lists (2026-12-02: 689 of 728, missing the MiniMax media models and most
    // `:batch` variants). Rows the keyed list has are used as they are; the rest come from the
    // list fetched without the key.
    const list = async (url: string) => {
      const keyed = OpenRouterResponse.parse(await get(url));
      if (headers === undefined) return keyed;
      const ids = new Set(keyed.data.map((model) => model.id));
      const hidden = OpenRouterResponse.parse(await get(url, false)).data.filter((model) => !ids.has(model.id));
      for (const model of hidden) model.public_only = true;
      return { ...keyed, data: [...keyed.data, ...hidden] };
    };
    const [text, media, videos] = await Promise.all([
      list(API_ENDPOINT),
      list(MEDIA_API_ENDPOINT),
      get(VIDEO_MODELS_ENDPOINT).then((raw) => OpenRouterVideoModels.parse(raw)),
    ]);
    const ids = new Set(text.data.map((model) => model.id));
    // Models that also output text (Gemini image models, routers) come from the text list.
    const extra = media.data.filter((model) => !ids.has(model.id) && mediaType(model) !== undefined);
    const skus = new Map(videos.data.map((model) => [model.id, model.pricing_skus ?? undefined]));
    for (const model of extra) {
      if (mediaType(model) === "video") model.video_pricing_skus = skus.get(model.id);
    }
    // Chat models that also generate video (Gemini Omni) are priced per second in the video catalog.
    for (const model of text.data) {
      if (model.architecture.output_modalities.includes("video")) model.video_pricing_skus = skus.get(model.id);
    }
    // The list without a key also shows chat models no shared endpoint serves, such as BYOK-only
    // routes (openai/gpt-5.2-chat: "the Azure endpoint is BYOK-only"). Their endpoints page lists
    // none. Rolling aliases (`~`) and routers (`openrouter/*`, and others priced -1) have no
    // endpoints of their own.
    const checkable = (model: OpenRouterModel) =>
      !model.id.startsWith("~") && !model.id.startsWith("openrouter/") && !model.id.endsWith(":batch") && !isUnavailable(model);
    const endpointCount = async (id: string) => {
      const response = await fetch(MODEL_ENDPOINTS_URL(id));
      // Restricted or unserved models can answer 404 instead of an empty endpoints list
      // (e.g. openai/gpt-5.6-cyber on 2026-12-21); controls below still fail if every route 404s.
      if (response.status === 404) return 0;
      if (!response.ok) {
        throw new Error(`OpenRouter request failed: ${response.status} ${response.statusText}`);
      }
      return OpenRouterModelEndpoints.parse(await response.json()).data.endpoints.length;
    };
    // With a key, only public-only rows can be unserved (keyed rows are served). Without a key,
    // check any candidate that has no local file yet so an unkeyed run never creates restricted
    // or BYOK-only models that list zero shared endpoints.
    const unchecked = text.data.filter((model) =>
      checkable(model) && (headers !== undefined ? model.public_only : !existsSync(path.join(modelsDir, `${model.id}.toml`))),
    );
    await Promise.all(unchecked.map(async (model) => {
      if (await endpointCount(model.id) === 0) model.no_endpoints = true;
    }));
    const unserved = unchecked.filter((model) => model.no_endpoints).length;
    // The checked set can be all unserved models (2026-12-04: Claude Mythos and GPT-5.6 Cyber,
    // restricted to approved accounts, and BYOK-only GPT-5.2 Chat), so its share proves nothing.
    // Models outside it (keyed rows, or existing catalog files when unkeyed) are served; if none
    // of them list endpoints either, the endpoints API changed.
    if (unserved > 0 && unserved === unchecked.length) {
      const uncheckedIDs = new Set(unchecked.map((model) => model.id));
      const controls = text.data.filter((model) => !uncheckedIDs.has(model.id) && checkable(model)).slice(0, 3);
      const served = await Promise.all(controls.map((model) => endpointCount(model.id)));
      if (!served.some((count) => count > 0)) {
        throw new Error(
          `OpenRouter listed no endpoints for ${unserved} of ${unchecked.length} ${headers !== undefined ? "public-only" : "new"} models, nor for ${controls.length} served control models`,
        );
      }
    }
    // An empty parameter list usually marks a degraded stub (see isUnavailable), but some served
    // models take no parameters at all: juice/juice-1, a design model priced $4/$22 with one Juice
    // endpoint (https://openrouter.ai/api/v1/models/juice/juice-1/endpoints, 2026-12-16). A priced
    // one with an endpoint in status 0 is a real model. EndpointStatus is one of 0, -1, -2, -3, -5,
    // -10 (https://openrouter.ai/openapi.json): 0 is the only non-negative value and what every
    // served endpoint reports.
    const parameterless = text.data.filter((model) =>
      !model.id.startsWith("~") && !model.id.startsWith("openrouter/") && !model.id.endsWith(":batch")
      && model.supported_parameters.length === 0 && !isDecisionModel(model) && !model.no_endpoints
      && Number(model.pricing.prompt) >= 0 && Number(model.pricing.completion) >= 0
      && Number(model.pricing.prompt) + Number(model.pricing.completion) > 0
    );
    // A missing (404) or unreadable endpoints page leaves the model treated as unavailable, as before;
    // other HTTP failures fail the fetch, like the image endpoints below.
    await Promise.all(parameterless.map(async (model) => {
      const response = await fetch(MODEL_ENDPOINTS_URL(model.id), model.public_only ? undefined : { headers });
      if (response.status === 404) return;
      if (!response.ok) throw new Error(`OpenRouter request failed: ${response.status} ${response.statusText}`);
      const parsed = OpenRouterModelEndpoints.safeParse(await response.json().catch(() => undefined));
      if (parsed.data?.data.endpoints.some((endpoint) => OpenRouterEndpointStatus.safeParse(endpoint).data?.status === 0)) {
        model.served_without_parameters = true;
      }
    }));
    // top_provider tracks whichever single upstream endpoint is currently ranked #1, so a
    // transient lower-capped host can pull max_completion_tokens far below what other active
    // endpoints serve (https://openrouter.ai/docs/guides/routing/provider-selection). When a
    // model's non-placeholder top_provider cap is below its lab output, check /endpoints once
    // per target slug and take the highest effective cap across active (status 0) endpoints.
    const belowLabBySlug = new Map<string, Array<{ model: OpenRouterModel; labOutput: number }>>();
    for (const model of text.data) {
      if (model.id.startsWith("openrouter/") || model.id.endsWith(":batch") || model.no_endpoints || isUnavailable(model)) continue;
      if (isDecisionModel(model) || OUTPUT_LIMIT_OVERRIDES[model.id] !== undefined) continue;
      const topOutput = model.top_provider.max_completion_tokens;
      if (topOutput === null || isPlaceholderOutputLimit(model)) continue;
      const canonical = localBaseModel(model.id, modelsDir) ?? resolveCanonicalBaseModel(model.id);
      const labOutput = labOutputLimit(resolveOutputCanonical(model, canonical, modelsDir), model.context_length);
      if (labOutput === undefined || topOutput >= labOutput) continue;
      const slug = endpointSlugFor(model);
      if (slug === undefined) continue;
      const entries = belowLabBySlug.get(slug);
      if (entries === undefined) belowLabBySlug.set(slug, [{ model, labOutput }]);
      else entries.push({ model, labOutput });
    }
    const belowLabSlugs = [...belowLabBySlug.entries()];
    let nextSlug = 0;
    await Promise.all(Array.from({ length: Math.min(ENDPOINT_FETCH_CONCURRENCY, belowLabSlugs.length) }, async () => {
      while (nextSlug < belowLabSlugs.length) {
        const [slug, entries] = belowLabSlugs[nextSlug++]!;
        const publicOnly = entries.some((entry) => entry.model.public_only);
        const response = await fetch(MODEL_ENDPOINTS_URL(slug), publicOnly ? undefined : { headers });
        if (response.status === 404) continue;
        if (!response.ok) throw new Error(`OpenRouter request failed: ${response.status} ${response.statusText}`);
        const endpoints = OpenRouterModelEndpoints.parse(await response.json()).data.endpoints;
        for (const { model, labOutput } of entries) {
          const resolved = activeEndpointOutputLimit(endpoints, model.context_length, labOutput);
          if (resolved !== undefined) model.endpoint_max_completion_tokens = resolved;
        }
      }
    }));
    const images = extra.filter((model) => mediaType(model) === "image");
    await Promise.all(images.map(async (model) => {
      // Some listed image models (openrouter/auto, a few :free variants) have no endpoints page and answer 404.
      const response = await fetch(IMAGE_ENDPOINTS_URL(model.id), model.public_only ? undefined : { headers });
      if (response.status === 404) {
        model.image_endpoints_missing = true;
        return;
      }
      if (!response.ok) throw new Error(`OpenRouter request failed: ${response.status} ${response.statusText}`);
      model.image_endpoints = OpenRouterImageEndpoints.parse(await response.json()).endpoints;
    }));
    const missing = images.filter((model) => model.image_endpoints_missing).length;
    // A few 404s are models without a page; most of them means the endpoints API moved.
    if (missing >= 5 && missing * 2 >= images.length) {
      throw new Error(`OpenRouter image endpoints answered 404 for ${missing} of ${images.length} image models`);
    }
    return { data: [...text.data, ...extra] };
}

export const openrouter = {
  id: "openrouter",
  name: "OpenRouter",
  modelsDir: "providers/openrouter/models",
  authoritativeHeaders: true,
  fetchModels: () => fetchOpenRouterModels(),
  parseModels(raw) {
    return withBatchVariants(OpenRouterResponse.parse(raw).data.map(withStableBasePrice), ":batch");
  },
  sourceNotices(models) {
    const ids = new Set(models.map((model) => model.id));
    return [
      ...models
        .filter((model) => model.batch_without_base)
        .map((model) => `${model.id}: batch variant without its base model in the catalog, so no batch price`),
      // Media models' batch notices; translateModel can't return notices for v2 files.
      ...models.flatMap((model) => {
        const type = mediaType(model);
        if (type === undefined || model.batch_variant === undefined || isUnavailableMedia(model)) return [];
        if (type !== "embedding" && type !== "transcription") return [`${model.batch_variant.id}: batch prices of ${type} models aren't synced`];
        return openRouterMediaBatch(model, type).notices ?? [];
      }),
      ...models
        .filter((model) => !isUnavailableMedia(model))
        .flatMap((model) => videoSkuNotices(model.id, model.video_pricing_skus)),
      ...[...TIME_BILLED_AUDIO]
        .filter((id) => !ids.has(id))
        .map((id) => `${id}: listed in TIME_BILLED_AUDIO but no longer in the OpenRouter catalog`),
      ...models
        .flatMap((model) => [model, ...model.batch_variant === undefined ? [] : [model.batch_variant]])
        .filter((model) => model.public_only)
        .map((model) => `${model.id}: found only without the API key (hidden by the account's settings)`),
      ...models
        .filter((model) => model.no_endpoints)
        .map((model) => `${model.id}: no shared endpoint serves it (BYOK-only or restricted access), so it's skipped`),
      ...models
        .filter((model) => model.image_endpoints_missing)
        .map((model) => `${model.id}: no Images API endpoints page (404), so no image price`),
    ];
  },
  // Reported as skipped: routing aliases of free routes and unavailable chat routes, which get no new file.
  sourceID(model) {
    return isFreeRoutingAlias(model) || (mediaType(model) === undefined && isUnavailable(model)) ? model.id : undefined;
  },
  skippedNotice(ids) {
    return ids.map((id) => id.startsWith("~") && id.endsWith(":free")
      ? `${id}: routing alias of a free route, so no new file is created`
      : `${id}: listed as unavailable (a -1 price, or no parameters and no working endpoint), so no new file is created`);
  },
  // A media model with no lab file gets a missing-model issue instead of a standalone file.
  missingModelID(model) {
    return needsMediaLabFile(model) ? model.id : undefined;
  },
  translateModel(model, context) {
    if (model.batch_without_base || model.no_endpoints) return undefined;
    const type = mediaType(model);
    if (type !== undefined) {
      const current = context.v2?.(model.id);
      const existingHeader = context.header?.(model.id);
      if (isUnavailableMedia(model)) {
        return current === undefined
          ? undefined
          : { id: model.id, v2: current, ...(existingHeader === undefined ? {} : { header: existingHeader }) };
      }
      if (current === undefined && needsMediaLabFile(model)) return undefined;
      const v2 = withMediaBatch(model, type, buildOpenRouterMediaModel(model, type, current), current);
      return {
        id: model.id,
        v2,
        header: openRouterHeader(existingHeader, deprecationHeader(model) + MEDIA_HEADERS[type], model.expiration_date),
        // The sync writes batch support from the catalog's batch variant, so a new file without one inherits none.
        unsupported: isPlainObject(v2.capabilities) && v2.capabilities.batch === true ? undefined : ["capabilities.batch"],
      };
    }
    if (isFreeRoutingAlias(model) && context.existing(model.id) === undefined) return undefined;
    // OpenRouter serves deprecated/unavailable routes as degraded stubs:
    // negative pricing (`"-1"`) and an empty `supported_parameters` array. Syncing
    // those would wrongly flip `reasoning`/`tool_call`/`structured_output` to false
    // and strip `reasoning_options`. Leave the authored file untouched instead, and
    // skip the model entirely when we have nothing to preserve.
    // A stub of a parametered model can keep a status-0 endpoint, so a parameterless route never
    // downgrades a file that has tools, reasoning, structured output or temperature on.
    const current = context.existing(model.id);
    const downgrades = model.served_without_parameters === true
      && [current?.tool_call, current?.reasoning, current?.structured_output, current?.temperature].includes(true);
    if (isUnavailable(model) || downgrades) {
      const authored = context.authored(model.id);
      const existingHeader = context.header?.(model.id);
      return authored === undefined
        ? undefined
        : { id: model.id, model: authored as SyncedModel, ...(existingHeader === undefined ? {} : { header: existingHeader }) };
    }
    const built = buildOpenRouterModel(model, context.existing(model.id), undefined, { clampOutputToLab: true });
    // Factoring compares v1 modality kinds, which collapse all image formats.
    // Keep a real v2 host-format override when the catalog still lists those kinds.
    // A file only now gaining its base_model has the old standalone list, which the lab's replaces.
    const formats = context.v2?.(model.id)?.modalities;
    const authored = formats === undefined ? undefined : context.authored(model.id);
    if (
      "base_model" in built && typeof built.base_model === "string"
      && authored?.base_model !== undefined
      && built.modalities === undefined && authored?.modalities !== undefined
      && sameInheritedValue(authored.modalities, {
        input: modalities(model.architecture.input_modalities, ["text"]),
        output: modalities(model.architecture.output_modalities, ["text"]),
      })
    ) {
      const base = rawLabModel(built.base_model);
      if (base !== undefined && !sameInheritedValue(formats, base.modalities)) {
        built.modalities = authored.modalities;
      }
    }
    // The decision model's first API (systemone) names its own AI SDK package,
    // which v1 reads as the model's provider npm.
    const translated = isDecisionModel(model)
      ? { ...built, provider: { npm: DECISION_APIS.systemone.sdk.aisdk } }
      : built;
    // Without a catalog price the file's cost is kept as is.
    const catalog = price(model.pricing.prompt) === undefined || price(model.pricing.completion) === undefined
      ? undefined
      : catalogV2Set(model, context.v2?.(model.id));
    const api = isDecisionModel(model)
      ? withSystemOneMediaInput(structuredClone(DECISION_APIS), model.architecture.input_modalities.includes("image"))
      : "base_model" in built && typeof built.base_model === "string" && rawLabModel(built.base_model)?.type === "image"
        ? structuredClone(IMAGE_CHAT_APIS)
        : isTextOnly(model)
          ? withTextApis
          : undefined;
    // Without a catalog price there is nothing to scale, so the file's batch support is kept too.
    const batch = catalog === undefined ? undefined : openRouterBatch(model, context.v2?.(model.id));
    const v2Set = {
      ...catalog?.v2Set,
      ...(api === undefined ? {} : { api }),
      "capabilities.tools": (current: unknown) =>
        toolChoice(model.supported_parameters.includes("tool_choice"), "base_model" in built ? labToolChoice(built.base_model) : undefined, current),
      ...batch?.v2Set,
    };
    const hasToggle = translated.reasoning_options?.some((option) => option.type === "toggle") ?? false;
    const generatedHeader = (hasToggle ? TOGGLE_HEADER_BLOCK : "") + deprecationHeader(model);
    return {
      id: model.id,
      model: translated,
      header: openRouterHeader(context.header?.(model.id), generatedHeader, model.expiration_date, hasToggle),
      v2Set,
      // A new file doesn't inherit batch support the catalog doesn't list.
      unsupported: batch !== undefined && batch.factor === undefined ? ["capabilities.batch"] : undefined,
      notices: catalog === undefined ? undefined : [...catalog.notices, ...batch?.notices ?? []],
    };
  },
} satisfies SyncProvider<OpenRouterModel>;

// A model that lists `tool_choice` takes every documented value ("auto", "none",
// "required" and a named function), narrowed to the base model's own `choice`
// when its lab file sets one. A choice equal to the lab's is inherited, not restated.
// https://openrouter.ai/docs/api-reference/parameters#tool-choice
function toolChoice(listed: boolean, labChoice: unknown[] | undefined, current: unknown) {
  const { choice: _choice, ...rest } = isPlainObject(current) ? current : {};
  const choice = ["auto", "none", "required", "tool"].filter((value) => labChoice?.includes(value) ?? true);
  if (!listed || rest.supported === false || sameChoice(choice, labChoice)) return Object.keys(rest).length > 0 ? rest : undefined;
  return { ...rest, supported: true, choice };
}

function sameChoice(choice: string[], labChoice: unknown[] | undefined) {
  return labChoice !== undefined && choice.length === labChoice.length && choice.every((value) => labChoice.includes(value));
}

// The `tools.choice` a lab file sets for the model on every host.
function labToolChoice(modelID: string) {
  const capabilities = rawLabModel(modelID)?.capabilities;
  const tools = isPlainObject(capabilities) ? capabilities.tools : undefined;
  return isPlainObject(tools) && Array.isArray(tools.choice) ? tools.choice : undefined;
}

// A `~` router that always redirects to a family's latest model, on its free route
// (`~recursive/flint-latest:free`). Existing files still update.
function isFreeRoutingAlias(model: OpenRouterModel) {
  return model.id.startsWith("~") && model.id.endsWith(":free");
}

// A listed media model whose lab file doesn't exist yet, so a new file couldn't use base_model.
function needsMediaLabFile(model: OpenRouterModel) {
  if (mediaType(model) === undefined || isUnavailableMedia(model) || model.batch_without_base) return false;
  const base = resolveMediaBaseModel(model.id);
  return base === undefined || rawLabModel(base) === undefined;
}

function isUnavailable(model: OpenRouterModel) {
  return (
    // Decision models take no sampling or tool parameters, so an empty list is normal for them.
    (model.supported_parameters.length === 0 && !isDecisionModel(model) && !model.served_without_parameters) ||
    Number(model.pricing.prompt) < 0 ||
    Number(model.pricing.completion) < 0
  );
}

function openRouterStatus<T extends string>(model: OpenRouterModel, current: T | undefined) {
  if (model.expiration_date) return "deprecated";
  // OpenRouter explicitly sends `expiration_date: null` when a route is not deprecated.
  // Callers sharing buildOpenRouterModel (e.g. Workers AI) omit the field (`undefined`)
  // and manage curated statuses on their own lifecycle rules.
  if (model.expiration_date === null && current === "deprecated") return undefined;
  return current;
}

const TOGGLE_HEADER_BLOCK = "# Toggle: reasoning.enabled = true|false\n# https://openrouter.ai/docs/guides/best-practices/reasoning-tokens\n";
const DEPRECATION_HEADER_PATTERN = /^# Deprecated: GET \/api\/v1\/models lists expiration_date [^\n]*\n?/gm;

function deprecationHeader(model: Pick<OpenRouterModel, "expiration_date">) {
  return model.expiration_date ? `# Deprecated: GET /api/v1/models lists expiration_date ${model.expiration_date}\n` : "";
}

function openRouterHeader(
  existing: string | undefined,
  generated: string,
  expirationDate: string | null | undefined,
  hasToggle?: boolean,
) {
  if (!existing) return generated || undefined;
  let next = expirationDate
    ? existing.replace(DEPRECATION_HEADER_PATTERN, deprecationHeader({ expiration_date: expirationDate }))
    : existing.replace(DEPRECATION_HEADER_PATTERN, "");
  if (hasToggle === false) {
    next = next.replace(TOGGLE_HEADER_BLOCK, "");
  }
  return next || undefined;
}

function isDecisionModel(model: OpenRouterModel) {
  return model.architecture.output_modalities.includes("decisions");
}

// Decision models answer POST /api/v1/systemone, which OpenCode's openrouter/decisions
// entry and @ai-sdk/typesafe-ai's decisionModel (with
// this baseURL) call. POST /api/alpha/decisions takes the same System One body,
// so it isn't listed separately.
// https://openrouter.ai/docs/api/api-reference/systemone/submit-a-system-one-request
// https://openrouter.ai/docs/api/api-reference/alphadecisions/submit-a-decisions-request
const DECISION_APIS = {
  systemone: { sdk: { aisdk: "@ai-sdk/typesafe-ai", opencodeai: "@opencode/ai/providers/openrouter/decisions" } },
};
// OpenRouter and NanoGPT read System One images as chat-style `image_url` items in a
// `state` list (OpenRouter ignores TypeSafe's `assets`). Sets `media_input = "state"` on every
// `systemone` table of a model that takes images, and removes it otherwise.
// https://openrouter.ai/docs/guides/community/multimodal-decisions
// https://docs.nano-gpt.com/api-reference/endpoint/decisions
export function withSystemOneMediaInput(api: unknown, images: boolean) {
  if (!isPlainObject(api)) return api;
  return Object.fromEntries(
    Object.entries(api).map(([protocol, table]) => {
      if (protocol !== "systemone" || !isPlainObject(table)) return [protocol, table];
      const { compatibility: current, ...rest } = table;
      const compatibility = { ...(isPlainObject(current) ? current : {}) };
      if (images) compatibility.media_input = "state";
      else delete compatibility.media_input;
      return [protocol, Object.keys(compatibility).length > 0 ? { ...rest, compatibility } : rest];
    }),
  );
}

// Chat models whose lab is an image model are also served by the /images router
// (https://openrouter.ai/api/v1/images/models), which answers OpenAI's format.
const IMAGE_CHAT_APIS = {
  "chat-completions": {},
  images: { sdk: { opencodeai: "@opencode/ai/providers/openrouter/images" } },
};
// Text models are also served on POST /api/v1/responses (OpenAI Responses format, stateless) and
// POST /api/v1/messages (Anthropic Messages format), which take any OpenRouter model ID. The catalog
// has no per-model endpoint list. Models that also output images or audio stay on Chat Completions.
// https://openrouter.ai/docs/api/reference/responses/overview
// https://openrouter.ai/docs/api/api-reference/anthropic-messages/create-a-message
// https://openrouter.ai/docs/cookbook/coding-agents/claude-code-integration ("Some picker entries route
// to non-Anthropic providers")
const TEXT_APIS = {
  responses: { sdk: { aisdk: "@ai-sdk/openai", opencodeai: "@opencode/ai/providers/openai-compatible/responses" } },
  messages: { sdk: { aisdk: "@ai-sdk/anthropic", opencodeai: "@opencode/ai/providers/anthropic-compatible" } },
};

function isTextOnly(model: OpenRouterModel) {
  const output = model.architecture.output_modalities;
  return output.length === 1 && output[0] === "text";
}

// The file's API tables with Responses and Messages after them. The first table stays as it is
// (v1 reads it), or is the provider's default Chat Completions API when the file has none.
// Hand-authored per-API `capabilities` on Responses and Messages are kept.
export function withTextApis(current: unknown) {
  const tables = isPlainObject(current) ? current : {};
  const first = Object.keys(tables)[0] ?? "chat-completions";
  const extra = Object.fromEntries(
    Object.entries(structuredClone(TEXT_APIS)).map(([key, table]) => {
      const own = tables[key];
      const capabilities = isPlainObject(own) ? own.capabilities : undefined;
      return [key, capabilities === undefined ? table : { ...table, capabilities }];
    }),
  );
  return { [first]: tables[first] ?? {}, ...tables, ...extra };
}

// ---------------------------------------------------------------------------
// Speech, transcription, embedding, rerank and image models (v2-only files)
// ---------------------------------------------------------------------------

type MediaType = "speech" | "transcription" | "embedding" | "reranking" | "image" | "video";

const MEDIA_TYPES: Record<string, MediaType> = {
  speech: "speech",
  transcription: "transcription",
  embeddings: "embedding",
  rerank: "reranking",
  image: "image",
  video: "video",
};

const BASE_URL = "https://openrouter.ai/api/v1";

// Each type has its own OpenRouter endpoint. Speech and transcription follow
// OpenAI's audio API ("compatible with the OpenAI SDK"), and the OpenRouter AI
// SDK provider implements embeddings. Rerank takes and returns Cohere's rerank
// shape, so @ai-sdk/cohere works against it. Images also answer OpenAI's
// /images/generations, so OpenCode uses its OpenAI-compatible provider for
// speech and transcription (providers/openai-compatible/speech and
// /transcriptions), and its OpenRouter provider for
// images, embeddings and video (providers/openrouter/videos, added in
// anomalyco/opencode#63681); it has none for rerank.
// https://openrouter.ai/docs/api/api-reference/tts/create-speech (POST /audio/speech)
// https://openrouter.ai/docs/api/api-reference/stt/create-transcription (POST /audio/transcriptions)
// https://openrouter.ai/docs/api/api-reference/embeddings/submit-an-embedding-request (POST /embeddings)
// https://openrouter.ai/docs/api/api-reference/rerank/submit-a-rerank-request (POST /rerank)
// https://openrouter.ai/docs/guides/overview/multimodal/image-generation (POST /images; the OpenRouter
// AI SDK provider's imageModel)
// https://openrouter.ai/docs/guides/overview/multimodal/video-generation (POST /videos; the OpenRouter
// AI SDK provider's videoModel)
const MEDIA_APIS: Record<MediaType, { protocol: string; aisdk: string; opencodeai: string }> = {
  speech: { protocol: "speech", aisdk: "@ai-sdk/openai", opencodeai: "@opencode/ai/providers/openai-compatible/speech" },
  transcription: {
    protocol: "transcriptions",
    aisdk: "@ai-sdk/openai",
    opencodeai: "@opencode/ai/providers/openai-compatible/transcriptions",
  },
  embedding: { protocol: "embeddings", aisdk: "@openrouter/ai-sdk-provider", opencodeai: "@opencode/ai/providers/openrouter/embeddings" },
  reranking: { protocol: "rerank", aisdk: "@ai-sdk/cohere", opencodeai: "none" },
  image: { protocol: "images", aisdk: "@openrouter/ai-sdk-provider", opencodeai: "@opencode/ai/providers/openrouter/images" },
  video: { protocol: "videos", aisdk: "@openrouter/ai-sdk-provider", opencodeai: "@opencode/ai/providers/openrouter/videos" },
};

const MEDIA_HEADERS: Record<MediaType, string> = {
  speech: [
    "# Synced from https://openrouter.ai/api/v1/models?output_modalities=speech",
    "# Output: response_format mp3 (audio/mpeg) or pcm (audio/pcm). Priced per input character, or",
    "# per second of output audio when only pricing.completion is set, or per token when both are.",
    "# https://openrouter.ai/docs/guides/overview/multimodal/tts",
  ].join("\n"),
  transcription: [
    "# Synced from https://openrouter.ai/api/v1/models?output_modalities=transcription",
    "# Input: wav, mp3, flac, m4a, ogg, webm, aac (\"varies by provider\"). Priced per second of input",
    "# audio, or per token when pricing.completion is set.",
    "# https://openrouter.ai/docs/guides/overview/multimodal/stt",
  ].join("\n"),
  embedding: [
    "# Synced from https://openrouter.ai/api/v1/models?output_modalities=embeddings (prices per token)",
    "# https://openrouter.ai/docs/api/api-reference/embeddings/submit-an-embedding-request",
  ].join("\n"),
  reranking: [
    "# Synced from https://openrouter.ai/api/v1/models?output_modalities=rerank",
    "# No [cost]: the models API reports \"0\" for priced rerank models (the model pages show per-search",
    "# and per-token prices), so only free routes get a price.",
    "# https://openrouter.ai/docs/api/api-reference/rerank/submit-a-rerank-request",
  ].join("\n"),
  image: [
    "# Synced from https://openrouter.ai/api/v1/models?output_modalities=image. Prices are the Images API",
    "# endpoint pricing lines (/api/v1/images/models/{id}/endpoints): per image, per megapixel or per token.",
    "# Resolution and quality tiers are overrides on the first line; a request that omits them is billed at",
    "# the provider's default tier. Opt-in surcharge lines (style references, moodboards, high thinking) are",
    "# left out: the plain line prices a request without them. No [cost] when a price has no CostV2 form",
    "# (per-request or font fees, unlisted or per-job pricing).",
    "# https://openrouter.ai/docs/guides/overview/multimodal/image-generation",
  ].join("\n"),  video: [
    "# Synced from https://openrouter.ai/api/v1/models?output_modalities=video. Prices are the pricing_skus of",
    "# https://openrouter.ai/api/v1/videos/models: per second of output (cents_per_* / 100, duration_seconds_* and",
    "# video_output_seconds_* in USD) or per video token (video_tokens_*). SKU qualifiers are overrides on the plain or",
    "# first SKU: resolution, quality, generate_audio (true by default for models with audio), mode (text-to-video,",
    "# image-to-video, reference-to-video) and input_video. Seconds of input video (input_video_seconds_* and",
    "# video_input_seconds, USD) are [cost.video.input], tiered by output resolution. SKUs with no CostV2 form",
    "# (an HDR tier) are left out. No [cost] when a minimum charge per generation or a long-video rate applies,",
    "# or no SKU can be read (per megapixel-second).",
    "# https://openrouter.ai/docs/guides/overview/multimodal/video-generation",
  ].join("\n"),
};

// MIME types per OpenRouter's docs.
// https://openrouter.ai/docs/guides/overview/multimodal/tts (Output Formats)
// https://openrouter.ai/docs/guides/overview/multimodal/stt (Supported Audio Formats)
// https://openrouter.ai/docs/guides/overview/multimodal/image-understanding (png, jpeg, webp, gif)
// https://openrouter.ai/docs/guides/overview/multimodal/videos (mp4, mpeg, mov, webm)
const SPEECH_OUTPUT = ["audio/mpeg", "audio/pcm"];
const AUDIO_INPUT = ["audio/wav", "audio/mpeg", "audio/flac", "audio/mp4", "audio/ogg", "audio/webm", "audio/aac"];
const MIME_INPUT: Record<string, string[]> = {
  text: ["text"],
  image: ["image/png", "image/jpeg", "image/webp", "image/gif"],
  audio: AUDIO_INPUT,
  video: ["video/mp4", "video/mpeg", "video/quicktime", "video/webm"],
  file: ["application/pdf"],
};

const MEDIA_DESCRIPTIONS: Record<MediaType, string> = {
  speech: "Text-to-speech model",
  transcription: "Speech-to-text model",
  embedding: "Text embedding model",
  reranking: "Reranking model",
  image: "Image generation model",
  video: "Video generation model",
};

// OpenRouter IDs whose lab file has another name. Matching otherwise compares
// slugs without punctuation inside the lab directory (eleven-flash-v2.5 ↔ eleven_flash_v2_5).
const MEDIA_BASE_MODEL_OVERRIDES: Record<string, string> = {
  "cohere/rerank-4-fast": "cohere/rerank-v4.0-fast",
  "cohere/rerank-4-pro": "cohere/rerank-v4.0-pro",
  "cohere/rerank-5-fast": "cohere/rerank-v5.0-fast",
  "cohere/rerank-5-pro": "cohere/rerank-v5.0-pro",
  "cohere/embed-5-fast": "cohere/embed-v5.0-fast",
  "cohere/embed-5-pro": "cohere/embed-v5.0-pro",
  "cohere/embed-v4": "cohere/embed-v4.0",
  "cohere/transcribe-2": "cohere/cohere-transcribe-2.0",
  "cohere/transcribe-2-nano": "cohere/cohere-transcribe-2.0-nano",
  "fish-audio/s2.1-pro-free:free": "fish-audio/s2.1-pro",
  "mistralai/mistral-embed-2312": "mistral/mistral-embed",
  "mistralai/voxtral-small-24b-2507-stt": "mistral/voxtral-small-24b-2507",
  // OpenRouter serves it as "mistralai/voxtral-mini-transcribe-2602" (endpoints API):
  // Voxtral Mini Transcribe 2, API ID voxtral-mini-2602.
  "mistralai/voxtral-mini-transcribe": "mistral/voxtral-mini-2602",
  // xAI's only TTS model, and its STT slug: grok-voice-transcribe-1.0 reached end
  // of life on 2026-10-02 and is served by 2.0 (https://docs.x.ai/developers/release-notes).
  "x-ai/grok-voice-tts-1.0": "xai/grok-tts",
  "x-ai/grok-stt-1.0": "xai/grok-voice-transcribe-2.0",
  // Krea serves Krea 3 on OpenRouter as K3 Edit (https://www.krea.ai/blog/introducing-krea-3).
  "krea/k3-edit": "krea/krea-3",
  "meta/muse-image": "meta/muse-image-1.0",
  "meta/muse-image-2": "meta/muse-image-2.0",
  "meta/muse-video-2": "meta/muse-video-2.0",
  "qwen/qwen-image-3": "alibaba/qwen-image-3.0",
  "qwen/qwen-image-3-pro": "alibaba/qwen-image-3.0-pro",
  // Video models whose lab file uses the lab's API name.
  "alibaba/wan-3.0": "alibaba/wan3.0-video",
  "alibaba/wan-3.0-prime": "alibaba/wan3.0-video-prime",
  "minimax/hailuo-3": "minimax/MiniMax-H3",
  "minimax/hailuo-3-max": "minimax/MiniMax-H3-Max",
  "minimax/hailuo-2.3": "minimax/MiniMax-Hailuo-2.3",
  // Veo 3.1 on Vertex AI; the lab files carry the Gemini API model names.
  "google/veo-3.1": "google/veo-3.1-generate-preview",
  "google/veo-3.1-fast": "google/veo-3.1-fast-generate-preview",
  "google/veo-3.1-lite": "google/veo-3.1-lite-generate-preview",
};

// OpenRouter prefixes of media labs that the chat prefix table doesn't cover. Kept separate so chat
// models under these prefixes don't start resolving to new labs.
const MEDIA_LAB_PREFIXES: Record<string, string> = {
  bytedance: "bytedance-seed",
  kwaivgi: "kuaishou",
  // OpenRouter lists Voyage AI models under MongoDB ("VoyageAI by MongoDB: voyage-4").
  mongodb: "voyageai",
  resembleai: "resemble-ai",
};

// Transcription models whose pricing.prompt is per audio hour, not per second.
// Their OpenRouter pages bill "Audio Hours" ("$0.36/hour", "$0.10/hour"), matching
// Microsoft's prices ("$0.10 per hour" for MAI-Transcribe-2):
// https://openrouter.ai/microsoft/mai-transcribe-1.5
// https://openrouter.ai/microsoft/mai-transcribe-2
// https://openrouter.ai/microsoft/mai-transcribe-2.5 ("$0.10/hour", "$0.10 per hour of audio" at https://microsoft.ai/news/mai-transcribe-2-5/)
// https://techcommunity.microsoft.com/blog/azure-ai-foundry-blog/mai-transcribe-2-highest-quality-transcription-at-the-fastest-speed-and-lowest-c/4550972
const HOURLY_TRANSCRIPTION = new Set([
  "microsoft/mai-transcribe-1.5",
  "microsoft/mai-transcribe-2",
  "microsoft/mai-transcribe-2.5",
]);

// https://openrouter.ai/docs/guides/overview/multimodal/image-generation (output_format)
const IMAGE_OUTPUT: Record<string, string> = {
  png: "image/png",
  jpeg: "image/jpeg",
  webp: "image/webp",
  svg: "image/svg+xml",
};

// Labs whose OpenRouter price lines are a floor: "Pricing is dynamic: cost is finalized per job at
// completion based on billable processing, so it scales with reasoning effort, resolution, and editing
// complexity" (https://openrouter.ai/sourceful/riverflow-v2.5-fast). A 1K Riverflow V2.5 Fast image
// listed at $0.019 was billed $0.0318 (2026-10-20).
const PER_JOB_IMAGE_PRICING = new Set(["sourceful"]);

// Pricing variants that aren't a resolution or quality tier. Seedream 5.0 Pro lists a plain line and
// `high_resolution`: a 1K request was billed the plain $0.045 and a 2K request $0.09 (2026-10-20).
// Seedream 5.5 lists the same pair: 1K and 1.5K requests were billed the plain $0.02 and a 2K request
// $0.035 (2026-11-30).
const IMAGE_VARIANT_CONDITIONS: Record<string, Record<string, Record<string, unknown>>> = {
  "bytedance-seed/seedream-5-0-pro": { high_resolution: { resolution: { equals: "2K" } } },
  "bytedance-seed/seedream-5-5": { high_resolution: { resolution: { equals: "2K" } } },
};

// Variants that price an opt-in request option on top of the plain line: Krea's style references and
// moodboards (passthrough `image_style_references` / `moodboards`) and K3 Edit's high-thinking fee.
// They have no CostV2 condition, so they are left out and the plain line stays the price of a request
// without them. https://openrouter.ai/krea/krea-2-medium, https://openrouter.ai/krea/k3-edit
const IMAGE_SURCHARGE_VARIANTS = new Set(["style_references", "moodboards", "high_thinking_surcharge"]);

// Model-specific pricing variants unreachable through OpenRouter's exposed image request parameters.
// Seedream 5.5 lists `ultra_high_resolution` ($0.079) on /api/v1/images/models/bytedance-seed/seedream-5-5/endpoints,
// but its `supported_parameters.resolution` enum only exposes ["1K", "1.5K", "2K"] (no 4K preset or `size` param;
// BytePlus docs list 1K/1.5K/2K presets plus custom pixel sizes up to 2880x2880:
// https://docs.byteplus.com/docs/en/modelark/seedream-5-5.md). Leaving it out preserves the reachable 1K/1.5K/2K prices.
const IMAGE_IGNORED_VARIANTS: Record<string, Set<string>> = {
  "bytedance-seed/seedream-5-5": new Set(["ultra_high_resolution"]),
};

const IMAGE_BILLABLES: Record<string, ["text" | "image", "input" | "output"]> = {
  input_text: ["text", "input"],
  input_image: ["image", "input"],
  output_image: ["image", "output"],
};

const IMAGE_UNITS = new Set(["token", "image", "megapixel"]);

// OpenRouter's `resolution` request values spell tiers with a capital K (1K, 1.5K, 2K, 4K); pixel
// heights (768, 720p) stay as they are.
function requestResolution(value: string) {
  return value.endsWith("k") ? `${value.slice(0, -1)}K` : value;
}

// One modality price: per 1M tokens (no unit) or per unit, with its overrides when there are any.
function unitPrice(unit: string, price: number, overrides: Array<{ when: Record<string, unknown>; price: number }>) {
  return {
    ...(unit === "token" ? {} : { unit }),
    price,
    ...(overrides.length > 0 ? { overrides } : {}),
  };
}

// A tier variant as request conditions: `1k`/`1.5k`/`768` are the `resolution` values (1K, 1.5K, 768),
// and `<quality>_<resolution>` adds `quality`.
// https://openrouter.ai/docs/guides/overview/multimodal/image-generation#request-parameters
export function imageVariantCondition(modelID: string, variant: string): Record<string, unknown> | undefined {
  const special = IMAGE_VARIANT_CONDITIONS[modelID]?.[variant];
  if (special !== undefined) return special;
  const resolution = (value: string) =>
    /^\d+(\.\d+)?k$/.test(value) || /^\d+$/.test(value) ? requestResolution(value) : undefined;
  const tier = resolution(variant);
  if (tier !== undefined) return { resolution: { equals: tier } };
  const match = /^(low|medium|high)_(.+)$/.exec(variant);
  const qualityTier = match === null ? undefined : resolution(match[2]!);
  if (match === null || qualityTier === undefined) return undefined;
  return { quality: { equals: match[1] }, resolution: { equals: qualityTier } };
}

// Image prices from the Images API endpoint records. Every line must map to a CostV2 price, or the
// model gets no cost rather than a partial one.
export function imageCost(model: OpenRouterModel) {
  if (PER_JOB_IMAGE_PRICING.has(model.id.split("/")[0]!)) return undefined;
  const endpoints = (model.image_endpoints ?? []).filter((endpoint) => endpoint.pricing.length > 0);
  const lines = endpoints[0]?.pricing;
  if (lines === undefined) return undefined;
  // Several hosts with different prices can't be one price.
  if (endpoints.some((endpoint) => JSON.stringify(endpoint.pricing) !== JSON.stringify(lines))) return undefined;

  const groups = new Map<string, typeof lines>();
  for (const line of lines) {
    if (
      line.variant !== undefined
      && (IMAGE_SURCHARGE_VARIANTS.has(line.variant) || IMAGE_IGNORED_VARIANTS[model.id]?.has(line.variant))
    ) continue;
    groups.set(line.billable, [...(groups.get(line.billable) ?? []), line]);
  }
  const cost: Record<string, Record<string, unknown>> = {};
  for (const billable of Object.keys(IMAGE_BILLABLES)) {
    const group = groups.get(billable);
    if (group === undefined) continue;
    groups.delete(billable);
    const unit = group[0]!.unit;
    if (!IMAGE_UNITS.has(unit) || group.some((line) => line.unit !== unit)) return undefined;
    const value = (usd: number) => unit === "token" ? price(String(usd))! : roundPrice(usd);
    const base = group.find((line) => line.variant === undefined) ?? group[0]!;
    const overrides = [];
    for (const line of group) {
      if (line === base || value(line.cost_usd) === value(base.cost_usd)) continue;
      const when = line.variant === undefined ? undefined : imageVariantCondition(model.id, line.variant);
      if (when === undefined) return undefined;
      overrides.push({ when, price: value(line.cost_usd) });
    }
    const [modality, direction] = IMAGE_BILLABLES[billable]!;
    cost[modality] = {
      ...cost[modality],
      [direction]: unitPrice(unit, value(base.cost_usd), overrides),
    };
  }
  // Reference, font or per-request fees have no CostV2 price.
  return groups.size === 0 ? cost : undefined;
}

type VideoSku = { target: "output" | "input" | "image"; unit: "second" | "token" | "image"; price: number; when: Record<string, string | boolean> };

const VIDEO_RESOLUTION = "(360p|480p|720p|768p|1080p|2k|4k)";
const VIDEO_MODES: Record<string, string> = {
  text_to_video_: "text-to-video",
  image_to_video_: "image-to-video",
  reference_: "reference-to-video",
};

function videoResolution(value: string | undefined) {
  return value === undefined ? undefined : requestResolution(value);
}

function videoWhen(entries: Record<string, string | boolean | undefined>) {
  return Object.fromEntries(Object.entries(entries).filter(([, value]) => value !== undefined)) as Record<string, string | boolean>;
}

// One video SKU as a price and its request conditions, or undefined when it has no CostV2 form
// (minimum_cents_per_generation, cents_per_megapixel_second_*) or an unknown name.
export function parseVideoSku(name: string, value: string): VideoSku | undefined {
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount < 0) return undefined;
  const cents = roundPrice(amount / 100);
  if (name === "cents_per_image_input") return { target: "image", unit: "image", price: cents, when: {} };
  if (name === "reference_images" || name === "reference_input_images") {
    return { target: "image", unit: "image", price: roundPrice(amount), when: {} };
  }
  // FLUX 3.1 Video adds a quality tier (low, high) and reference-to-video SKUs:
  // cents_per_second_output_low_720p, cents_per_second_reference_high_4k.
  let match = new RegExp(
    `^cents_per_(?:second_(output|reference)|video_output_second)(?:_(low|high))?(?:_${VIDEO_RESOLUTION})?$`,
  ).exec(name);
  if (match !== null) {
    return {
      target: "output",
      unit: "second",
      price: cents,
      when: videoWhen({
        quality: match[2],
        resolution: videoResolution(match[3]),
        mode: match[1] === "reference" ? "reference-to-video" : undefined,
      }),
    };
  }
  // Seconds of input video (editing, extension, reference clips), tiered by the output resolution.
  // Muse Video 2 names it video_input_seconds.
  match = new RegExp(`^(?:input_video|video_input)_seconds(?:_${VIDEO_RESOLUTION})?$`).exec(name);
  if (match !== null) {
    return { target: "input", unit: "second", price: roundPrice(amount), when: videoWhen({ resolution: videoResolution(match[1]) }) };
  }
  match = new RegExp(`^cents_per_second_video_continuation(?:_${VIDEO_RESOLUTION})?$`).exec(name);
  if (match !== null) {
    return {
      target: "output",
      unit: "second",
      price: cents,
      when: videoWhen({ resolution: videoResolution(match[1]), input_video: true }),
    };
  }
  // USD per second of output video (Muse Video 2: video_output_seconds_720p).
  match = new RegExp(`^video_output_seconds(?:_${VIDEO_RESOLUTION})?$`).exec(name);
  if (match !== null) {
    return { target: "output", unit: "second", price: roundPrice(amount), when: videoWhen({ resolution: videoResolution(match[1]) }) };
  }
  match = new RegExp(`^(text_to_video_|image_to_video_|reference_)?duration_seconds(?:_(with|without)_audio)?(?:_${VIDEO_RESOLUTION})?$`).exec(name);
  if (match !== null) {
    return {
      target: "output",
      unit: "second",
      price: roundPrice(amount),
      when: videoWhen({
        resolution: videoResolution(match[3]),
        generate_audio: match[2] === undefined ? undefined : match[2] === "with",
        mode: match[1] === undefined ? undefined : VIDEO_MODES[match[1]],
      }),
    };
  }
  match = new RegExp(`^video_tokens(?:_${VIDEO_RESOLUTION})?(?:_(with_video_input|without_audio))?$`).exec(name);
  if (match !== null) {
    return {
      target: "output",
      unit: "token",
      price: price(value)!,
      when: videoWhen({
        resolution: videoResolution(match[1]),
        input_video: match[2] === "with_video_input" ? true : undefined,
        generate_audio: match[2] === "without_audio" ? false : undefined,
      }),
    };
  }
  return undefined;
}

// Flat fees on every generation (a minimum charge, a per-scene fee) change what any request costs,
// and long_* SKUs are rates for longer videos (HeyGen Video: a higher rate past 15 seconds, per
// https://ai-gateway.vercel.sh/v1/models) whose threshold OpenRouter doesn't publish. A long_<x>
// SKU is allowed only when its base SKU <x> is present, readable, and priced identically; otherwise
// the model gets no video price.
const VIDEO_NO_PRICE_SKU = /^minimum_|_fee$/;

function matchesBaseVideoSku(skus: Record<string, string>, name: string, value: string): boolean {
  const baseName = name.slice("long_".length);
  const base = skus[baseName];
  if (base === undefined || parseVideoSku(baseName, base) === undefined) return false;
  if (value.trim() === "" || base.trim() === "") return false;
  const amount = Number(value);
  return Number.isFinite(amount) && amount >= 0 && amount === Number(base);
}

// The model's SKUs with a CostV2 form, and the names of the others, left out of the price
// (duration_seconds_4k_hdr: an opt-in HDR tier with no request condition). Undefined when a flat fee or a
// differing/unpaired long-video rate rules out any price.
export function readVideoSkus(skus: Record<string, string>) {
  const parsed: VideoSku[] = [];
  const skipped: string[] = [];
  for (const [name, value] of Object.entries(skus)) {
    const sku = parseVideoSku(name, value);
    if (sku !== undefined) parsed.push(sku);
    else if (name.startsWith("long_")) {
      if (!matchesBaseVideoSku(skus, name, value)) return undefined;
    } else if (VIDEO_NO_PRICE_SKU.test(name)) return undefined;
    else skipped.push(name);
  }
  return { parsed, skipped };
}

// Video prices from OpenRouter's pricing SKUs. The plain SKU (else the first) is the base price;
// each other SKU becomes an override on its qualifiers, more specific ones last so they win, and
// SKUs that already price out the same are left out. SKUs without a CostV2 form are left out
// (reported by videoSkuNotices); a flat fee, a long-video rate or no readable output SKU gives no cost.
export function videoCost(skus: Record<string, string> | undefined) {
  if (skus === undefined || Object.keys(skus).length === 0) return undefined;
  const read = readVideoSkus(skus);
  if (read === undefined) return undefined;
  const parsed = read.parsed;
  const images = [...new Set(parsed.filter((sku) => sku.target === "image").map((sku) => sku.price))];
  const outputs = parsed.filter((sku) => sku.target === "output");
  const inputs = parsed.filter((sku) => sku.target === "input");
  if (images.length > 1 || outputs.length === 0 || new Set(outputs.map((sku) => sku.unit)).size > 1) return undefined;
  const input = inputs.length === 0 ? undefined : tieredVideoPrice(inputs);
  const output = tieredVideoPrice(outputs);
  return {
    ...(images.length === 1 ? { image: { input: unitPrice("image", images[0]!, []) } } : {}),
    video: { ...(input === undefined ? {} : { input }), output },
  };
}

// One notice per SKU left out of a model's video price, or one when no price can be read and the
// file's video cost is kept as is.
export function videoSkuNotices(id: string, skus: Record<string, string> | undefined) {
  if (skus === undefined || Object.keys(skus).length === 0) return [];
  if (videoCost(skus) === undefined) {
    return [`${id}: no video price can be read from its pricing SKUs (${Object.keys(skus).join(", ")}), so the file's video cost is kept`];
  }
  return readVideoSkus(skus)!.skipped.map((name) => `${id}: video SKU ${name} has no CostV2 form, so it's left out of the price`);
}

function tieredVideoPrice(skus: VideoSku[]) {
  const base = skus.find((sku) => Object.keys(sku.when).length === 0) ?? skus[0]!;
  const matches = (when: Record<string, unknown>, target: Record<string, unknown>) =>
    Object.entries(when).every(([key, value]) => target[key] === value);
  const applied: VideoSku[] = [];
  const rest = skus
    .filter((sku) => sku !== base)
    .sort((a, b) => Object.keys(a.when).length - Object.keys(b.when).length);
  for (const sku of rest) {
    const effective = applied.reduce(
      (current, override) => matches(override.when, sku.when) ? override.price : current,
      base.price,
    );
    if (effective !== sku.price) applied.push(sku);
  }
  const overrides = applied.map((sku) => ({
    when: Object.fromEntries(Object.entries(sku.when).map(([key, value]) => [key, { equals: value }])),
    price: sku.price,
  }));
  return unitPrice(base.unit, base.price, overrides);
}

export function mediaType(model: OpenRouterModel): MediaType | undefined {
  const [output, ...rest] = model.architecture.output_modalities;
  return rest.length === 0 && output !== undefined ? MEDIA_TYPES[output] : undefined;
}

// Media models list no sampling parameters, so only a negative price marks an
// unavailable route.
function isUnavailableMedia(model: OpenRouterModel) {
  const { prompt, completion, image, audio } = model.pricing;
  return [prompt, completion, image, audio].some((value) => value !== undefined && Number(value) < 0);
}

export function buildOpenRouterMediaModel(
  model: OpenRouterModel,
  type: MediaType,
  current?: Record<string, unknown>,
): Record<string, unknown> {
  const base = typeof current?.base_model === "string" ? current.base_model : resolveMediaBaseModel(model.id);
  const lab = base === undefined ? undefined : rawLabModel(base);
  const doc: Record<string, unknown> = { schema: 2, v2_only: true };
  const modalities = mediaModalities(model, type);
  const context = model.context_length;
  const api = MEDIA_APIS[type];

  if (base !== undefined && lab !== undefined) {
    doc.base_model = base;
    const labCapabilities = (lab.capabilities ?? {}) as Record<string, unknown>;
    const labContext = (lab.limit as { context?: number } | undefined)?.context;
    // A lab of another type (a chat model served on a transcription endpoint)
    // takes on what the endpoint accepts and returns.
    const route = lab.type === type ? undefined : routeOverrides(type, lab, modalities, context);
    if (route !== undefined) doc.type = type;
    const free = freeFamily(base, current?.family);
    if (free !== undefined) doc.family = free;
    const name = model.name.replace(/^[^:]+:\s+/, "");
    if (
      name !== lab.name &&
      shouldPreserveFactoredName(model.id, base, undefined, MEDIA_BASE_MODEL_OVERRIDES[model.id])
    ) {
      doc.name = name;
    }
    const status = openRouterStatus(model, current?.status as string | undefined);
    if (status !== undefined) doc.status = status;
    // TTS output is always mp3 or pcm on OpenRouter; other types keep the lab's inputs.
    const routeModalities = route?.modalities ?? (type === "speech" ? modalities : type === "video" ? mp4Only(lab.modalities) : undefined);
    if (routeModalities !== undefined && !sameInheritedValue(routeModalities, lab.modalities)) {
      doc.modalities = routeModalities;
    }
    // Hand-authored host capabilities are kept; the route's own win. Either way,
    // only what differs from the lab is written.
    const capabilities = Object.fromEntries(
      Object.entries({ ...(current?.capabilities as Record<string, unknown> | undefined), ...route?.capabilities })
        .filter(([key, value]) => !sameInheritedValue(value, labCapabilities[key])),
    );
    if (Object.keys(capabilities).length > 0) doc.capabilities = capabilities;
    if (route !== undefined) {
      const limit = Object.fromEntries(
        Object.entries(route.limit).filter(([key, value]) => !sameInheritedValue(value, (lab.limit as Record<string, unknown> | undefined)?.[key])),
      );
      if (Object.keys(limit).length > 0) doc.limit = limit;
    } else if ((type === "embedding" || type === "reranking") && context > 0 && context !== labContext) {
      // Only embedding and rerank inputs are token-limited; OpenRouter's context for
      // speech and transcription models is often the chat model's it derives from.
      doc.limit = { context };
    }
  } else {
    doc.type = type;
    doc.name = model.name.replace(/^[^:]+:\s+/, "");
    doc.description = typeof current?.description === "string"
      ? current.description
      : type === "embedding" && modalities.input.length > 1
        ? "Multimodal embedding model"
        : MEDIA_DESCRIPTIONS[type];
    for (const key of ["family", "knowledge"]) {
      if (current?.[key] !== undefined) doc[key] = current[key];
    }
    doc.open_weights = Boolean(model.hugging_face_id);
    // Only for models with no lab file yet; linked files take the lab's date.
    doc.release_date = dateFromTimestamp(model.created);
    const status = openRouterStatus(model, current?.status as string | undefined);
    if (status !== undefined) doc.status = status;
    doc.modalities = modalities;
    doc.capabilities = {
      tools: { supported: false },
      reasoning: { supported: false },
      ...(current?.capabilities as Record<string, unknown> | undefined),
    };
    doc.limit = {
      context,
      output: type === "embedding" || type === "reranking" || type === "image" || type === "video"
        ? 0
        : model.top_provider.max_completion_tokens ?? 0,
    };
  }

  doc.api = {
    [api.protocol]: { base_url: BASE_URL, sdk: { aisdk: api.aisdk, opencodeai: api.opencodeai } },
  };
  const cost = mediaCost(model, type);
  if (cost !== undefined) doc.cost = cost;
  // A video model whose SKUs give no price keeps the file's.
  else if (type === "video" && current?.cost !== undefined) doc.cost = current.cost;
  for (const key of ["experimental", "metadata"]) {
    if (current?.[key] !== undefined) doc[key] = current[key];
  }
  return doc;
}

// Request fields per endpoint: transcription takes `temperature`; speech, embeddings
// and rerank take no sampling parameters. None take tools.
// https://openrouter.ai/docs/api/api-reference/stt/create-transcription ("Sampling temperature for transcription")
// https://openrouter.ai/docs/api/api-reference/tts/create-speech
function routeOverrides(
  type: MediaType,
  lab: Record<string, unknown>,
  modalities: { input: string[]; output: string[] },
  context: number,
) {
  const labInput = ((lab.modalities as { input?: string[] } | undefined)?.input ?? []);
  // The audio formats the lab documents for the model, else OpenRouter's STT list.
  const labAudio = labInput.filter((value) => value.startsWith("audio/"));
  return {
    modalities: type === "transcription"
      ? { input: labAudio.length > 0 ? labAudio : AUDIO_INPUT, output: ["text"] }
      : modalities,
    capabilities: {
      tools: { supported: false },
      reasoning: { supported: false },
      temperature: type === "transcription",
      top_p: false,
      top_k: false,
    },
    // OpenRouter's context for the endpoint; 0 where no token limit applies, as in
    // transcription and speech labs.
    limit: { context, output: 0 },
  };
}

// Video jobs download as MP4, so other video containers a lab lists (mov) are dropped
// from the host's outputs; a synchronized audio track stays.
function mp4Only(modalities: unknown) {
  const { input, output } = (modalities ?? {}) as { input?: string[]; output?: string[] };
  if (input === undefined || output === undefined) return undefined;
  const kept = output.filter((value) => !value.startsWith("video/") || value === "video/mp4");
  return kept.length === output.length ? undefined : { input, output: kept };
}

function mediaModalities(model: OpenRouterModel, type: MediaType) {
  switch (type) {
    case "speech":
      return { input: ["text"], output: SPEECH_OUTPUT };
    case "transcription":
      return { input: AUDIO_INPUT, output: ["text"] };
    case "embedding":
    case "reranking":
      return {
        input: [...new Set(model.architecture.input_modalities.flatMap((value) => MIME_INPUT[value] ?? []))],
        output: [type],
      };
    case "image": {
      // The endpoint's output_format values, else PNG ("media_type ... including image/png").
      const formats = (model.image_endpoints ?? [])
        .flatMap((endpoint) => endpoint.supported_parameters?.output_format?.values ?? [])
        .map((value) => IMAGE_OUTPUT[value])
        .filter((value): value is string => value !== undefined);
      return {
        input: [...new Set(model.architecture.input_modalities.flatMap((value) => MIME_INPUT[value] ?? []))],
        output: formats.length > 0 ? [...new Set(formats)] : ["image/png"],
      };
    }
    case "video":
      // Jobs download as MP4 (https://openrouter.ai/docs/guides/overview/multimodal/video-generation).
      return {
        input: [...new Set(model.architecture.input_modalities.flatMap((value) => MIME_INPUT[value] ?? []))],
        output: ["video/mp4"],
      };
  }
}

// Prices per CostV2 unit: per 1M tokens or characters, per second otherwise.
export function mediaCost(model: OpenRouterModel, type: MediaType) {
  if (type === "image") return imageCost(model);
  if (type === "video") return videoCost(model.video_pricing_skus);
  const free = model.id.endsWith(":free");
  const prompt = Number(model.pricing.prompt);
  const completion = Number(model.pricing.completion);
  const perMillion = (value: number) => price(String(value))!;
  // A free route has real zero prices; elsewhere "0" means the API has no price.
  if (prompt === 0 && completion === 0 && !free) return undefined;

  switch (type) {
    case "speech":
      // Token-priced speech (Gemini TTS) bills text in and audio out per token.
      if (prompt > 0 && completion > 0) {
        return {
          text: { input: { price: perMillion(prompt) } },
          audio: { output: { price: perMillion(completion) } },
        };
      }
      // "per-second models report their rate under pricing.completion"
      if (completion > 0) return { audio: { output: { unit: "second", price: roundPrice(completion) } } };
      return { text: { input: { unit: "character", price: perMillion(prompt) } } };
    case "transcription": {
      if (completion > 0) {
        return {
          text: { input: { price: perMillion(prompt) }, output: { price: perMillion(completion) } },
          audio: { input: { price: perMillion(prompt) } },
        };
      }
      // "Duration-based ... Priced per second of audio input" (STT guide), except
      // the models OpenRouter prices per audio hour.
      const perSecond = HOURLY_TRANSCRIPTION.has(model.id.replace(/:batch$/, "")) ? prompt / 3600 : prompt;
      return { audio: { input: { unit: "second", price: roundPrice(perSecond) } } };
    }
    case "embedding": {
      const cost: Record<string, unknown> = { text: { input: { price: perMillion(prompt) } } };
      const image = Number(model.pricing.image ?? model.pricing.image_token ?? 0);
      if (image > 0) cost.image = { input: { price: perMillion(image) } };
      const audio = Number(model.pricing.audio ?? 0);
      if (audio > 0) cost.audio = { input: { price: perMillion(audio) } };
      return cost;
    }
    case "reranking":
      return { text: { input: { price: perMillion(prompt) } } };
  }
}

function roundPrice(value: number) {
  return Math.round(value * 1e10) / 1e10;
}

export function resolveMediaBaseModel(openrouterID: string) {
  const override = MEDIA_BASE_MODEL_OVERRIDES[openrouterID];
  if (override !== undefined) return override;

  const [prefix, ...modelParts] = openrouterID.split("/");
  if (prefix === undefined || modelParts.length === 0 || prefix.startsWith("~")) return undefined;
  const lab = CANONICAL_PROVIDER_PREFIXES[prefix.toLowerCase() as keyof typeof CANONICAL_PROVIDER_PREFIXES]
    ?.metadata ?? MEDIA_LAB_PREFIXES[prefix.toLowerCase()] ?? prefix.toLowerCase();
  const slug = normalizeModelSlug(modelParts.join("/").replace(ROUTE_VARIANT_SUFFIX, ""));
  const matches = [...labFiles(lab)].filter(
    (file) => file.endsWith(".toml") && normalizeModelSlug(file.slice(0, -".toml".length)) === slug,
  );
  return matches.length === 1 ? `${lab}/${matches[0]!.slice(0, -".toml".length)}` : undefined;
}

export function rawLabModel(modelID: string) {
  try {
    return Bun.TOML.parse(readFileSync(path.join(MODELS_DIR, `${modelID}.toml`), "utf8")) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

// The lab's output limit, capped at the context this host serves.
export function labOutputLimit(modelID: string | undefined, context: number) {
  const output = modelID === undefined ? undefined : (rawLabModel(modelID)?.limit as { output?: unknown } | undefined)?.output;
  return typeof output === "number" && output > 0 ? Math.min(output, context) : undefined;
}

function localBaseModel(modelID: string, modelsDir: string) {
  try {
    const parsed = Bun.TOML.parse(readFileSync(path.join(modelsDir, `${modelID}.toml`), "utf8")) as Record<string, unknown>;
    return typeof parsed.base_model === "string" ? parsed.base_model : undefined;
  } catch {
    return undefined;
  }
}

// Resolves a lab model ID strictly for output-limit lookup. Rolling aliases (`~...`) keep
// no base_model of their own, so follow alias_target.slug without authoring base_model.
function resolveOutputCanonical(
  model: Pick<OpenRouterModel, "id" | "alias_target">,
  canonical: string | undefined,
  modelsDir = OPENROUTER_MODELS_DIR,
) {
  if (canonical !== undefined) return canonical;
  const slug = model.id.startsWith("~") ? model.alias_target?.slug : undefined;
  if (slug === undefined) return undefined;
  return localBaseModel(slug, modelsDir) ?? resolveCanonicalBaseModel(slug);
}

// Rolling aliases return an empty /endpoints list for their own `~` ID; query the target slug
// instead and preserve any variant suffix (such as :tee or :free) when the target lacks one.
function endpointSlugFor(model: Pick<OpenRouterModel, "id" | "alias_target">) {
  if (!model.id.startsWith("~")) return model.id;
  const slug = model.alias_target?.slug;
  if (slug === undefined) return undefined;
  const suffix = model.id.match(/:[^/]+$/)?.[0];
  return suffix !== undefined && !slug.includes(":") ? `${slug}${suffix}` : slug;
}

function activeEndpointOutputLimit(endpoints: unknown[], context: number, labOutput: number) {
  let best: number | undefined;
  for (const raw of endpoints) {
    const endpoint = OpenRouterEndpoint.safeParse(raw).data;
    if (endpoint === undefined || endpoint.status !== 0) continue;
    const output = endpoint.max_completion_tokens;
    if (output === null || output === undefined || output <= 0) continue;
    const endpointContext = endpoint.context_length !== null && endpoint.context_length !== undefined && endpoint.context_length > 0
      ? endpoint.context_length
      : context;
    const effective = isPlaceholderForContexts(output, [endpoint.context_length, context])
      ? Math.min(labOutput, endpointContext)
      : Math.min(labOutput, output);
    if (best === undefined || effective > best) best = effective;
  }
  return best;
}

function dateFromTimestamp(timestamp: number) {
  return new Date(timestamp * 1000).toISOString().slice(0, 10);
}

function price(value: string | undefined) {
  if (value === undefined) return undefined;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0
    ? Math.round(number * 1_000_000_000_000) / 1_000_000
    : undefined;
}

// ---------------------------------------------------------------------------
// Chat model prices
// ---------------------------------------------------------------------------

// Where each catalog price goes in a v2 file. Prices are per token in the catalog
// (per 1M in the file). `image`, `image_token` ("Price in USD per image token" in
// https://openrouter.ai/openapi.json) and `image_output` are per token too: OpenRouter's
// model pages show "Image Input: $0.30/M tokens" and "Image Output: $60/M tokens".
// So are the audio prices ("Price in USD per audio input token"), except on the
// models in TIME_BILLED_AUDIO.
// https://openrouter.ai/docs/guides/overview/models#pricing-object
// https://openrouter.ai/docs/api/api-reference/models/get-models
type PriceTarget = {
  section: "text" | "image" | "audio";
  entry: string;
  field: "price" | "reasoning" | "read" | "write";
  ttl?: "1h";
};

const PRICE_TARGETS: Record<string, PriceTarget> = {
  prompt: { section: "text", entry: "input", field: "price" },
  input_cache_read: { section: "text", entry: "input", field: "read" },
  input_cache_write: { section: "text", entry: "input", field: "write" },
  input_cache_write_1h: { section: "text", entry: "input", field: "write", ttl: "1h" },
  completion: { section: "text", entry: "output", field: "price" },
  internal_reasoning: { section: "text", entry: "output", field: "reasoning" },
  image: { section: "image", entry: "input", field: "price" },
  image_token: { section: "image", entry: "input", field: "price" },
  image_output: { section: "image", entry: "output", field: "price" },
  audio: { section: "audio", entry: "input", field: "price" },
  input_audio_cache: { section: "audio", entry: "input", field: "read" },
  audio_output: { section: "audio", entry: "output", field: "price" },
};

// Models whose catalog audio prices are per second of audio, not per token. They
// are written per minute, the unit OpenRouter's model page bills them in.
const TIME_BILLED_AUDIO = new Set([
  // "Input audio is priced at $100 per million seconds" and "Input Audio at
  // $0.006/minute": https://openrouter.ai/mistralai/voxtral-small-24b-2507
  "mistralai/voxtral-small-24b-2507",
]);

// A time-billed catalog audio price (per second) as a price per minute.
function perMinute(value: string) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? roundPrice(number * 60) : undefined;
}

// Flat fee per call ("Fixed cost per API request"); v2 costs have no per-call price.
const PER_CALL_PRICES = new Set(["request"]);

// "Cost per web search operation", in USD per search; v2 prices web search per 1,000.
const WEB_SEARCH_PRICE = "web_search";
// Per 1,000 requests by search context size, where the catalog lists them.
const WEB_SEARCH_CONTEXT_PRICES: Record<string, string> = {
  web_search_per_1000_requests_low: "low",
  web_search_per_1000_requests_medium: "medium",
  web_search_per_1000_requests_high: "high",
};

function isPriceKey(key: string) {
  return PRICE_TARGETS[key] !== undefined
    || PER_CALL_PRICES.has(key)
    || key === WEB_SEARCH_PRICE
    || WEB_SEARCH_CONTEXT_PRICES[key] !== undefined;
}

// A catalog web search price as USD per 1,000. Zero stands for no price.
export function webSearchPrice(value: unknown, perSearch: boolean) {
  if (typeof value !== "string") return undefined;
  const number = Number(value);
  return Number.isFinite(number) && number > 0
    ? Math.round(number * (perSearch ? 1000 : 1) * 1e6) / 1e6
    : undefined;
}

// Override conditions this module reads. The docs ask consumers to skip entries
// with any other condition.
const CONDITION_KEYS = new Set(["min_prompt_tokens", "utc_days", "utc_start", "utc_end"]);
const TIME_WINDOW_KEYS = ["utc_days", "utc_start", "utc_end"];

type PriceOverride = NonNullable<OpenRouterModel["pricing"]["overrides"]>[number];
type CostEntry = Record<string, any>;
type CostOverride = { when: Record<string, unknown> } & CostEntry;

const UTC_DAYS: Record<string, string> = {
  monday: "mon",
  tuesday: "tue",
  wednesday: "wed",
  thursday: "thu",
  friday: "fri",
  saturday: "sat",
  sunday: "sun",
};

function hasReasoning(model: OpenRouterModel) {
  return model.supported_parameters.includes("reasoning") || model.supported_parameters.includes("include_reasoning");
}

function isTimeWindow(override: PriceOverride) {
  return TIME_WINDOW_KEYS.some((key) => key in override);
}

function isContextOnly(override: PriceOverride) {
  return Object.keys(override).every((key) => !CONDITION_KEYS.has(key) || key === "min_prompt_tokens");
}

// A v2 `when` for one override entry, or why it has none.
// https://openrouter.ai/docs/guides/overview/models#pricing-overrides
export function overrideWhen(override: PriceOverride): Record<string, unknown> | string {
  const when: Record<string, unknown> = {};
  if (override.min_prompt_tokens !== undefined) {
    if (!Number.isInteger(override.min_prompt_tokens) || override.min_prompt_tokens < 0) {
      return "min_prompt_tokens is not a token count";
    }
    // "applies when total prompt tokens are strictly greater than this threshold"
    when.context = { gt: override.min_prompt_tokens };
  }
  if (override.utc_days !== undefined) {
    const days = Array.isArray(override.utc_days)
      ? override.utc_days.map((day) => (typeof day === "string" ? UTC_DAYS[day.toLowerCase()] : undefined))
      : [];
    if (days.length === 0 || days.some((day) => day === undefined)) return "utc_days is not a list of weekdays";
    // Evaluated at the request instant, like utc_hours.
    when.utc_days = { in: Object.values(UTC_DAYS).filter((day) => days.includes(day)) };
  }
  if ((override.utc_start === undefined) !== (override.utc_end === undefined)) {
    return "only one of utc_start and utc_end";
  }
  if (override.utc_start !== undefined) {
    const start = utcTime(override.utc_start);
    const end = utcTime(override.utc_end);
    if (start === undefined || end === undefined) return "utc_start or utc_end is not an HHMM time";
    const from = start === "00:00" ? [] : [{ utc_hours: { gte: start } }];
    const until = end === "00:00" ? [] : [{ utc_hours: { lt: end } }];
    // "A window whose end is not after its start wraps past midnight ... t >= start || t < end",
    // so one that ends where it starts is the whole day.
    const hours = end > start
      ? [...from, ...until]
      : end === start ? [] : from.length + until.length === 2 ? [{ any: [...from, ...until] }] : [...from, ...until];
    if (hours.length === 1) Object.assign(when, hours[0]);
    if (hours.length === 2) when.all = hours;
  }
  return when;
}

// Whether an override's time window (days and hours) includes a minute of the week,
// with the same wrap-past-midnight rule as overrideWhen.
function windowIncludes(override: PriceOverride, day: string, minute: number) {
  if (override.utc_days !== undefined) {
    if (!Array.isArray(override.utc_days)) return false;
    if (!override.utc_days.some((value) => typeof value === "string" && UTC_DAYS[value.toLowerCase()] === day)) return false;
  }
  if (override.utc_start === undefined && override.utc_end === undefined) return true;
  const start = utcTime(override.utc_start);
  const end = utcTime(override.utc_end);
  if (start === undefined || end === undefined) return false;
  const toMinutes = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
  const from = toMinutes(start);
  const until = toMinutes(end);
  if (until > from) return minute >= from && minute < until;
  if (until === from) return true;
  return minute >= from || minute < until;
}

/**
 * OpenRouter's top-level prices are the time window live when the catalog is read. When
 * pricing.overrides price every minute of the week by time alone, the top-level price never
 * applies, so the base becomes the first window's and stays the same from run to run.
 * https://openrouter.ai/docs/guides/overview/models#pricing-overrides
 */
export function withStableBasePrice(model: OpenRouterModel): OpenRouterModel {
  const windows = (model.pricing.overrides ?? []).filter((override) =>
    isTimeWindow(override)
    && Object.keys(override).every((key) => TIME_WINDOW_KEYS.includes(key) || isPriceKey(key))
    && typeof overrideWhen(override) !== "string"
  );
  const first = windows[0];
  if (first === undefined) return model;
  for (const day of Object.values(UTC_DAYS)) {
    for (let minute = 0; minute < 24 * 60; minute++) {
      if (!windows.some((override) => windowIncludes(override, day, minute))) return model;
    }
  }
  const prices = Object.fromEntries(Object.entries(first).filter(([key]) => !TIME_WINDOW_KEYS.includes(key)));
  return { ...model, pricing: { ...model.pricing, ...prices } };
}

function utcTime(value: unknown) {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) return undefined;
  const hours = Math.floor(value / 100);
  const minutes = value % 100;
  if (hours > 23 || minutes > 59) return undefined;
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
}

// The default and 1h cache write TTLs a file lists, which label the catalog's
// input_cache_write and input_cache_write_1h prices.
function writeTtls(current: Record<string, unknown> | undefined) {
  const cache = (current?.capabilities as { cache?: { explicit?: { ttl?: unknown } } } | undefined)?.cache;
  const ttls = cache?.explicit?.ttl;
  return Array.isArray(ttls) && ttls.length === 2 && ttls[0] !== "1h" && ttls[1] === "1h"
    ? (ttls[0] as string)
    : undefined;
}

/**
 * Every catalog price as v2 cost: the top-level prices and each override entry
 * in catalog order, with its conditions as `when`. v2 overrides merge in order
 * with later ones winning per field, and absent fields inherit the base, as
 * OpenRouter's overrides do. Prices with no exact v2 form get a notice.
 */
export function catalogCost(model: OpenRouterModel, current?: Record<string, unknown>) {
  const has1h = [model.pricing, ...(model.pricing.overrides ?? [])]
    .some((prices) => (prices as Record<string, unknown>).input_cache_write_1h !== undefined);
  const defaultTtl = has1h ? writeTtls(current) : undefined;
  const issues = new Map<string, Set<string>>();
  const note = (reason: string, key: string) => issues.set(reason, (issues.get(reason) ?? new Set()).add(key));

  const prices = (source: Record<string, unknown>, isOverride: boolean) => {
    const cost: Record<string, Record<string, CostEntry>> = {};
    for (const [key, raw] of Object.entries(source)) {
      if (key === "overrides" || (isOverride && CONDITION_KEYS.has(key))) continue;
      if (key === WEB_SEARCH_PRICE || WEB_SEARCH_CONTEXT_PRICES[key] !== undefined) continue;
      const target = PRICE_TARGETS[key];
      if (target === undefined) {
        note(PER_CALL_PRICES.has(key) ? "v2 has no per-call price" : "no known v2 field", key);
        continue;
      }
      if (key === "image_token" && source.image !== undefined) {
        note("both image and image_token are set", key);
        continue;
      }
      if (target.ttl !== undefined && defaultTtl === undefined) {
        note("the file's cache capability doesn't list a default and a 1h TTL", key);
        continue;
      }
      const timeBilled = target.section === "audio" && TIME_BILLED_AUDIO.has(model.id);
      const value = typeof raw !== "string" ? undefined : timeBilled ? perMinute(raw) : price(raw);
      if (value === undefined) {
        note("not a price", key);
        continue;
      }
      const entry = ((cost[target.section] ??= {})[target.entry] ??= {});
      if (timeBilled && !isOverride) entry.unit = "minute";
      if (target.field === "read") (entry.cache ??= {}).read = value;
      else if (target.field === "write" && defaultTtl !== undefined) {
        ((entry.cache ??= {}).write ??= {})[target.ttl ?? defaultTtl] = value;
      } else if (target.field === "write") (entry.cache ??= {}).write = value;
      else entry[target.field] = value;
    }
    // The default TTL leads, as v1 takes the first cache write price.
    const write = cost.text?.input?.cache?.write;
    if (typeof write === "object" && defaultTtl !== undefined && write[defaultTtl] !== undefined) {
      cost.text!.input!.cache.write = { [defaultTtl]: write[defaultTtl], ...write };
    }
    return cost;
  };

  // Web search prices, each with the search context size it applies to (if any).
  const webSearch = (source: Record<string, unknown>) => {
    const keys: Array<[string, string | undefined]> = [
      [WEB_SEARCH_PRICE, undefined],
      ...Object.entries(WEB_SEARCH_CONTEXT_PRICES),
    ];
    const entries: Array<{ size?: string; price: number }> = [];
    for (const [key, size] of keys) {
      const raw = source[key];
      if (raw === undefined) continue;
      const value = webSearchPrice(raw, key === WEB_SEARCH_PRICE);
      if (value !== undefined) entries.push({ size, price: value });
      else if (Number(raw) !== 0) note("not a price", key);
    }
    return entries;
  };
  const sized = (when: Record<string, unknown>, size: string | undefined) =>
    size === undefined ? when : { ...when, search_context_size: { equals: size } };

  const base = prices(model.pricing, false);
  const baseSearch = webSearch(model.pricing);
  // Without a flat price, the base is the medium one (OpenAI's default search context size).
  const searchPrice = baseSearch.find((entry) => entry.size === undefined)?.price
    ?? baseSearch.find((entry) => entry.size === "medium")?.price;
  const searchOverrides: CostOverride[] = baseSearch
    .filter((entry) => entry.size !== undefined)
    .map((entry) => ({ when: sized({}, entry.size), price: entry.price }));
  const overrides: Record<string, CostOverride[]> = {};
  let ownsContext = false;
  for (const override of model.pricing.overrides ?? []) {
    const unknown = Object.keys(override).filter((key) =>
      !CONDITION_KEYS.has(key) && !isPriceKey(key)
    );
    const when = unknown.length > 0 ? `unknown fields ${unknown.join(", ")}` : overrideWhen(override);
    if (typeof when === "string") {
      note(`skipped override ${JSON.stringify(override)}: ${when}`, "overrides");
      continue;
    }
    if (when.context !== undefined && isContextOnly(override)) ownsContext = true;
    for (const [section, entries] of Object.entries(prices(override, true))) {
      for (const [entry, fields] of Object.entries(entries)) {
        if (base[section]?.[entry]?.price === undefined && fields.price === undefined) {
          note(`an override prices ${section}.${entry} with no base price`, "overrides");
          continue;
        }
        (overrides[`${section}.${entry}`] ??= []).push({ when, ...fields });
      }
    }
    const search = webSearch(override);
    if (search.length > 0 && searchPrice === undefined) {
      note("an override prices web_search with no base price", "overrides");
    } else {
      searchOverrides.push(...search.map((entry) => ({ when: sized(when, entry.size), price: entry.price })));
    }
  }
  const webSearchCost = searchPrice === undefined
    ? undefined
    : { price: searchPrice, ...(searchOverrides.length > 0 ? { overrides: searchOverrides } : {}) };

  const section = (name: "image" | "audio") => {
    const entries: Record<string, CostEntry> = Object.fromEntries(
      Object.entries(base[name] ?? {}).map(([entry, fields]) => {
        const list = overrides[`${name}.${entry}`];
        return [entry, { ...fields, ...(list === undefined ? {} : { overrides: list }) }];
      }),
    );
    return Object.keys(entries).length > 0 ? entries : undefined;
  };
  const write = base.text?.input?.cache?.write;
  return {
    reasoning: base.text?.output?.reasoning as number | undefined,
    write: typeof write === "object" ? write as Record<string, number> : undefined,
    overrides: { input: overrides["text.input"] ?? [], output: overrides["text.output"] ?? [] },
    ownsContext,
    image: section("image"),
    audio: section("audio"),
    webSearch: webSearchCost,
    notices: [...issues].map(([reason, keys]) => `${model.id}: ${[...keys].join(", ")} not synced: ${reason}`),
  };
}

// v2 values the v1 patch can't write: the 1h cache write price, override lists,
// image, audio and web search prices, and the reasoning price of a model without
// reasoning (which v1 leaves out). Reasoning tokens are billed whenever the model
// reasons.
function catalogV2Set(model: OpenRouterModel, current: Record<string, unknown> | undefined) {
  const cost = catalogCost(model, current);
  const priced = price(model.pricing.prompt) !== undefined && price(model.pricing.completion) !== undefined;
  return {
    notices: cost.notices,
    v2Set: {
      ...(priced ? { "cost.text.output.reasoning": cost.reasoning } : {}),
      ...(cost.write === undefined ? {} : { "cost.text.input.cache.write": cost.write }),
      "cost.text.input.overrides": withCatalogOverrides(cost.overrides.input, cost.ownsContext),
      "cost.text.output.overrides": withCatalogOverrides(cost.overrides.output, cost.ownsContext),
      "cost.image": cost.image,
      "cost.audio": cost.audio,
      "cost.web_search": cost.webSearch,
      ...(model.video_pricing_skus === undefined
        ? {}
        : { "cost.video": videoCost(model.video_pricing_skus)?.video ?? (current?.cost as { video?: unknown } | undefined)?.video }),
    },
  };
}

// ---------------------------------------------------------------------------
// Batch prices
// ---------------------------------------------------------------------------

// The catalog lists each model the Batch API serves again as `<id>:batch`, priced at its batch rates ("Typically 50%
// of the sync per-token price"). parseModels attaches each variant to its base model, whose file gets the batch prices
// as a multiplier.
// https://openrouter.ai/docs/guides/features/batch-api
//
// The model's batch v2 values: its batch multiplier, removal when the catalog lists no batch variant, or when the
// variant's prices aren't one factor of the base's, keep existing batch data only if the variant is unavailable or
// its stored multiplier still reproduces live `:batch` token prices on every field priced on both sides (e.g. OpenAI
// 0.5x routes where `:batch` omits cache read); otherwise drop the stale batch capability and multiplier so shifting
// default-routing base prices don't leave wrong batch multipliers behind.
function openRouterBatch(model: OpenRouterModel, current?: Record<string, unknown>) {
  const variant = model.batch_variant;
  if (variant === undefined) return { v2Set: batchV2Set(undefined), factor: undefined, drop: true };
  const unavailable = [variant.pricing.prompt, variant.pricing.completion].some((value) => Number(value) < 0);
  const result = unavailable ? { reason: "the batch variant is unavailable" } : openRouterBatchFactor(model, variant, current);
  if ("reason" in result) {
    const notices = [`${variant.id}: batch price not synced: ${result.reason}`];
    if (!unavailable && existingBatchMatches(current, model, variant) === false) {
      return { v2Set: batchV2Set(undefined), factor: undefined, drop: true, notices };
    }
    return { v2Set: {}, factor: undefined, drop: false, notices };
  }
  return { v2Set: batchV2Set(result.factor), factor: result.factor, drop: false };
}

function openRouterBatchPrices(model: OpenRouterModel, variant: OpenRouterModel, current?: Record<string, unknown>): BatchPrice[] {
  const has1h = [model, variant].some((source) =>
    [source.pricing, ...(source.pricing.overrides ?? [])].some((prices) => (prices as Record<string, unknown>).input_cache_write_1h !== undefined)
  );
  const defaultTtl = has1h ? writeTtls(current) : undefined;
  const base = conditionPrices(model);
  const batch = conditionPrices(variant);
  return [...new Set([...base.keys(), ...batch.keys()])].flatMap((when) => {
    const from = base.get(when) ?? {};
    const to = batch.get(when) ?? {};
    return [...new Set([...Object.keys(from), ...Object.keys(to)])].flatMap((key): BatchPrice[] => {
      const path = batchPricePath(key, defaultTtl);
      return path === undefined ? [] : [{ path, when, base: price(from[key]), batch: price(to[key]) }];
    });
  });
}

/** The batch multiplier's factor from a model's prices and its `:batch` variant's, or why there is none. */
export function openRouterBatchFactor(model: OpenRouterModel, variant: OpenRouterModel, current?: Record<string, unknown>) {
  // Prices the factor can't scale (web search, per-request fees) must be the same in batch.
  const other = Object.keys({ ...model.pricing, ...variant.pricing }).find((key) => {
    const base = (model.pricing as Record<string, unknown>)[key];
    const batch = (variant.pricing as Record<string, unknown>)[key];
    return key !== "overrides" && PRICE_TARGETS[key] === undefined
      && typeof base === "string" && typeof batch === "string" && Number(base) !== Number(batch);
  });
  if (other !== undefined) return { reason: `${other} differs in batch` };
  return batchFactor(openRouterBatchPrices(model, variant, current));
}

// Whether an existing file's batch multiplier still reproduces live `:batch` token prices on every field priced on
// both sides (undefined when the file has no batch data to check).
function existingBatchMatches(
  current: Record<string, unknown> | undefined,
  model: OpenRouterModel,
  variant: OpenRouterModel,
): boolean | undefined {
  const hasBatchCap = isPlainObject(current?.capabilities) && current.capabilities.batch === true;
  const rules = batchRules(current);
  if (!hasBatchCap && rules.length === 0) return undefined;
  if (rules.length !== 1) return false;
  const factor = (rules[0] as { factor?: unknown }).factor;
  if (factor === undefined) return false;
  const priced = openRouterBatchPrices(model, variant, current).filter(
    (entry): entry is Required<BatchPrice> => entry.base !== undefined && entry.batch !== undefined,
  );
  if (priced.length === 0) return false;
  return priced.every((entry) => {
    const multiplier = factorAtPath(factor, entry.path);
    if (multiplier === undefined) return false;
    return Math.abs(entry.base * multiplier - entry.batch) <= Math.max(1e-6, entry.batch * 1e-4);
  });
}

// Effective multiplier from a CostFactorV2 along a price path; omitted keys leave a price at 1x.
function factorAtPath(factor: unknown, path: string[]): number | undefined {
  let node = factor;
  for (const key of path) {
    if (typeof node === "number") return node;
    if (!isPlainObject(node)) return undefined;
    if (!(key in node)) return 1;
    node = node[key];
  }
  return typeof node === "number" ? node : undefined;
}

// Token prices by condition: the top-level ones under "", and each override's (with the top-level prices it leaves
// out) under its `when`, as catalogCost reads them.
function conditionPrices(model: OpenRouterModel) {
  const tokens = (source: Record<string, unknown>) =>
    Object.fromEntries(
      Object.entries(source).filter(([key, value]) =>
        PRICE_TARGETS[key] !== undefined
        && !(key === "image_token" && source.image !== undefined)
        && typeof value === "string"
      ),
    ) as Record<string, string>;
  const top = tokens(model.pricing);
  const conditions = new Map<string, Record<string, string>>([["", top]]);
  for (const override of model.pricing.overrides ?? []) {
    if (Object.keys(override).some((key) => !CONDITION_KEYS.has(key) && !isPriceKey(key))) continue;
    const when = overrideWhen(override);
    if (typeof when === "string") continue;
    const merged = { ...top, ...tokens(override) };
    if (merged.image !== undefined && merged.image_token !== undefined) delete merged.image_token;
    conditions.set(JSON.stringify(when), merged);
  }
  return conditions;
}

// Where a catalog price sits in a v2 cost, as a factor path. A 1h cache write price is synced only when the file
// lists its default and 1h TTLs (catalogCost), so it's left out otherwise.
function batchPricePath(key: string, defaultTtl: string | undefined) {
  const target = PRICE_TARGETS[key];
  if (target === undefined) return undefined;
  if (target.field === "price" || target.field === "reasoning") return [target.section, target.entry, target.field];
  if (target.field === "read") return [target.section, target.entry, "cache", "read"];
  if (defaultTtl !== undefined) return [target.section, target.entry, "cache", "write", target.ttl ?? defaultTtl];
  return target.ttl === undefined ? [target.section, target.entry, "cache", "write"] : undefined;
}

function transcriptionBatchPrices(model: OpenRouterModel, variant: OpenRouterModel): BatchPrice[] | { reason: string } {
  const baseCost = mediaCost(model, "transcription") as Record<string, Record<string, { unit?: string; price: number }>> | undefined;
  const batchCost = mediaCost(variant, "transcription") as Record<string, Record<string, { unit?: string; price: number }>> | undefined;
  if (baseCost === undefined || batchCost === undefined) return { reason: "missing transcription price" };
  const baseUnit = baseCost.audio?.input?.unit;
  const batchUnit = batchCost.audio?.input?.unit;
  if (baseUnit !== batchUnit) return { reason: "transcription pricing unit differs in batch" };
  // Per-second transcription rates are ~1e-5 USD/s; scale by 1e3 for batchFactor's 1e-6 rounding check
  // so 10-decimal catalog rates (e.g. $0.004/min = 0.0000666667/s vs 0.0000333333/s) resolve to exact 0.5x
  // while keeping 1e-9 USD/s precision against non-matching ratios.
  const scale = baseUnit === "second" ? 1_000 : 1;
  const paths: Array<[string, string]> = baseUnit === "second"
    ? [["audio", "input"]]
    : [["text", "input"], ["text", "output"], ["audio", "input"]];
  return paths.map(([section, entry]) => ({
    path: [section, entry, "price"],
    when: "",
    base: baseCost[section]?.[entry] === undefined ? undefined : baseCost[section]![entry]!.price * scale,
    batch: batchCost[section]?.[entry] === undefined ? undefined : batchCost[section]![entry]!.price * scale,
  }));
}

function openRouterMediaBatch(model: OpenRouterModel, type: "embedding" | "transcription", current?: Record<string, unknown>) {
  if (type === "embedding") return openRouterBatch(model, current);
  const variant = model.batch_variant;
  if (variant === undefined) return { v2Set: batchV2Set(undefined), factor: undefined, drop: true };
  const unavailable = [variant.pricing.prompt, variant.pricing.completion].some((value) => Number(value) < 0);
  const other = Object.keys({ ...model.pricing, ...variant.pricing }).find((key) => {
    const base = (model.pricing as Record<string, unknown>)[key];
    const batch = (variant.pricing as Record<string, unknown>)[key];
    return key !== "overrides" && PRICE_TARGETS[key] === undefined
      && typeof base === "string" && typeof batch === "string" && Number(base) !== Number(batch);
  });
  const prices = unavailable ? undefined : transcriptionBatchPrices(model, variant);
  const result = unavailable
    ? { reason: "the batch variant is unavailable" }
    : other !== undefined
      ? { reason: `${other} differs in batch` }
      : "reason" in prices!
        ? prices!
        : batchFactor(prices!);
  if ("reason" in result) {
    const notices = [`${variant.id}: batch price not synced: ${result.reason}`];
    const matches = prices !== undefined && !("reason" in prices)
      ? existingMediaBatchMatches(current, prices)
      : undefined;
    if (!unavailable && matches === false) {
      return { v2Set: batchV2Set(undefined), factor: undefined, drop: true, notices };
    }
    return { v2Set: {}, factor: undefined, drop: false, notices };
  }
  return { v2Set: batchV2Set(result.factor), factor: result.factor, drop: false };
}

function existingMediaBatchMatches(current: Record<string, unknown> | undefined, prices: BatchPrice[]): boolean | undefined {
  const hasBatchCap = isPlainObject(current?.capabilities) && current.capabilities.batch === true;
  const rules = batchRules(current);
  if (!hasBatchCap && rules.length === 0) return undefined;
  if (rules.length !== 1) return false;
  const factor = (rules[0] as { factor?: unknown }).factor;
  if (factor === undefined) return false;
  const priced = prices.filter(
    (entry): entry is Required<BatchPrice> => entry.base !== undefined && entry.batch !== undefined,
  );
  if (priced.length === 0) return false;
  return priced.every((entry) => {
    const multiplier = factorAtPath(factor, entry.path);
    if (multiplier === undefined) return false;
    return Math.abs(entry.base * multiplier - entry.batch) <= Math.max(1e-6, entry.batch * 1e-4);
  });
}

// Embedding and transcription prices come from the catalog's prompt/completion rates, so their batch variants
// fold in as multipliers. The file is rebuilt from the catalog without multipliers, so when the variant can't be
// folded, current batch rules carry over only while the variant is unavailable or the stored multiplier still
// reproduces live `:batch` prices; otherwise stale batch data is dropped.
function withMediaBatch(model: OpenRouterModel, type: MediaType, doc: Record<string, unknown>, current?: Record<string, unknown>) {
  if ((type !== "embedding" && type !== "transcription") || !isPlainObject(doc.cost)) return doc;
  const batch = openRouterMediaBatch(model, type, current);
  const capabilities = { ...(isPlainObject(doc.capabilities) ? doc.capabilities : {}) };
  if (batch.factor !== undefined) capabilities.batch = true;
  else if (batch.drop) delete capabilities.batch;
  const { multipliers: own, ...cost } = doc.cost;
  const multipliers = batch.factor !== undefined || batch.drop
    ? withBatchMultiplier(own, batch.factor) ?? []
    : [...(Array.isArray(own) ? own : []), ...batchRules(current)];
  const { capabilities: _capabilities, cost: _cost, ...rest } = doc;
  return {
    ...rest,
    ...(Object.keys(capabilities).length > 0 ? { capabilities } : {}),
    cost: multipliers.length > 0 ? { ...cost, multipliers } : cost,
  };
}

function batchRules(doc: Record<string, unknown> | undefined) {
  const cost = isPlainObject(doc?.cost) ? doc.cost : {};
  return (Array.isArray(cost.multipliers) ? cost.multipliers : [])
    .filter((rule) => isPlainObject(rule) && isPlainObject(rule.when) && namesBatch(rule.when as CostWhenV2));
}

function usesCondition(when: unknown, keys: string[]): boolean {
  if (Array.isArray(when)) return when.some((item) => usesCondition(item, keys));
  if (!isPlainObject(when)) return false;
  return Object.entries(when).some(([key, value]) =>
    keys.includes(key) || (["all", "any", "not"].includes(key) && usesCondition(value, keys))
  );
}

// The file's overrides with the catalog's in place of the ones it owns: every
// time-of-day override, and context tiers when the catalog lists any (otherwise
// the file's tiers stay, as v1 keeps them).
function withCatalogOverrides(catalog: CostOverride[], ownsContext: boolean) {
  return (current: unknown) => {
    const kept = (Array.isArray(current) ? current : []).filter((item) => {
      const when = (item as { when?: unknown } | null)?.when;
      if (usesCondition(when, ["utc_days", "utc_hours"])) return false;
      return !(ownsContext && isPlainObject(when) && Object.keys(when).length === 1 && "context" in when);
    });
    const next = [...kept, ...catalog];
    return next.length > 0 ? next : undefined;
  };
}

function costTiers(model: OpenRouterModel, existing: ExistingModel | undefined) {
  const prompt = price(model.pricing.prompt);
  const completion = price(model.pricing.completion);
  const reasoning = hasReasoning(model);
  const tiers = (model.pricing.overrides ?? [])
    .flatMap((o) => {
      if (o.min_prompt_tokens === undefined || isTimeWindow(o) || typeof overrideWhen(o) === "string") return [];
      if (Object.keys(o).some((key) => !CONDITION_KEYS.has(key) && !isPriceKey(key))) return [];
      // Prices an entry leaves out are the base prices.
      const input = price(o.prompt) ?? prompt;
      const output = price(o.completion) ?? completion;
      if (input === undefined || output === undefined) return [];
      return [{
        tier: { type: "context" as const, size: o.min_prompt_tokens },
        input,
        output,
        reasoning: reasoning ? price(o.internal_reasoning as string | undefined) : undefined,
        cache_read: price(o.input_cache_read),
        cache_write: price(o.input_cache_write),
      }];
    })
    .sort((a, b) => a.tier.size - b.tier.size);
  return tiers.length > 0 ? tiers : existing?.cost?.tiers;
}

type Modality = "text" | "audio" | "image" | "video" | "pdf";

function modalities(values: string[], fallback: Modality[]): Modality[] {
  const allowed = new Set<Modality>(["text", "audio", "image", "video", "pdf"]);
  const result = values
    .map((value) => value.toLowerCase())
    .map((value) => value === "file" ? "pdf" : value)
    .filter((value): value is Modality => allowed.has(value as Modality));
  return [...new Set(result.length > 0 ? result : fallback)];
}

function inferFamily(model: OpenRouterModel, name: string) {
  const kimiFamily = inferKimiFamily(model.id, name);
  if (kimiFamily !== undefined) return kimiFamily;

  const target = `${model.id} ${name}`.toLowerCase();
  return [...ModelFamilyValues]
    .sort((a, b) => b.length - a.length)
    .find((family) => {
      const value = family.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      if (family === "o") {
        return new RegExp(`(^|[^a-z0-9])${value}(?=\\d|$|[^a-z0-9])`).test(target);
      }
      return new RegExp(`(^|[^a-z0-9])${value}(?=$|[^a-z0-9.]|\\.(?!\\d))`).test(target);
    });
}

export function buildOpenRouterModel(
  model: OpenRouterModel,
  existing: ExistingModel | undefined,
  baseModel?: string,
  options?: { clampOutputToLab?: boolean },
): SyncedModel {
  const params = new Set(model.supported_parameters);
  const name = model.name.replace(/^[^:]+:\s+/, "");
  const decision = isDecisionModel(model);
  const type = decision ? "decision" : existing?.type;
  const input = modalities(model.architecture.input_modalities, ["text"]);
  const output = modalities(model.architecture.output_modalities, ["text"]);
  const prompt = price(model.pricing.prompt);
  const completion = price(model.pricing.completion);
  const reasoning = params.has("reasoning") || params.has("include_reasoning");
  // Prefer OpenRouter's live reasoning metadata over authored options so aliases
  // and rotated models pick up new efforts/budget support. Fall back to authored
  // only when the API omits a reasoning object.
  const reasoning_options = reasoning
    ? openRouterReasoningOptions(REASONING_OVERRIDES[model.id] ?? model.reasoning, existing?.reasoning_options) ?? existing?.reasoning_options
    : undefined;
  const context = model.context_length;
  const family = inferFamily(model, name);
  const releaseDate = dateFromTimestamp(model.created);
  const familyValue = existing?.family === "o" && family !== "o"
    ? family
    : (existing?.family ?? family);
  const attachment = input.some((value) => value !== "text");
  const toolCall = params.has("tools") || params.has("tool_choice");
  const structuredOutput = params.has("structured_outputs");
  const knowledge = model.knowledge_cutoff?.slice(0, 10) ?? existing?.knowledge;
  const openWeights = Boolean(model.hugging_face_id);
  const cost = prompt !== undefined && completion !== undefined
    ? {
        input: prompt,
        output: completion,
        reasoning: reasoning ? price(model.pricing.internal_reasoning) : undefined,
        cache_read: price(model.pricing.input_cache_read),
        cache_write: price(model.pricing.input_cache_write),
        // v1 audio prices are per token, so time-billed ones stay v2-only.
        ...(TIME_BILLED_AUDIO.has(model.id) ? {} : {
          input_audio: price(model.pricing.audio),
          output_audio: price(model.pricing.audio_output),
        }),
        tiers: costTiers(model, existing),
      }
    : existing?.cost;
  const canonical = existing?.base_model ?? baseModel ?? resolveCanonicalBaseModel(model.id);
  const catalogOutput = isPlaceholderOutputLimit(model) ? undefined : (model.top_provider.max_completion_tokens ?? undefined);
  const labOutput = labOutputLimit(resolveOutputCanonical(model, canonical), context);
  // Other providers (Cloudflare Workers AI, TrustedRouter) share this builder with their own
  // documented or preserved output caps, so only OpenRouter's sync opts in to clamping above lab.
  const clampOutputToLab = options?.clampOutputToLab === true;
  const resolvedOutput = labOutput !== undefined
    ? (catalogOutput === undefined || (clampOutputToLab && catalogOutput >= labOutput)
        ? labOutput
        : (model.endpoint_max_completion_tokens ?? catalogOutput))
    : (catalogOutput
        ?? model.top_provider.max_completion_tokens
        ?? existing?.limit?.output
        ?? context);
  const limit = {
    context,
    input: existing?.limit?.input,
    // Decision models evaluate state without generating completion tokens.
    output: decision ? 0 : (OUTPUT_LIMIT_OVERRIDES[model.id] ?? resolvedOutput),
  };

  if (canonical !== undefined) {
    const canonicalOverride = canonicalBaseModelOverride(model.id);
    return factorBaseModel(
      canonical,
      {
        type,
        name: shouldPreserveFactoredName(model.id, canonical, baseModel, canonicalOverride)
          ? name
          : undefined,
        family: freeFamily(canonical, existing?.family),
        // The lab describes a decision model; don't override it with a generic chat description.
        description: decision ? existing?.description : existing?.description ?? describeModel({
          id: model.id,
          name,
          family: familyValue,
          reasoning,
          tool_call: toolCall,
          structured_output: structuredOutput,
          open_weights: openWeights,
          limit,
          modalities: { input, output },
        }),
        attachment,
        reasoning,
        reasoning_options,
        // Decision models list no parameters; inherit these from the lab instead of reporting false.
        temperature: decision ? undefined : params.has("temperature"),
        tool_call: toolCall,
        structured_output: decision ? undefined : structuredOutput,
        status: openRouterStatus(model, existing?.status),
        interleaved: existing?.interleaved,
        limit,
        modalities: { input, output },
        cost,
      },
      limit,
      existing?.base_model === canonical ? existing.base_model_omit : undefined,
    );
  }

  return {
    type,
    name,
    description: existing?.description ?? (decision ? DECISION_DESCRIPTION : describeModel({
      id: model.id,
      name,
      family: familyValue,
      reasoning,
      tool_call: toolCall,
      structured_output: structuredOutput,
      open_weights: openWeights,
      limit,
      modalities: { input, output },
    })),
    family: familyValue,
    release_date: releaseDate,
    last_updated: releaseDate,
    attachment,
    reasoning,
    reasoning_options,
    temperature: params.has("temperature"),
    tool_call: toolCall,
    structured_output: structuredOutput,
    knowledge,
    open_weights: openWeights,
    status: openRouterStatus(model, existing?.status),
    interleaved: existing?.interleaved,
    cost,
    limit,
    modalities: { input, output },
  } satisfies SyncedFullModel;
}

const EFFORT_ORDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];

function openRouterReasoningOptions(
  reasoning: OpenRouterModel["reasoning"],
  existing?: ExistingModel["reasoning_options"],
): SyncedFullModel["reasoning_options"] {
  if (reasoning === undefined) return undefined;

  const options: NonNullable<SyncedFullModel["reasoning_options"]> = [];
  const efforts = reasoning.supported_efforts === null
    ? ["max", "xhigh", "high", "medium", "low", "minimal", "none"] as const
    : reasoning.supported_efforts;

  if (!reasoning.mandatory && !efforts?.includes("none")) {
    options.push({ type: "toggle" });
  }

  if (efforts !== undefined) {
    // OpenRouter lists efforts from max down; v2 files keep them low to high, and
    // the v2 patch compares them in order.
    const values = (reasoning.mandatory ? efforts.filter((value) => value !== "none") : [...efforts])
      .sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b));
    options.push({ type: "effort", values });
  }

  if (reasoning.supports_max_tokens === true) {
    const existingBudget = existing?.find((option) => option.type === "budget_tokens");
    options.push(existingBudget ?? { type: "budget_tokens" });
  }

  return options;
}

// Routes of a lab model that differ only in price or serving: `:free` (free tier) and
// `:tee` (served in a trusted execution environment). They link to the lab model under
// their own name and price.
const ROUTE_VARIANT_SUFFIX = /:(?:free|tee)$/;

export function resolveCanonicalBaseModel(openrouterID: string) {
  const override = canonicalBaseModelOverride(openrouterID);
  if (override !== undefined) return override;

  const [prefix, ...modelParts] = openrouterID.split("/");
  if (prefix === undefined || modelParts.length === 0) return undefined;
  if (openrouterID.startsWith("~/") || prefix.startsWith("~")) return undefined;

  const canonical = CANONICAL_PROVIDER_PREFIXES[
    prefix.toLowerCase() as keyof typeof CANONICAL_PROVIDER_PREFIXES
  ];
  if (canonical === undefined) return undefined;

  const modelID = modelParts.join("/").replace(ROUTE_VARIANT_SUFFIX, "");
  const candidates = canonicalCandidates(canonical.provider, modelID);
  const match = matchingModelMetadataFile(canonical.metadata, candidates);

  return match === undefined ? undefined : `${canonical.metadata}/${match}`;
}

/**
 * Resolve provider IDs that are not OpenRouter-shaped against the same canonical
 * metadata tree. Exact paths win; bare IDs only resolve when their filename is
 * unique across every metadata provider.
 */
export function resolveModelMetadataBaseModel(modelID: string) {
  const routed = resolveCanonicalBaseModel(modelID);
  if (routed !== undefined) return routed;

  const normalized = modelID.replace(/:free$/, "");
  const ids = modelMetadataIDs();
  const exact = ids.find((candidate) => candidate.toLowerCase() === normalized.toLowerCase());
  if (exact !== undefined) return exact;
  if (normalized.includes("/")) return undefined;

  const lower = normalized.toLowerCase();
  const matches = ids.filter((candidate) => candidate.split("/").at(-1)?.toLowerCase() === lower);
  return matches.length === 1 ? matches[0] : undefined;
}

function labFiles(provider: string) {
  let files = modelMetadataFilesByProvider.get(provider);
  if (files === undefined) {
    try {
      files = new Set(readdirSync(path.join(MODELS_DIR, provider)));
    } catch {
      files = new Set();
    }
    modelMetadataFilesByProvider.set(provider, files);
  }
  return files;
}

function matchingModelMetadataFile(provider: string, candidates: string[]) {
  const files = labFiles(provider);
  for (const candidate of candidates) {
    const expected = `${candidate}.toml`.toLowerCase();
    const match = [...files].find((file) => file.toLowerCase() === expected);
    if (match !== undefined) return match.slice(0, -".toml".length);
  }
  return undefined;
}

function modelMetadataIDs() {
  if (allModelMetadataIDs !== undefined) return allModelMetadataIDs;

  try {
    allModelMetadataIDs = readdirSync(MODELS_DIR, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .flatMap((entry) => {
        return readdirSync(path.join(MODELS_DIR, entry.name))
          .filter((file) => file.endsWith(".toml"))
          .map((file) => `${entry.name}/${file.slice(0, -".toml".length)}`);
      });
  } catch {
    allModelMetadataIDs = [];
  }
  return allModelMetadataIDs;
}

function canonicalBaseModelOverride(openrouterID: string) {
  return CANONICAL_BASE_MODEL_OVERRIDES[
    openrouterID as keyof typeof CANONICAL_BASE_MODEL_OVERRIDES
  ];
}

function shouldPreserveFactoredName(
  modelID: string,
  canonical: string,
  baseModel: string | undefined,
  canonicalOverride: string | undefined,
) {
  if (baseModel !== undefined) return true;
  if (ROUTE_VARIANT_SUFFIX.test(modelID)) return true;
  if (canonicalOverride === canonical) return true;
  const modelSlug = modelID.split("/").slice(1).join("/").replace(ROUTE_VARIANT_SUFFIX, "");
  const canonicalSlug = canonical.split("/").slice(1).join("/");
  return normalizeModelSlug(modelSlug) !== normalizeModelSlug(canonicalSlug);
}

function normalizeModelSlug(value: string) {
  return value.toLowerCase().replaceAll(/[^a-z0-9]/g, "");
}

type BaseModelOverrides = Omit<Partial<SyncedFullModel>, "limit" | "modalities"> & {
  limit?: Partial<SyncedFullModel["limit"]>;
  modalities?: {
    input?: SyncedFullModel["modalities"]["input"];
    output?: SyncedFullModel["modalities"]["output"];
  };
};

// A free route keeps its "<lab family>-free" family on a base_model file; any other family
// there is a stale model fact and is left to the lab.
export function freeFamily(baseModel: string, family: unknown) {
  const lab = modelMetadata(baseModel).family;
  return typeof lab === "string" && family === `${lab}-free` ? (family as ModelFamily) : undefined;
}

export function factorBaseModel(
  modelID: string,
  values: BaseModelOverrides,
  limit?: Partial<SyncedFullModel["limit"]>,
  existingOmit?: string[],
  modelsDir?: string,
): SyncedModel {
  const fitted = fitInputToContext(modelID, limit, modelsDir);
  const omit = existingOmit ?? baseModelOmit(modelID, fitted, modelsDir);
  return {
    base_model: modelID,
    base_model_omit: fitted !== limit && fitted?.input === undefined && !omit?.includes("limit.input")
      ? [...(omit ?? []), "limit.input"]
      : omit,
    ...baseModelOverrides(modelID, values.limit === limit ? { ...values, limit: fitted } : values, modelsDir),
  };
}

// Syncs carry the resolved input limit, which a base_model file inherits from the lab.
// When the host serves a smaller context than that input, the lab's input is dropped
// (omitted, as on new files) and a host-set input is capped at the context.
function fitInputToContext(
  modelID: string,
  limit: Partial<SyncedFullModel["limit"]> | undefined,
  modelsDir?: string,
) {
  if (limit?.input === undefined || limit.context === undefined || limit.input <= limit.context) return limit;
  const baseLimit = modelMetadata(modelID, modelsDir).limit;
  const inherited = isPlainObject(baseLimit) && baseLimit.input === limit.input;
  return { ...limit, input: inherited ? undefined : limit.context };
}

function baseModelOmit(
  modelID: string,
  limit: Partial<SyncedFullModel["limit"]> | undefined,
  modelsDir?: string,
) {
  if (limit === undefined) return undefined;
  const metadata = modelMetadata(modelID, modelsDir);
  const omit: string[] = [];
  const baseLimit = metadata.limit;
  if (
    isPlainObject(baseLimit) &&
    baseLimit.input !== undefined &&
    limit.context !== undefined &&
    limit.input === undefined &&
    baseLimit.context !== limit.context
  ) {
    omit.push("limit.input");
  }

  return omit.length > 0 ? omit : undefined;
}

function baseModelOverrides(
  modelID: string,
  values: BaseModelOverrides,
  modelsDir?: string,
) {
  const metadata = modelMetadata(modelID, modelsDir);
  const result: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(values)) {
    const override = inheritedOverride(value, metadata[key]);
    if (override !== undefined) result[key] = override;
  }

  return result;
}

function inheritedOverride(value: unknown, inherited: unknown): unknown {
  if (value === undefined) return undefined;
  if (sameInheritedValue(value, inherited)) return undefined;
  if (isPlainObject(value) && isPlainObject(inherited)) {
    const overrides = Object.fromEntries(
      Object.entries(value)
        .map(([key, item]) => [key, inheritedOverride(item, inherited[key])])
        .filter(([, item]) => item !== undefined),
    );
    return Object.keys(overrides).length > 0 ? overrides : undefined;
  }
  return stripUndefined(value);
}

function stripUndefined(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripUndefined);
  if (isPlainObject(value)) {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, item]) => item !== undefined)
        .map(([key, item]) => [key, stripUndefined(item)]),
    );
  }
  return value;
}

function sameInheritedValue(value: unknown, inherited: unknown) {
  return stableInheritedValue(value) === stableInheritedValue(inherited);
}

function stableInheritedValue(value: unknown): string {
  if (Array.isArray(value)) {
    const items = value.map(stableInheritedValue);
    const ordered = value.every((item) => item === null || typeof item !== "object")
      ? items.sort()
      : items;
    return `[${ordered.join(",")}]`;
  }
  if (isPlainObject(value)) {
    return `{${Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${stableInheritedValue(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function modelMetadata(modelID: string, modelsDir = MODELS_DIR) {
  const cacheKey = `${modelsDir}\u0000${modelID}`;
  let metadata = modelMetadataByID.get(cacheKey);
  if (metadata === undefined) {
    const filePath = path.join(modelsDir, `${modelID}.toml`);
    metadata = readLabModel(filePath, modelID);
    modelMetadataByID.set(cacheKey, metadata);
  }
  return metadata;
}

function canonicalCandidates(provider: string, modelID: string) {
  const candidates = [modelID];
  if (modelID.endsWith("-fast")) candidates.push(modelID.slice(0, -"-fast".length));

  if (provider === "anthropic") {
    for (const candidate of [...candidates]) {
      candidates.push(candidate.replace(/(claude-[a-z]+-\d+)\.(\d+)/, "$1-$2"));
      candidates.push(candidate.replace(/^claude-3\.5-/, "claude-3-5-"));
    }
  }

  if (provider === "llama") {
    candidates.push(modelID.replace(/^llama-(\d+)-(\d+)/, "llama-$1.$2"));
    candidates.push(modelID.replace(/^llama-(4)-(maverick|scout)$/, "llama-$1-$2-17b"));
  }

  if (provider === "mistral") {
    candidates.push(modelID.replace(/-latest$/, ""));
  }

  if (provider === "minimax") {
    candidates.push(modelID.replace(/^minimax-m/, "MiniMax-M"));
  }

  // Routers hyphenate the version (`lfm-3-1.7b`); Liquid writes it joined (`LFM3-1.7B`).
  if (provider === "liquid") {
    candidates.push(modelID.replace(/^lfm-(\d)/, "lfm$1"));
  }

  return [...new Set(candidates)];
}
