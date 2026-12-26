import { z } from "zod";

import type { ExistingModel, SyncedModel, SyncProvider } from "../index.js";

const API_ENDPOINT = "https://api.uttapen.com/v1/models";

// Uttapen lists over 600 models. A much shorter list is a broken response, and
// deleteMissing would remove most of the catalog on it.
const MIN_MODELS = 300;

// Prices are in the wallet currency, at vendor USD list price times one
// exchange rate that moves daily and isn't a field of its own. OpenAI and
// Anthropic both charge $10 per 1,000 web searches, so their listed fee per
// search gives the rate:
// https://developers.openai.com/api/docs/pricing
// https://platform.claude.com/docs/en/about-claude/pricing
const WEB_SEARCH_USD = 0.01;
const RATE_LABS = ["openai", "anthropic"];
const MIN_RATE_ROWS = 3;

// Per-token decimal strings. "-1" marks a variable price (a router).
const Price = z.string().regex(/^(?:-1|\d+(?:\.\d+)?)$/, "uttapen price is not a decimal number");

const Pricing = z.object({
  prompt: Price,
  completion: Price,
  input_cache_read: Price.optional(),
  input_cache_write: Price.optional(),
  input_cache_write_1h: Price.optional(),
  web_search: Price.optional(),
}).passthrough();

export const UttapenModel = z.object({
  id: z.string().min(1),
  context_length: z.number().int().nonnegative().nullish(),
  pricing_currency: z.literal("IRT"),
  // null on Uttapen's own routed models, which have no fixed price.
  pricing: Pricing.nullable(),
}).passthrough();

export const UttapenResponse = z.object({
  data: z.array(UttapenModel).min(MIN_MODELS, "Uttapen returned a short catalog; refusing to touch local models"),
}).passthrough();

export type UttapenModel = z.infer<typeof UttapenModel>;
export type UttapenSourceModel = UttapenModel & { rate: number };

export interface UttapenPrices {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  cacheWrite1h?: number;
}

/**
 * Keeps prices and context windows current on the files already in the catalog
 * and removes models Uttapen no longer serves. Reasoning controls, cache kinds,
 * names and output limits stay hand-authored.
 */
export const uttapen = {
  id: "uttapen",
  name: "Uttapen",
  modelsDir: "providers/uttapen/models",
  // The list doesn't state which reasoning controls a model takes.
  skipCreates: true,
  trackMissingModels: false,
  deleteMissing: true,
  skippedNotice(ids) {
    return ids.length === 0 ? [] : [`${ids.length} Uttapen models have no local file and were not created.`];
  },
  sourceID(model) {
    return model.id;
  },
  async fetchModels() {
    const response = await fetch(API_ENDPOINT, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) {
      throw new Error(`Uttapen models request failed: ${response.status} ${response.statusText}`);
    }
    return response.json();
  },
  parseModels(raw) {
    const models = UttapenResponse.parse(raw).data;
    const rate = uttapenRate(models);
    return models.map((model) => ({ ...model, rate }));
  },
  translateModel(model, context) {
    const authored = context.authored(model.id);
    if (authored === undefined) return undefined;
    const prices = usdPrices(model);
    return {
      id: model.id,
      model: buildUttapenModel(model, authored, context.existing(model.id)),
      v2Set: prices === undefined
        ? undefined
        : { "cost.text.input.cache.write": (current: unknown) => cacheWrite(prices, current) },
    };
  },
} satisfies SyncProvider<UttapenSourceModel>;

/** Wallet currency per USD. Throws unless every web search fee of both labs gives the same rate. */
export function uttapenRate(models: UttapenModel[]) {
  const fees = new Set<number>();
  for (const lab of RATE_LABS) {
    const rows = models
      .filter((model) => model.id.startsWith(`${lab}/`))
      .map((model) => Number(model.pricing?.web_search ?? 0))
      .filter((fee) => fee > 0);
    if (rows.length < MIN_RATE_ROWS) throw new Error(`Uttapen lists too few ${lab} web search fees to derive its USD rate`);
    for (const fee of rows) fees.add(fee);
  }
  if (fees.size !== 1) {
    throw new Error(`Uttapen web search fees disagree on the USD rate: ${[...fees].join(", ")}`);
  }
  return [...fees][0]! / WEB_SEARCH_USD;
}

/** USD per million tokens, or undefined for free and variable-price models. */
export function usdPrices(model: UttapenSourceModel): UttapenPrices | undefined {
  const pricing = model.pricing;
  if (pricing === null) return undefined;
  const usd = (value: string | undefined) => {
    const price = Number(value ?? 0);
    return price > 0 ? Math.round((price / model.rate) * 1e12) / 1e6 : undefined;
  };
  const input = usd(pricing.prompt);
  const output = usd(pricing.completion);
  if (input === undefined || output === undefined) return undefined;
  return {
    input,
    output,
    cacheRead: usd(pricing.input_cache_read),
    cacheWrite: usd(pricing.input_cache_write),
    cacheWrite1h: usd(pricing.input_cache_write_1h),
  };
}

export function buildUttapenModel(
  model: UttapenSourceModel,
  authored: ExistingModel,
  existing: ExistingModel | undefined = authored,
): SyncedModel {
  const { id: _id, ...preserved } = authored;
  const prices = usdPrices(model);
  const context = model.context_length ?? 0;
  return {
    ...preserved,
    ...(prices === undefined ? {} : {
      cost: {
        ...authored.cost,
        input: prices.input,
        output: prices.output,
        cache_read: prices.cacheRead,
        cache_write: prices.cacheWrite,
      },
    }),
    // A window equal to the lab's stays inherited.
    ...(context > 0 && existing?.limit?.context !== context
      ? { limit: { ...authored.limit, context } }
      : {}),
  } as SyncedModel;
}

// A file that prices cache writes per TTL keeps that shape.
function cacheWrite(prices: UttapenPrices, current: unknown) {
  if (prices.cacheWrite === undefined) return undefined;
  if (prices.cacheWrite1h === undefined || current === null || typeof current !== "object") return prices.cacheWrite;
  return { "5m": prices.cacheWrite, "1h": prices.cacheWrite1h };
}
