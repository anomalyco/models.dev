import { z } from "zod";

import type { ExistingModel, SyncProvider, SyncedModel } from "../index.js";
import { MissingReasoningOptionsError } from "../missing-reasoning-options.js";
import { factorBaseModel, modelMetadata, rawLabModel, resolveModelMetadataBaseModel } from "./openrouter.js";

// Public, unauthenticated catalog endpoint. Without a key, GET /v1/models returns the full public
// text-model catalog with Chat Completions prices (already USD per million tokens), context/output
// limits, long-context pricing tiers, and per-model tools/reasoning/structured_output flags.
// https://inference.fluence.cloud/docs
const API_ENDPOINT = "https://api.fluence.cloud/v1/models";
const MIN_MODELS = 20;

// Model IDs whose lab slug differs from the canonical openrouter resolver table.
const BASE_MODEL_ALIASES: Record<string, string> = {
  "meta-llama/llama-4-maverick": "meta/llama-4-maverick-17b-instruct",
  "meta-llama/llama-4-scout": "meta/llama-4-scout-17b-instruct",
  "qwen/qwen3-coder": "alibaba/qwen3-coder-480b-a35b-instruct",
};

const DecimalPrice = z.string().regex(/^(0|[1-9]\d*)(?:\.\d+)?$/);

const Pricing = z
  .object({
    input: DecimalPrice,
    output: DecimalPrice,
    cache_read: DecimalPrice.nullish(),
    cache_write: DecimalPrice.nullish(),
    cache_write_1h: DecimalPrice.nullish(),
  })
  .passthrough();

const PricingTier = z
  .object({
    above_input_tokens: z.number().int().nonnegative(),
    pricing: Pricing,
  })
  .passthrough();

const ProtocolLimit = z
  .object({
    context_length: z.number().int().positive().nullish(),
    max_output_tokens: z.number().int().positive().nullish(),
  })
  .passthrough();

const ProtocolPricing = z
  .object({
    pricing: Pricing,
    pricing_tiers: z.array(PricingTier).optional(),
    context_length: z.number().int().positive().nullish(),
  })
  .passthrough();

export const FluenceModel = z
  .object({
    id: z.string().min(1),
    object: z.literal("model").optional(),
    context_length: z.number().int().positive().nullish(),
    max_output_tokens: z.number().int().positive().nullish(),
    protocol_limits: z.record(ProtocolLimit).optional(),
    pricing: Pricing.nullish(),
    pricing_tiers: z.array(PricingTier).optional(),
    pricing_status: z.string().optional(),
    protocols: z.array(z.string()).optional(),
    protocol_pricing: z.record(ProtocolPricing).optional(),
    tools: z.boolean().optional(),
    reasoning: z.boolean().optional(),
    structured_output: z.boolean().optional(),
  })
  .passthrough();

export const FluenceResponse = z
  .object({
    object: z.literal("list"),
    data: z.array(FluenceModel).min(MIN_MODELS, "Fluence returned a truncated catalog"),
  })
  .passthrough()
  .refine(
    (response) => new Set(response.data.map((model) => model.id)).size === response.data.length,
    "Fluence returned duplicate model IDs",
  );

export type FluenceModel = z.infer<typeof FluenceModel>;
type Pricing = z.infer<typeof Pricing>;

