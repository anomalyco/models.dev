import { z } from "zod";

import { MissingReasoningOptionsError } from "../missing-reasoning-options.js";
import type { SyncProvider } from "../index.js";
import { perTokenToPerMillion } from "./inceptron.js";
import { factorBaseModel, modelMetadata, rawLabModel, resolveModelMetadataBaseModel } from "./openrouter.js";

// Both endpoints are public. /api/v1/models is the served catalog in OpenRouter's shape (prices
// per token, context tiers as pricing.overrides); /api/pricing adds what that list leaves out:
// the cache write ratio and peak-hour windows.
// https://docs.orcarouter.ai
const CATALOG_ENDPOINT = "https://api.orcarouter.ai/api/v1/models";
const PRICING_ENDPOINT = "https://api.orcarouter.ai/api/pricing";

// OrcaRouter namespaces that differ from the lab prefixes the metadata resolver knows.
const LAB_PREFIXES: Record<string, string> = { grok: "xai", kimi: "moonshotai" };
// A host context within this fraction of the lab's is the same window rounded (1,000,000 for
// 1,048,576) and is inherited rather than written.
const ROUNDING = 0.05;

const PerTokenPrice = z.string().regex(/^(0|[1-9]\d*)(?:\.\d+)?$/);
// OrcaRouter's own routers (orcarouter/auto, fusion, ...) bill the model they route to and list "-1".
const ListedPrice = z.union([PerTokenPrice, z.literal("-1")]);

const CatalogModel = z.object({
  id: z.string().min(1),
  context_length: z.number().int().positive().nullish(),
  architecture: z.object({
    input_modalities: z.array(z.string()),
    output_modalities: z.array(z.string()),
  }).passthrough(),
  pricing: z.object({
    prompt: ListedPrice,
    completion: ListedPrice,
    input_cache_read: PerTokenPrice.optional(),
    overrides: z.array(z.object({
      min_prompt_tokens: z.number().int().nonnegative(),
      prompt: PerTokenPrice.optional(),
      completion: PerTokenPrice.optional(),
      input_cache_read: PerTokenPrice.optional(),
    }).strict()).optional(),
  }).passthrough(),
  top_provider: z.object({
    max_completion_tokens: z.number().int().positive().nullish(),
  }).passthrough().nullish(),
}).passthrough();

export const CatalogResponse = z.object({
  data: z.array(CatalogModel).min(20, "OrcaRouter returned a truncated catalog"),
}).passthrough().refine(
  (response) => new Set(response.data.map((model) => model.id)).size === response.data.length,
  "OrcaRouter returned duplicate model IDs",
);

const TimeWindow = z.object({
  start: z.string().regex(/^\d{2}:\d{2}$/),
  end: z.string().regex(/^\d{2}:\d{2}$/),
  multiplier: z.number().positive(),
}).strict();

const PricingModel = z.object({
  model_name: z.string().min(1),
  model_ratio: z.number().nonnegative(),
  create_cache_ratio: z.number().positive().optional(),
  timed_pricing: z.object({
    timezone: z.literal("UTC"),
    windows: z.array(TimeWindow).min(1),
  }).passthrough().optional(),
}).passthrough();

export const PricingResponse = z.object({
  data: z.array(PricingModel).min(20, "OrcaRouter returned a truncated pricing list"),
}).passthrough();

type CatalogModel = z.infer<typeof CatalogModel>;
type PricingModel = z.infer<typeof PricingModel>;
export type OrcaRouterModel = CatalogModel & { ratios?: PricingModel };

type Doc = Record<string, unknown>;

export function orcaRouterBaseModel(id: string) {
  const [prefix = "", ...rest] = id.split("/");
  if (prefix === "orcarouter" || rest.length === 0) return undefined;
  return resolveModelMetadataBaseModel([LAB_PREFIXES[prefix] ?? prefix, ...rest].join("/"));
}

/** A chat model: text out only. Image and video generators are out of this sync's scope. */
export function isChatModel(model: CatalogModel) {
  if (model.pricing.prompt === "-1" || model.pricing.completion === "-1") return false;
  const output = model.architecture.output_modalities;
  return output.length === 1 && output[0] === "text" && model.architecture.input_modalities.includes("text");
}

// The host's per-token strings carry float noise ("0.0000003799999996"); prices are kept to 6 decimals.
const round = (value: number) => Math.round(value * 1e6) / 1e6;
const perMillion = (value: string | undefined) => (value === undefined ? undefined : round(perTokenToPerMillion(value)));

