import { z } from "zod";

import type { ExistingModel, SyncProvider, SyncedModel } from "../index.js";
import { MissingReasoningOptionsError } from "../missing-reasoning-options.js";

const PRICING_ENDPOINT = "https://api.beatapi.io/v1/pricing";

// BeatAPI's /v1/pricing names Claude Haiku 5.5's >100k tier `long_context`
// (matching Anthropic's 5x tier above 100k tokens). Unknown `long-context`
// models fail closed rather than guessing a threshold.
export const LONG_CONTEXT_THRESHOLDS: Record<string, number> = {
  "claude-haiku-5-5": 100_000,
};

export const BeatApiPricingSpec = z
  .object({
    id: z.string().min(1),
    spec: z.string().min(1),
    beatapiUsd: z.number().finite().nonnegative(),
  })
  .passthrough();

export const BeatApiPricingGroup = z
  .object({
    model: z.string().min(1),
    category: z.string().min(1),
    specs: z.array(BeatApiPricingSpec).min(1),
  })
  .passthrough();

export const BeatApiPricingResponse = z
  .object({
    data: z
      .object({
        checkedAt: z.string().optional(),
        currency: z.literal("USD"),
        groups: z.array(BeatApiPricingGroup).min(1, "BeatAPI pricing catalog is empty"),
      })
      .passthrough(),
  })
  .passthrough();

export type BeatApiPricingSpec = z.infer<typeof BeatApiPricingSpec>;
export type BeatApiPricingGroup = z.infer<typeof BeatApiPricingGroup>;

interface PriceBucket {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  cacheWrite1h?: number;
}

export interface ParsedBeatApiTier {
  size: number;
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  cacheWrite1h?: number;
}

export interface ParsedBeatApiCost {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  cacheWrite1h?: number;
  tiers: ParsedBeatApiTier[];
}

const round = (value: number) => Math.round(value * 1_000_000) / 1_000_000;

function isInputTokensOnly(group: BeatApiPricingGroup): boolean {
  const prefix = `${group.model}-`;
  return group.specs.every((spec) => spec.id === `${prefix}input-tokens`);
}

export function parseBeatApiModels(raw: unknown): BeatApiPricingGroup[] {
  const groups = BeatApiPricingResponse.parse(raw).data.groups;
  const textGroups = groups.filter((group) => group.category === "text");
  if (textGroups.length === 0) {
    throw new Error("BeatAPI pricing catalog returned no text models");
  }
  const seen = new Set<string>();
  for (const group of textGroups) {
    if (seen.has(group.model)) {
      throw new Error(`Duplicate BeatAPI model ID: ${group.model}`);
    }
    seen.add(group.model);
  }
  return textGroups;
}

export function parseBeatApiGroupCost(group: BeatApiPricingGroup): ParsedBeatApiCost {
  const prefix = `${group.model}-`;
  const base: PriceBucket = {};
  const tierMap = new Map<number, PriceBucket>();

  for (const spec of group.specs) {
    if (!spec.id.startsWith(prefix)) {
      throw new Error(`BeatAPI spec ${JSON.stringify(spec.id)} does not start with ${JSON.stringify(prefix)}`);
    }
    const suffix = spec.id.slice(prefix.length);
    let tierSize: number | undefined;
    let metric = suffix;

    const kPlusMatch = /^(\d+)k-plus-(.+)$/.exec(suffix);
    if (kPlusMatch !== null) {
      tierSize = Number(kPlusMatch[1]) * 1_000;
      metric = kPlusMatch[2]!;
    } else if (suffix.startsWith("long-context-")) {
      const threshold = LONG_CONTEXT_THRESHOLDS[group.model];
      if (threshold === undefined) {
        throw new Error(`Unknown long-context threshold for BeatAPI model ${group.model} (spec ${spec.id})`);
      }
      tierSize = threshold;
      metric = suffix.slice("long-context-".length);
    }

    const bucket = tierSize === undefined
      ? base
      : (tierMap.get(tierSize) ?? tierMap.set(tierSize, {}).get(tierSize)!);

    const price = round(spec.beatapiUsd);
    const assign = (key: keyof PriceBucket) => {
      if (bucket[key] !== undefined) {
        throw new Error(`Duplicate BeatAPI pricing spec ${spec.id} for model ${group.model}`);
      }
      bucket[key] = price;
    };

    switch (metric) {
      case "input":
        assign("input");
        break;
      case "output":
        assign("output");
        break;
      case "cached-input":
        assign("cacheRead");
        break;
      case "cache-write":
        assign("cacheWrite");
        break;
      case "cache-write-1h":
        assign("cacheWrite1h");
        break;
      default:
        throw new Error(`Unrecognized BeatAPI pricing spec ${JSON.stringify(spec.id)} for model ${group.model}`);
    }
  }

  if (base.input === undefined || base.output === undefined) {
    throw new Error(`BeatAPI model ${group.model} is missing base input or output pricing`);
  }
  if (base.cacheWrite1h !== undefined && base.cacheWrite === undefined) {
    throw new Error(`BeatAPI model ${group.model} has 1h cache write pricing without 5m cache write pricing`);
  }

  const tiers: ParsedBeatApiTier[] = [...tierMap.entries()]
    .sort(([a], [b]) => a - b)
    .map(([size, bucket]) => {
      if (bucket.input === undefined || bucket.output === undefined) {
        throw new Error(`BeatAPI model ${group.model} tier >${size} is missing input or output pricing`);
      }
      if (bucket.cacheWrite1h !== undefined && bucket.cacheWrite === undefined) {
        throw new Error(`BeatAPI model ${group.model} tier >${size} has 1h cache write pricing without 5m pricing`);
      }
      return {
        size,
        input: bucket.input,
        output: bucket.output,
        ...(bucket.cacheRead === undefined ? {} : { cacheRead: bucket.cacheRead }),
        ...(bucket.cacheWrite === undefined ? {} : { cacheWrite: bucket.cacheWrite }),
        ...(bucket.cacheWrite1h === undefined ? {} : { cacheWrite1h: bucket.cacheWrite1h }),
      };
    });

  return {
    input: base.input,
    output: base.output,
    ...(base.cacheRead === undefined ? {} : { cacheRead: base.cacheRead }),
    ...(base.cacheWrite === undefined ? {} : { cacheWrite: base.cacheWrite }),
    ...(base.cacheWrite1h === undefined ? {} : { cacheWrite1h: base.cacheWrite1h }),
    tiers,
  };
}

