import { z } from "zod";

import { MissingReasoningOptionsError } from "../missing-reasoning-options.js";
import type { SyncProvider } from "../index.js";
import { UtcDayV2, UtcDayV2Values } from "../../schema-v2.js";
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

const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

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
  // OrcaRouter's own statement of what its Chat Completions endpoint does with reasoning (see
  // HostReasoning). Checked per model, so one malformed object only skips that model.
  reasoning: z.unknown().optional(),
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
  // The UTC weekdays the window applies on (DeepSeek V4.1 Flash: mon to fri); absent means every day.
  days: z.array(UtcDayV2).min(1).optional(),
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

/**
 * The per-model `reasoning` object, in OpenRouter's shape plus `toggle_field` and `reasoning_field`.
 * Absent on models the host hasn't described.
 */
const HostReasoning = z.object({
  // No request field turns thinking off.
  mandatory: z.boolean(),
  // reasoning_effort values that change something on this host; "none" turns thinking off.
  supported_efforts: z.array(z.enum(EFFORTS)).nullish(),
  // The request field that turns thinking on and off when "none" doesn't (e.g. `thinking.type`).
  toggle_field: z.string().min(1).nullish(),
  // The response field Chat Completions returns reasoning text in (e.g. `reasoning_content`).
  reasoning_field: z.enum(["reasoning_content", "reasoning_details"]).nullish(),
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
 * Peak-hour windows as one v2 multiplier per factor. A window's `days` adds `utc_days` (once for the
 * factor when all its windows list the same days); a window without `days` applies every day. A window
 * with `days` that crosses midnight is ambiguous (which day's hours after midnight?) and throws.
 */
export function peakMultipliers(ratios: PricingModel | undefined) {
  const windows = ratios?.timed_pricing?.windows;
  if (windows === undefined) return undefined;
  const byFactor = new Map<number, Array<{ hours: Doc; days: UtcDayV2[] | undefined }>>();
  for (const window of windows) {
    if (window.multiplier === 1) continue;
    if (window.days !== undefined && window.end <= window.start) {
      throw new Error(`${ratios!.model_name}: peak window ${window.start}-${window.end} with days crosses midnight`);
    }
    if (window.days !== undefined && new Set(window.days).size !== window.days.length) {
      throw new Error(`${ratios!.model_name}: peak window ${window.start}-${window.end} repeats a day: ${window.days.join(", ")}`);
    }
    const hours = window.end > window.start
      ? { all: [{ utc_hours: { gte: window.start } }, { utc_hours: { lt: window.end } }] }
      : { any: [{ utc_hours: { gte: window.start } }, { utc_hours: { lt: window.end } }] };
    const listed = window.days === undefined ? undefined : UtcDayV2Values.filter((day) => window.days!.includes(day));
    const days = listed === undefined || listed.length === UtcDayV2Values.length ? undefined : listed;
    byFactor.set(window.multiplier, [...(byFactor.get(window.multiplier) ?? []), { hours, days }]);
  }
  const multipliers = [...byFactor].map(([factor, list]) => {
    const key = (days: UtcDayV2[] | undefined) => JSON.stringify(days ?? null);
    if (list.every((item) => key(item.days) === key(list[0]!.days))) {
      const hours = list.length === 1 ? list[0]!.hours : { any: list.map((item) => item.hours) };
      const days = list[0]!.days;
      return { when: days === undefined ? hours : { utc_days: { in: days }, ...hours }, factor };
    }
    const conditions = list.map((item) => (item.days === undefined ? item.hours : { all: [{ utc_days: { in: item.days } }, item.hours] }));
    return { when: { any: conditions }, factor };
  });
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

/**
 * The host's `reasoning` object as catalog controls, or undefined when it doesn't say how to turn
 * thinking off on a model that can be turned off.
 * - "none" among the levels: effort only, "none" is the off switch.
 * - other levels and a `toggle_field`: toggle (on that field) plus the levels.
 * - only a `toggle_field`: toggle alone.
 * - `mandatory`: the levels (if any) and no toggle; always on with none.
 */
export function orcaRouterReasoning(raw: unknown) {
  // A missing, partial or differently shaped object leaves the model to the missing-model path.
  const parsed = HostReasoning.safeParse(raw);
  if (!parsed.success) return undefined;
  const reasoning = parsed.data;
  const reasoningField = reasoning.reasoning_field ?? undefined;
  const efforts = [...new Set(reasoning.supported_efforts ?? [])]
    .sort((a, b) => EFFORTS.indexOf(a) - EFFORTS.indexOf(b));
  const effort = efforts.length > 0 ? [{ type: "effort" as const, values: efforts }] : [];
  const levels = efforts.length > 0 ? `# Effort: reasoning_effort = ${efforts.join("|")}.\n` : "";
  const source = "# Reasoning controls: https://api.orcarouter.ai/api/v1/models (reasoning).\n";
  if (reasoning.mandatory) {
    if (efforts.includes("none")) return undefined;
    return { options: effort, header: `${source}${levels}# Always on: no request field turns thinking off.\n`, reasoningField };
  }
  if (efforts.includes("none")) return { options: effort, header: source + levels, reasoningField };
  if (reasoning.toggle_field == null) return undefined;
  return {
    options: [{ type: "toggle" as const }, ...effort],
    header: `${source}# Toggle: ${reasoning.toggle_field}.\n${levels}`,
    reasoningField,
  };
}

export const orcarouter = {
  id: "orcarouter",
  name: "OrcaRouter",
  modelsDir: "providers/orcarouter/models",
  // The public list leaves out some served models (OrcaRouter's own routers among them), so a file
  // missing from it is kept and reported rather than removed.
  deleteMissing: false,
  // A new reasoning model without stated controls opens a missing-model issue; models without a lab file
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
    return ids.length === 0 ? [] : [`OrcaRouter models not created (no lab file to base on, or a preview ID): ${ids.join(", ")}`];
  },
  missingNotice(paths) {
    return paths.length === 0 ? [] : [`Kept, though absent from OrcaRouter's public list: ${paths.join(", ")}`];
  },
  translateModel(model, context) {
    const existing = context.authored(model.id);
    // OrcaRouter sync doesn't create new preview IDs on this host, as asked in the #15001 review. Preview
    // files already authored for OrcaRouter keep their price updates.
    if (existing === undefined && model.id.endsWith("-preview")) return undefined;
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
        cache_read: perMillion(model.pricing.input_cache_read),
        // Prices follow the host's lists exactly: a price they don't list is removed. The catalog has no
        // write price; /api/pricing gives it as a ratio of the input price.
        cache_write: ratio === undefined ? undefined : round(input * ratio),
        // Audio prices aren't in the catalog.
        input_audio: cost?.input_audio,
        output_audio: cost?.output_audio,
        // Context tiers as the catalog lists them; a tier it no longer lists is removed.
        tiers,
      },
      ...(limit === undefined ? {} : { limit }),
    }, contextLimit === undefined ? undefined : { context: contextLimit });

    const v2Set: Record<string, unknown> = { "cost.multipliers": withPeakMultipliers(peakMultipliers(model.ratios)) };
    // Input formats are curated (the catalog only lists generic kinds such as "image" and "video"); a file's
    // modalities override is kept verbatim, as the v1 view would factor its MIME list away against the lab's.
    const modalities = context.v2?.(model.id)?.modalities;
    if (modalities !== undefined) {
      (built as { modalities?: unknown }).modalities = context.existing(model.id)?.modalities;
      v2Set.modalities = modalities;
    }
    let header = "# Generated by bun models:sync orcarouter from https://api.orcarouter.ai/api/v1/models and\n"
      + "# https://api.orcarouter.ai/api/pricing (prices in USD per million tokens).\n";
    if (existing === undefined) {
      // A new reasoning model takes the controls the host states in `reasoning`. Without them it waits
      // for researched ones: supported_parameters lists `reasoning_effort` on every reasoner, and the
      // host's earlier model in a family often takes other levels (GPT-6.1 Sol has no "none" where
      // GPT-6 Sol does). Existing files keep their authored controls.
      if (lab.reasoning === true) {
        const controls = orcaRouterReasoning(model.reasoning);
        if (controls === undefined) {
          throw new MissingReasoningOptionsError(model.id, "OrcaRouter's catalog doesn't state this model's reasoning controls; research and author them");
        }
        (built as { reasoning_options?: unknown }).reasoning_options = controls.options;
        header += controls.header;
        const field = controls.reasoningField;
        // v1's `interleaved`, which the runner writes as `[api.chat-completions] compatibility.reasoning_field`.
        if (field != null) (built as { interleaved?: unknown }).interleaved = { field };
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