/**
 * Context tiers as v1 cost tiers, which the runner writes as `when = { context = { gt = N } }` overrides.
 * The catalog's `min_prompt_tokens` is OpenRouter's "strictly greater than", and the host's /v1/models
 * tiers agree (the band below a tier has `max_input_tokens` equal to the same number). A tier priced
 * the same as the band before it changes nothing and is left out.
 */
export function contextTiers(model: CatalogModel) {
  const tiers: Array<{ tier: { type: "context"; size: number }; input: number; output: number; cache_read?: number }> = [];
  let previous = { prompt: model.pricing.prompt, completion: model.pricing.completion, read: model.pricing.input_cache_read };
  for (const tier of [...(model.pricing.overrides ?? [])].sort((a, b) => a.min_prompt_tokens - b.min_prompt_tokens)) {
    const current = {
      prompt: tier.prompt ?? previous.prompt,
      completion: tier.completion ?? previous.completion,
      read: tier.input_cache_read ?? previous.read,
    };
    if (current.prompt === previous.prompt && current.completion === previous.completion && current.read === previous.read) continue;
    const read = perMillion(current.read);
    tiers.push({
      tier: { type: "context", size: tier.min_prompt_tokens },
      input: perMillion(current.prompt)!,
      output: perMillion(current.completion)!,
      ...(read === undefined ? {} : { cache_read: read }),
    });
    previous = current;
  }
  return tiers.length > 0 ? tiers : undefined;
}

/**
 * Catalog tiers carry no cache write, and none at all on models whose cache prices are hand-authored
 * from the lab's list; those come from the file's tier at the same threshold.
 */
function withAuthoredTierCache(
  tiers: ReturnType<typeof contextTiers>,
  authored: Array<{ tier?: { size?: number }; cache_read?: number; cache_write?: number }> | undefined,
) {
  return tiers?.map((tier) => {
    const match = authored?.find((item) => item.tier?.size === tier.tier.size);
    return {
      ...tier,
      ...(tier.cache_read === undefined && match?.cache_read !== undefined ? { cache_read: match.cache_read } : {}),
      ...(match?.cache_write === undefined ? {} : { cache_write: match.cache_write }),
    };
  });
}

/** Peak-hour windows as one v2 multiplier per factor. Every day: the host states no weekday condition. */
export function peakMultipliers(ratios: PricingModel | undefined) {
  const windows = ratios?.timed_pricing?.windows;
  if (windows === undefined) return undefined;
  const byFactor = new Map<number, Doc[]>();
  for (const window of windows) {
    if (window.multiplier === 1) continue;
    const hours = window.end > window.start
      ? { all: [{ utc_hours: { gte: window.start } }, { utc_hours: { lt: window.end } }] }
      : { any: [{ utc_hours: { gte: window.start } }, { utc_hours: { lt: window.end } }] };
    byFactor.set(window.multiplier, [...(byFactor.get(window.multiplier) ?? []), hours]);
  }
  const multipliers = [...byFactor].map(([factor, hours]) => ({
    when: hours.length === 1 ? hours[0] : { any: hours },
    factor,
  }));
  return multipliers.length > 0 ? multipliers : undefined;
}

/**
 * The file's multipliers with time-of-day ones replaced by the host's peak windows. Service-tier and
 * other multipliers are hand-authored and kept.
 */
function withPeakMultipliers(peak: Doc[] | undefined) {
  return (current: unknown) => {
    const kept = (Array.isArray(current) ? current : []).filter((item) => !/"utc_(hours|days)"/.test(JSON.stringify(item)));
    const merged = [...kept, ...(peak ?? [])];
    return merged.length > 0 ? merged : undefined;
  };
}

/** A host context noticeably below the lab's; one equal to the lab's up to rounding is inherited. */
function smallerLimit(host: number | null | undefined, lab: unknown) {
  if (host == null || typeof lab !== "number") return undefined;
  return host < lab * (1 - ROUNDING) ? host : undefined;
}

/** Both public endpoints, unauthenticated. */
export async function fetchOrcaRouterModels(fetcher: typeof fetch = fetch) {
  const get = async (url: string) => {
    const response = await fetcher(url, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`OrcaRouter request failed: ${url} ${response.status} ${response.statusText}`);
    return response.json() as Promise<unknown>;
  };
  const [catalog, pricing] = await Promise.all([get(CATALOG_ENDPOINT), get(PRICING_ENDPOINT)]);
  return { catalog, pricing };
}