function isPlainContextAuthoredTier(tier: { tier?: Record<string, unknown> }): boolean {
  const meta = tier.tier;
  if (meta === null || typeof meta !== "object") return false;
  const keys = Object.keys(meta);
  return (
    keys.every((key) => key === "type" || key === "size") &&
    (meta.type === undefined || meta.type === "context") &&
    typeof meta.size === "number"
  );
}

function plainContextOverrideSize(when: unknown): number | undefined {
  if (when === null || typeof when !== "object") return undefined;
  const whenKeys = Object.keys(when as Record<string, unknown>);
  if (whenKeys.length !== 1 || whenKeys[0] !== "context") return undefined;

  const context = (when as Record<string, unknown>).context;
  if (context === null || typeof context !== "object") return undefined;
  const contextKeys = Object.keys(context as Record<string, unknown>);
  if (contextKeys.length !== 1 || (contextKeys[0] !== "gt" && contextKeys[0] !== "gte")) {
    return undefined;
  }

  const size = (context as Record<string, unknown>)[contextKeys[0]];
  return typeof size === "number" ? size : undefined;
}

export function buildBeatApiModel(parsed: ParsedBeatApiCost, authored: ExistingModel): SyncedModel {
  const { id: _id, ...preserved } = authored;
  type AuthoredCost = NonNullable<ExistingModel["cost"]>;
  type AuthoredCostTier = NonNullable<AuthoredCost["tiers"]>[number];

  const {
    cache_read: _cacheRead,
    cache_write: _cacheWrite,
    tiers: authoredTiers,
    ...preservedCost
  } = (authored.cost ?? {}) as Partial<AuthoredCost>;

  const authoredTiersBySize = new Map(
    (authoredTiers ?? [])
      .filter((tier) => isPlainContextAuthoredTier(tier))
      .map((tier) => [tier.tier.size, tier]),
  );

  const tiers = parsed.tiers.map((tier) => {
    const {
      cache_read: _tierCacheRead,
      cache_write: _tierCacheWrite,
      ...preservedTier
    } = (authoredTiersBySize.get(tier.size) ?? {}) as Partial<AuthoredCostTier>;

    return {
      ...preservedTier,
      tier: { type: "context" as const, size: tier.size },
      input: tier.input,
      output: tier.output,
      ...(tier.cacheRead === undefined ? {} : { cache_read: tier.cacheRead }),
      ...(tier.cacheWrite === undefined ? {} : { cache_write: tier.cacheWrite }),
    };
  });

  const cost: AuthoredCost = {
    ...preservedCost,
    input: parsed.input,
    output: parsed.output,
    ...(parsed.cacheRead === undefined ? {} : { cache_read: parsed.cacheRead }),
    ...(parsed.cacheWrite === undefined ? {} : { cache_write: parsed.cacheWrite }),
    ...(tiers.length === 0 ? {} : { tiers }),
  };

  return {
    ...preserved,
    cost,
  } as SyncedModel;
}

