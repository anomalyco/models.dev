import { readFileSync } from "node:fs";
import path from "node:path";

import { z } from "zod";

import type { ExistingModel, SyncedModel, SyncProvider } from "../index.js";

const API_ENDPOINT = "https://closerouter.dev/v1/public/models";

// Decimal strings in USD per 1M tokens. A malformed price must fail the run,
// not be written as a free model.
const Price = z.string().regex(/^\d+(?:\.\d+)?$/, "CloseRouter price is not a non-negative decimal");

const PricingTier = z
  .object({
    // The tier applies from this many context tokens up, inclusive.
    threshold_context_tokens: z.number().int().positive(),
    input_price_per_million_tokens: Price,
    output_price_per_million_tokens: Price,
    cache_read_price_per_million_tokens: Price.nullish(),
  });

const TokenPricing = z
  .object({
    unit: z.literal("usd_per_million_tokens"),
    input: Price,
    output: Price,
    cache_read: Price.nullish(),
    cache_write_5m: Price.nullish(),
    cache_write_1h: Price.nullish(),
    pricing_tiers: z.array(PricingTier).nullish(),
  });

const CloseRouterModel = z
  .object({
    id: z.string().min(1),
    context_length: z.number().int().nullish(),
    max_output_tokens: z.number().int().nullish(),
    output_modalities: z.array(z.string()),
    pricing: z.unknown(),
  });

const CloseRouterResponse = z.object({ models: z.array(CloseRouterModel).min(1) });

export type CloseRouterTextModel = Omit<z.infer<typeof CloseRouterModel>, "pricing"> & {
  pricing: z.infer<typeof TokenPricing>;
};

export const closerouter = {
  id: "closerouter",
  name: "CloseRouter",
  modelsDir: "providers/closerouter/models",
  // Only the reviewed files are kept current. Reasoning controls, modalities and
  // API tables are authored by hand, so other catalog models are not created.
  skipCreates: true,
  trackMissingModels: false,
  // A model leaves the catalog while it has no working route, so absence is
  // not proof of retirement.
  deleteMissing: false,
  sourceID(model) {
    return model.id;
  },
  skippedNotice(ids) {
    if (ids.length === 0) return [];
    return [`${ids.length} CloseRouter text models have no local catalog file and were not created`];
  },
  missingNotice(paths) {
    if (paths.length === 0) return [];
    return [
      `${paths.length} local CloseRouter models are missing from the public catalog and were retained: ${paths.map((path) => `\`${path}\``).join(", ")}`,
    ];
  },
  async fetchModels() {
    return fetchCloseRouterModels();
  },
  parseModels(raw) {
    return parseCloseRouterModels(raw);
  },
  translateModel(model, context) {
    const authored = context.authored(model.id);
    if (authored === undefined) return undefined;
    const write = cacheWritePrices(model.pricing);
    const v2 = context.v2?.(model.id) as { capabilities?: { cache?: { explicit?: unknown } } } | undefined;
    // Only files with explicit caching publish a write price per TTL.
    const explicit = Boolean(v2?.capabilities?.cache?.explicit) && Object.keys(write).length > 0;
    return {
      id: model.id,
      model: buildCloseRouterModel(model, authored, labLimit(authored, context.catalogRoot ?? "."), explicit),
      ...(explicit
        ? {
            v2Set: {
              "capabilities.cache.explicit.ttl": Object.keys(write),
              "cost.text.input.cache.write": write,
            },
          }
        : {}),
    };
  },
} satisfies SyncProvider<CloseRouterTextModel>;

export async function fetchCloseRouterModels(fetcher: typeof fetch = fetch) {
  const response = await fetcher(API_ENDPOINT);
  if (!response.ok) {
    throw new Error(`CloseRouter models request failed: ${response.status} ${response.statusText}`);
  }
  return response.json();
}

/** Text models only: media models are priced per image, second or character. */
export function parseCloseRouterModels(raw: unknown): CloseRouterTextModel[] {
  const seen = new Set<string>();
  const models: CloseRouterTextModel[] = [];
  for (const model of CloseRouterResponse.parse(raw).models) {
    if (seen.has(model.id)) throw new Error(`Duplicate CloseRouter model ID: ${model.id}`);
    seen.add(model.id);
    if (!model.output_modalities.includes("text")) continue;
    models.push({ ...model, pricing: TokenPricing.parse(model.pricing) });
  }
  if (models.length === 0) throw new Error("CloseRouter catalog has no text models");
  return models;
}

export function buildCloseRouterModel(
  model: CloseRouterTextModel,
  authored: ExistingModel,
  lab: Limit,
  explicitCache = false,
): SyncedModel {
  const { cost: _cost, limit: _limit, ...rest } = authored;
  const limit = buildLimit(model, authored, lab);
  // v1 has one cache write price; the runner derives it from the shortest TTL.
  const write = explicitCache ? Object.values(cacheWritePrices(model.pricing))[0] : undefined;
  return {
    ...rest,
    cost: { ...buildCost(model.pricing), ...(write === undefined ? {} : { cache_write: write }) },
    ...(limit === undefined ? {} : { limit }),
  } as SyncedModel;
}

function buildCost(pricing: CloseRouterTextModel["pricing"]) {
  const tiers = (pricing.pricing_tiers ?? [])
    .map((tier) => ({
      tier: { type: "context" as const, size: tier.threshold_context_tokens },
      ...price(
        tier.input_price_per_million_tokens,
        tier.output_price_per_million_tokens,
        tier.cache_read_price_per_million_tokens,
      ),
    }))
    .sort((left, right) => left.tier.size - right.tier.size);
  return {
    ...price(pricing.input, pricing.output, pricing.cache_read),
    ...(tiers.length === 0 ? {} : { tiers }),
  };
}

function price(input: string, output: string, cacheRead: string | null | undefined) {
  const read = Number(cacheRead ?? 0);
  return {
    input: Number(input),
    output: Number(output),
    // The catalog writes 0 when a route has no separate cache price.
    ...(read > 0 ? { cache_read: read } : {}),
  };
}

function cacheWritePrices(pricing: CloseRouterTextModel["pricing"]): Record<string, number> {
  const prices = { "5m": Number(pricing.cache_write_5m ?? 0), "1h": Number(pricing.cache_write_1h ?? 0) };
  return Object.fromEntries(Object.entries(prices).filter(([, value]) => value > 0));
}

type Limit = Partial<NonNullable<ExistingModel["limit"]>>;

/** The lab model's own limits, whatever the provider file says. */
function labLimit(authored: ExistingModel, catalogRoot: string): Limit {
  if (authored.base_model === undefined) return {};
  const file = path.join(catalogRoot, "models", `${authored.base_model}.toml`);
  return (Bun.TOML.parse(readFileSync(file, "utf8")) as { limit?: Limit }).limit ?? {};
}

function buildLimit(model: CloseRouterTextModel, authored: ExistingModel, lab: Limit): Limit | undefined {
  const limit: Limit = { ...(authored.limit ?? {}) };
  updateBound("context", model.context_length);
  updateBound("output", model.max_output_tokens);
  return Object.keys(limit).length === 0 ? undefined : limit;

  function updateBound(key: "context" | "output", api: number | null | undefined) {
    if (api == null || api <= 0) return;
    const cap = lab[key];
    // A route can't exceed the lab's limit: inherit it instead of writing a higher one.
    if (cap !== undefined && api >= cap) delete limit[key];
    else limit[key] = api;
  }
}