export const orcarouter = {
  id: "orcarouter",
  name: "OrcaRouter",
  modelsDir: "providers/orcarouter/models",
  // The public list leaves out some served models (OrcaRouter's own routers among them), so a file
  // missing from it is kept and reported rather than removed.
  deleteMissing: false,
  // A new reasoning model opens a missing-model issue (see translateModel); models without a lab file
  // are only listed in the notices, as most are dated snapshots the catalog doesn't carry.
  fetchModels: () => fetchOrcaRouterModels(),
  parseModels(raw) {
    const { catalog, pricing } = raw as { catalog: unknown; pricing: unknown };
    const ratios = new Map(PricingResponse.parse(pricing).data.map((model) => [model.model_name, model]));
    return CatalogResponse.parse(catalog).data
      .filter(isChatModel)
      .map((model) => ({ ...model, ratios: ratios.get(model.id) }));
  },
  sourceID(model) {
    return model.id.startsWith("orcarouter/") ? undefined : model.id;
  },
  skippedNotice(ids) {
    return ids.length === 0 ? [] : [`OrcaRouter models without a lab file to base on: ${ids.join(", ")}`];
  },
  missingNotice(paths) {
    return paths.length === 0 ? [] : [`Kept, though absent from OrcaRouter's public list: ${paths.join(", ")}`];
  },
  translateModel(model, context) {
    const existing = context.authored(model.id);
    const baseModel = existing?.base_model ?? orcaRouterBaseModel(model.id);
    if (baseModel === undefined) return undefined;
    const lab = modelMetadata(baseModel) as { type?: string; reasoning?: boolean; limit?: { context?: number; output?: number } };
    // Image, video and decision models on chat-shaped rows are left to hand-authored files.
    if ((lab.type ?? "chat") !== "chat") return undefined;

    const input = perMillion(model.pricing.prompt)!;
    const ratio = model.ratios?.create_cache_ratio;
    const cost = existing?.cost;
    // Only the context is synced. Output caps stay as authored: the host's max_completion_tokens is
    // often a rounded share of the context rather than a cap it enforces.
    // A context below the host's own price tiers can't be the served window (a 32,768 context with a
    // band above 128,000); the lab's is kept and the mismatch reported.
    const tiers = contextTiers(model);
    const listedContext = smallerLimit(model.context_length, lab.limit?.context);
    const unreachable = listedContext !== undefined && (tiers ?? []).some((tier) => tier.tier.size >= listedContext);
    const contextLimit = unreachable ? undefined : listedContext;
    const outputLimit = existing?.limit?.output;
    const limit = contextLimit === undefined && outputLimit === undefined
      ? undefined
      : { context: contextLimit, output: outputLimit };
    const built = factorBaseModel(baseModel, {
      // Display name, family and status are curated (free variants, scheduled retirements).
      name: existing?.name,
      family: existing?.family,
      status: existing?.status,
      // Service-tier modes (fast, priority) are hand-authored.
      experimental: existing?.experimental,
      cost: {
        input,
        output: perMillion(model.pricing.completion)!,
        cache_read: perMillion(model.pricing.input_cache_read) ?? cost?.cache_read,
        // The catalog lists no write price; /api/pricing gives it as a ratio of the input price.
        cache_write: ratio === undefined ? cost?.cache_write : round(input * ratio),
        // Audio prices aren't in the catalog.
        input_audio: cost?.input_audio,
        output_audio: cost?.output_audio,
        // A catalog without tiers leaves the file's.
        tiers: withAuthoredTierCache(tiers, cost?.tiers) ?? cost?.tiers,
      },
      ...(limit === undefined ? {} : { limit }),
    }, contextLimit === undefined ? undefined : { context: contextLimit });

    const v2Set: Record<string, unknown> = { "cost.multipliers": withPeakMultipliers(peakMultipliers(model.ratios)) };
    const header = "# Generated by bun models:sync orcarouter from https://api.orcarouter.ai/api/v1/models and\n"
      + "# https://api.orcarouter.ai/api/pricing (prices in USD per million tokens).\n";
    if (existing === undefined) {
      // Neither endpoint says how a route turns reasoning on, off or up: supported_parameters lists
      // `reasoning` and `reasoning_effort` on every reasoner, and the host's earlier model in a family
      // often takes other levels (GPT-6.1 Sol has no "none" where GPT-6 Sol does). A new reasoning model
      // waits for researched controls instead of guessed ones.
      if (lab.reasoning === true) {
        throw new MissingReasoningOptionsError(model.id, "OrcaRouter's catalog doesn't state this model's reasoning controls; research and author them");
      }
      // A model the catalog keeps out of v1 is kept out on this host too.
      if (rawLabModel(baseModel)?.v2_only === true) v2Set.v2_only = true;
    }
    const notices = unreachable
      ? [`${model.id}: context_length ${model.context_length} is below its own price tiers; kept the lab's context`]
      : undefined;
    return { id: model.id, model: built, header, v2Set, notices };
  },
} satisfies SyncProvider<OrcaRouterModel>;