const PRESERVED_V2_COST_SECTIONS = ["audio", "image", "video", "web_search"] as const;

export function buildBeatApiV2Set(
  parsed: ParsedBeatApiCost,
  existingV2?: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const v2Set: Record<string, unknown> = {};

  const existingV2Cost = existingV2?.cost;
  if (existingV2Cost !== null && typeof existingV2Cost === "object") {
    const costRecord = existingV2Cost as Record<string, unknown>;
    for (const section of PRESERVED_V2_COST_SECTIONS) {
      if (costRecord[section] !== undefined) {
        v2Set[`cost.${section}`] = structuredClone(costRecord[section]);
      }
    }
  }

  if (parsed.cacheWrite !== undefined) {
    v2Set["cost.text.input.cache.write"] =
      parsed.cacheWrite1h !== undefined
        ? { "5m": parsed.cacheWrite, "1h": parsed.cacheWrite1h }
        : parsed.cacheWrite;
  }

  const tiersBySize = new Map(parsed.tiers.map((tier) => [tier.size, tier]));

  if (tiersBySize.size > 0) {
    v2Set["cost.text.input.overrides"] = (current: unknown) => {
      if (!Array.isArray(current)) return current;
      return current.map((entry) => {
        if (entry === null || typeof entry !== "object") return entry;
        const override = entry as Record<string, any>;
        const size = plainContextOverrideSize(override.when);
        const tier = size === undefined ? undefined : tiersBySize.get(size);
        if (tier === undefined) return entry;

        if (tier.cacheWrite !== undefined) {
          return {
            ...override,
            cache: {
              ...(override.cache ?? {}),
              write:
                tier.cacheWrite1h !== undefined
                  ? { "5m": tier.cacheWrite, "1h": tier.cacheWrite1h }
                  : tier.cacheWrite,
            },
          };
        }

        if (override.cache === undefined || override.cache.write === undefined) {
          return entry;
        }

        const { write: _dropWrite, ...restCache } = override.cache as Record<string, unknown>;
        if (Object.keys(restCache).length === 0) {
          const { cache: _dropCache, ...restOverride } = override;
          return restOverride;
        }
        return { ...override, cache: restCache };
      });
    };
  }

  return Object.keys(v2Set).length === 0 ? undefined : v2Set;
}

export async function fetchBeatApiPricing(fetcher: typeof fetch = fetch) {
  const response = await fetcher(PRICING_ENDPOINT, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) {
    throw new Error(`BeatAPI pricing request failed: ${response.status} ${response.statusText}`);
  }
  return response.json();
}

/**
 * BeatAPI's public `/v1/pricing` endpoint publishes USD/MTok text pricing
 * (including cached input, cache writes, 1h cache writes, and context tiers)
 * without requiring an API key. It does not publish reasoning controls or full
 * capability metadata, so this sync updates pricing fields on existing curated
 * TOMLs while preserving hand-authored `base_model`, `capabilities.reasoning`,
 * API tables, limits, and header comments.
 */
export const beatapi = {
  id: "beatapi",
  name: "BeatAPI",
  modelsDir: "providers/beatapi/models",
  skipCreates: true,
  trackMissingModels: false,
  deleteMissing: false,
  sourceID(model) {
    return isInputTokensOnly(model) ? undefined : model.model;
  },
  skippedNotice(ids) {
    if (ids.length === 0) return [];
    return [
      `${ids.length} BeatAPI text models are not in the local catalog yet and need hand-authored metadata: ${ids.map((id) => `\`${id}\``).join(", ")}`,
    ];
  },
  missingNotice(paths) {
    return paths.map((file) => `BeatAPI /v1/pricing no longer lists ${file}; review for manual deprecation or removal.`);
  },
  async fetchModels() {
    return fetchBeatApiPricing();
  },
  parseModels: parseBeatApiModels,
  translateModel(model, context) {
    const authored = context.authored(model.model);
    if (authored === undefined) return undefined;

    const existing = context.existing(model.model);
    if (existing?.reasoning === true && authored.reasoning_options === undefined) {
      throw new MissingReasoningOptionsError(
        model.model,
        "BeatAPI /v1/pricing does not publish reasoning controls; author capabilities.reasoning manually.",
      );
    }

    const parsed = parseBeatApiGroupCost(model);
    const synced = buildBeatApiModel(parsed, authored);
    const v2Set = buildBeatApiV2Set(parsed, context.v2?.(model.model));
    return {
      id: model.model,
      model: synced,
      ...(v2Set === undefined ? {} : { v2Set }),
    };
  },
} satisfies SyncProvider<BeatApiPricingGroup>;