/** Round USD/MTok decimal strings to 6 decimal places to strip floating-point noise. */
function roundPrice(raw: string | null | undefined): number | undefined {
  if (raw === null || raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return undefined;
  return Math.round(value * 1_000_000) / 1_000_000;
}

export function fluenceBaseModel(id: string): string | undefined {
  if (id.startsWith("~") || id.startsWith("fluence/")) return undefined;
  return BASE_MODEL_ALIASES[id] ?? resolveModelMetadataBaseModel(id);
}

/** Resolve Chat Completions pricing block, preferring protocol_pricing["chat/completions"]. */
function chatPricingBlock(model: FluenceModel) {
  const perProtocol = model.protocol_pricing?.["chat/completions"];
  const pricing = perProtocol?.pricing ?? model.pricing ?? undefined;
  const tiers = perProtocol?.pricing_tiers ?? model.pricing_tiers ?? [];
  return pricing === undefined ? undefined : { pricing, tiers };
}

/** Resolve Chat Completions limits, preferring protocol_limits["chat/completions"]. */
function chatLimits(model: FluenceModel) {
  const perProtocol = model.protocol_limits?.["chat/completions"];
  const context = perProtocol?.context_length ?? model.context_length ?? undefined;
  const output = perProtocol?.max_output_tokens ?? model.max_output_tokens ?? undefined;
  return { context, output };
}

/** Eligible rows serve Chat Completions with valid pricing and positive limits (excluding rolling `~` aliases). */
export function isEligibleChatModel(model: FluenceModel): boolean {
  if (model.id.startsWith("~") || model.id.startsWith("fluence/")) return false;
  if (!(model.protocols ?? []).includes("chat/completions")) return false;
  const block = chatPricingBlock(model);
  if (block === undefined) return false;
  const input = roundPrice(block.pricing.input);
  const output = roundPrice(block.pricing.output);
  if (input === undefined || output === undefined) return false;
  const limits = chatLimits(model);
  return limits.context !== undefined && limits.context > 0 && limits.output !== undefined && limits.output > 0;
}

interface BandRates {
  input: number;
  output: number;
  cache_read?: number;
  cache_write?: number;
  cache_write_1h?: number;
}

/**
 * Convert one Fluence pricing band into catalog rates:
 * - `cache_read` is emitted only when it is a genuine discount (< input and > 0).
 * - `cache_write` is emitted only alongside a genuine cache read discount and when > input.
 * - `cache_write_1h` is recorded only when strictly greater than `cache_write` (distinct 1h TTL).
 */
export function parseBandRates(pricing: Pricing): BandRates | undefined {
  const input = roundPrice(pricing.input);
  const output = roundPrice(pricing.output);
  if (input === undefined || output === undefined) return undefined;

  const rawRead = roundPrice(pricing.cache_read);
  const cacheRead = rawRead !== undefined && rawRead > 0 && rawRead < input ? rawRead : undefined;

  const rawWrite = roundPrice(pricing.cache_write);
  const cacheWrite = cacheRead !== undefined && rawWrite !== undefined && rawWrite > input ? rawWrite : undefined;

  const rawWrite1h = roundPrice(pricing.cache_write_1h);
  const cacheWrite1h =
    cacheWrite !== undefined && rawWrite1h !== undefined && rawWrite1h > cacheWrite ? rawWrite1h : undefined;

  return {
    input,
    output,
    ...(cacheRead === undefined ? {} : { cache_read: cacheRead }),
    ...(cacheWrite === undefined ? {} : { cache_write: cacheWrite }),
    ...(cacheWrite1h === undefined ? {} : { cache_write_1h: cacheWrite1h }),
  };
}

function sameBandRates(a: BandRates, b: BandRates): boolean {
  return (
    a.input === b.input
    && a.output === b.output
    && a.cache_read === b.cache_read
    && a.cache_write === b.cache_write
    && a.cache_write_1h === b.cache_write_1h
  );
}

/**
 * Build context-tiered pricing bands from `pricing_tiers`.
 * Fluence documents that `above_input_tokens` is strictly greater than (input equal to the
 * threshold pays the tier below), which matches models.dev's `context > N` tiers.
 * Unreachable bands (>= effective context) and no-op bands equal to the previous band are skipped.
 */
export function fluenceContextTiers(
  base: BandRates,
  rawTiers: readonly z.infer<typeof PricingTier>[],
  effectiveContext: number,
) {
  const tiers: Array<{
    tier: { type: "context"; size: number };
    input: number;
    output: number;
    cache_read?: number;
    cache_write?: number;
    cache_write_1h?: number;
  }> = [];
  let previous = base;
  const sorted = [...rawTiers].sort((a, b) => a.above_input_tokens - b.above_input_tokens);

  for (const tier of sorted) {
    if (tier.above_input_tokens <= 0 || tier.above_input_tokens >= effectiveContext) continue;
    const rates = parseBandRates(tier.pricing);
    if (rates === undefined) continue;
    if (sameBandRates(rates, previous)) continue;
    tiers.push({
      tier: { type: "context", size: tier.above_input_tokens },
      input: rates.input,
      output: rates.output,
      ...(rates.cache_read === undefined ? {} : { cache_read: rates.cache_read }),
      ...(rates.cache_write === undefined ? {} : { cache_write: rates.cache_write }),
      ...(rates.cache_write_1h === undefined ? {} : { cache_write_1h: rates.cache_write_1h }),
    });
    previous = rates;
  }

  return tiers;
}

export async function fetchFluenceModels(fetcher: typeof fetch = fetch) {
  const response = await fetcher(API_ENDPOINT, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) {
    throw new Error(`Fluence catalog request failed: ${response.status} ${response.statusText}`);
  }
  return response.json() as Promise<unknown>;
}

/**
 * Fluence's public `/v1/models` returns 300+ models and exposes only a boolean `reasoning` flag
 * (not per-model effort levels or toggle wire paths), so this sync updates curated TOMLs
 * (`skipCreates: true`) without auto-creating unresearched reasoning models or flooding
 * missing-model issues (`trackMissingModels: false`). Dynamic supply routing can temporarily
 * hide models, so entries absent from one response are kept and reported for manual review
 * (`deleteMissing: false`).
 */
export const fluence = {
  id: "fluence",
  name: "Fluence",
  modelsDir: "providers/fluence/models",
  skipCreates: true,
  trackMissingModels: false,
  deleteMissing: false,
  fetchModels: () => fetchFluenceModels(),
  parseModels(raw) {
    return FluenceResponse.parse(raw).data;
  },
  sourceID(model) {
    return isEligibleChatModel(model) ? model.id : undefined;
  },
  skippedNotice(ids) {
    const mapped = ids.filter((id) => {
      const base = fluenceBaseModel(id);
      if (base === undefined) return false;
      const lab = modelMetadata(base) as { type?: string };
      return (lab.type ?? "chat") === "chat";
    });
    return mapped.length === 0 ? [] : [`Fluence chat models with a lab base_model not yet curated: ${mapped.join(", ")}`];
  },
  missingNotice(paths) {
    return paths.map((file) => `Fluence public /v1/models did not list ${file}; kept for manual review.`);
  },
  translateModel(model, context) {
    if (!isEligibleChatModel(model)) return undefined;
    const authored = context.authored(model.id);
    const existing = context.existing(model.id);
    if (authored === undefined || existing === undefined) return undefined;

    // During upstream outages Fluence marks last-good prices stale; keep the file untouched.
    if (model.pricing_status === "stale") {
      return {
        id: model.id,
        model: authored as SyncedModel,
        notices: [`Fluence ${model.id} returned pricing_status="stale"; kept existing file.`],
      };
    }

    if (existing.reasoning === true && existing.reasoning_options === undefined) {
      throw new MissingReasoningOptionsError(
        model.id,
        "Fluence /v1/models exposes no reasoning controls; author capabilities.reasoning controls before syncing",
      );
    }

    const baseModel = authored.base_model ?? fluenceBaseModel(model.id);
    if (baseModel === undefined) return undefined;
    const lab = modelMetadata(baseModel) as {
      type?: string;
      limit?: { context?: number; input?: number; output?: number };
    };
    if ((lab.type ?? "chat") !== "chat") return undefined;

    const block = chatPricingBlock(model)!;
    const baseRates = parseBandRates(block.pricing);
    if (baseRates === undefined) return undefined;

    // Limits never exceed the lab model's limits, and output is capped at context.
    const rawLimits = chatLimits(model);
    const labContext = lab.limit?.context;
    const labOutput = lab.limit?.output;
    const contextLimit = labContext !== undefined ? Math.min(rawLimits.context!, labContext) : rawLimits.context!;
    const outputLimit = Math.min(
      labOutput !== undefined ? Math.min(rawLimits.output!, labOutput) : rawLimits.output!,
      contextLimit,
    );
    const limit = { context: contextLimit, output: outputLimit };

    // Drop inherited limit.input via base_model_omit when host context is below lab's limit.input.
    const rawLab = rawLabModel(baseModel) as { limit?: { input?: number } } | undefined;
    const labInput = rawLab?.limit?.input;
    const otherOmits = (authored.base_model_omit ?? []).filter((entry) => entry !== "limit.input");
    const nextOmit = labInput !== undefined && labInput > contextLimit ? [...otherOmits, "limit.input"] : otherOmits;

    const fullTiers = fluenceContextTiers(baseRates, block.tiers, contextLimit);
    if (baseRates.output < baseRates.input || fullTiers.some((tier) => tier.output < tier.input)) {
      return {
        id: model.id,
        model: authored as SyncedModel,
        notices: [`Fluence ${model.id} returned inverted output-below-input pricing; kept existing file.`],
      };
    }
    const v1Tiers = fullTiers.map(({ cache_write_1h: _1h, ...tier }) => tier);

    const built = factorBaseModel(
      baseModel,
      {
        name: authored.name,
        family: authored.family,
        status: authored.status,
        experimental: authored.experimental,
        tool_call: model.tools,
        structured_output: model.structured_output ?? authored.structured_output,
        limit,
        cost: {
          input: baseRates.input,
          output: baseRates.output,
          ...(baseRates.cache_read === undefined ? {} : { cache_read: baseRates.cache_read }),
          ...(baseRates.cache_write === undefined ? {} : { cache_write: baseRates.cache_write }),
          ...(v1Tiers.length === 0 ? {} : { tiers: v1Tiers }),
        },
      },
      limit,
      nextOmit,
    );

    const hasCacheRead = baseRates.cache_read !== undefined || fullTiers.some((tier) => tier.cache_read !== undefined);
    const currentV2 = context.v2?.(model.id) as
      | {
          modalities?: unknown;
          capabilities?: {
            cache?: { explicit?: { ttl?: string[] } };
            tools?: Record<string, unknown>;
          };
        }
      | undefined;
    const currentCache = currentV2?.capabilities?.cache;
    // Fluence documents explicit 5m/1h cache TTL marks for Claude models (https://inference.fluence.cloud/docs#prompt-caching).
    const isAnthropic = model.id.startsWith("anthropic/");
    const supports1hTtl =
      isAnthropic
      || (Array.isArray(currentCache?.explicit?.ttl) && currentCache.explicit.ttl.includes("1h"));
    const v2Set: Record<string, unknown> = {
      // Preserve authored cache details when cache_read is active; deterministically restore
      // Claude's documented explicit 5m/1h TTLs if cache_read returns after a transient absence,
      // and clear stale cache capability when inactive.
      "capabilities.cache": (current: unknown) => {
        if (!hasCacheRead) return undefined;
        if (current !== null && typeof current === "object") return current;
        return isAnthropic ? { implicit: true, explicit: { ttl: ["5m", "1h"] } } : { implicit: true };
      },
    };

    // Preserve curated [modalities] overrides (e.g. dropping audio/video/PDF inputs that Fluence refuses).
    if (currentV2?.modalities !== undefined) {
      (built as { modalities?: unknown }).modalities = context.existing(model.id)?.modalities;
      v2Set.modalities = currentV2.modalities;
    }

    // Preserve curated capabilities.tools details (such as choice = ["auto", "none"]) while tools remain supported.
    const currentTools = currentV2?.capabilities?.tools;
    if (
      model.tools !== false
      && currentTools !== undefined
      && Object.keys(currentTools).some((key) => key !== "supported")
    ) {
      v2Set["capabilities.tools"] = { ...currentTools, supported: true };
    }

    // Multi-TTL cache writes (5m and 1h) live in v2 as an object on models with documented 5m/1h TTLs;
    // other models keep scalar cache_write.
    if (baseRates.cache_write !== undefined) {
      v2Set["cost.text.input.cache.write"] =
        supports1hTtl && baseRates.cache_write_1h !== undefined
          ? { "5m": baseRates.cache_write, "1h": baseRates.cache_write_1h }
          : baseRates.cache_write;
    }

    // Apply multi-TTL or scalar cache writes onto context overrides where present.
    if (fullTiers.some((tier) => tier.cache_write !== undefined)) {
      const writeBySize = new Map(
        fullTiers
          .filter((tier) => tier.cache_write !== undefined)
          .map((tier) => [
            tier.tier.size,
            supports1hTtl && tier.cache_write_1h !== undefined
              ? { "5m": tier.cache_write!, "1h": tier.cache_write_1h }
              : tier.cache_write!,
          ]),
      );
      v2Set["cost.text.input.overrides"] = (current: unknown) => {
        if (!Array.isArray(current)) return current;
        return current.map((override) => {
          if (override === null || typeof override !== "object") return override;
          const entry = override as Record<string, any>;
          const size = entry.when?.context?.gt ?? entry.when?.context?.gte;
          const write = typeof size === "number" ? writeBySize.get(size) : undefined;
          if (write === undefined || entry.cache === undefined) return override;
          return { ...entry, cache: { ...entry.cache, write } };
        });
      };
    }

    return { id: model.id, model: built, v2Set };
  },
} satisfies SyncProvider<FluenceModel>;
