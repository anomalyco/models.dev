import { z } from "zod";

import type { ExistingModel, SyncedModel, SyncProvider } from "../index.js";

// DotHoosh: two public, keyless listings. The OpenAI-route listing and the Anthropic-route listing together name every
// model the gateway serves, with its price in USD per token, context window, output cap and long-context tiers.
// The sync owns only those catalog fields (prices, cache rates, tiers, limits) and the removal of models a listing no
// longer names. Reasoning controls, [api.*] tables, which APIs a model is served on and the header notes are
// hand-authored and kept: the listing's `capabilities`, `protocols` and `supported_parameters` are never read, because
// the GPT-6 models list tools on Chat Completions that OpenAI refuses there, so the APIs stay Responses-only by hand.
const OPENAI_ENDPOINT = "https://www.dothoosh.com/gateway/v1/models";
const ANTHROPIC_ENDPOINT = "https://www.dothoosh.com/gateway/anthropic/v1/models";
const REQUEST_TIMEOUT_MS = 30_000;

// Prices are exact decimal strings of USD per token.
const Decimal = z.string().regex(/^\d+(?:\.\d+)?$/, "expected a non-negative decimal string");

const Prices = z.object({
  prompt: Decimal,
  completion: Decimal,
  input_cache_read: Decimal.optional(),
  input_cache_write: Decimal.optional(),
  input_cache_write_1h: Decimal.optional(),
}).passthrough();

const Tier = Prices.extend({ above_input_tokens: z.number().int().positive() }).passthrough();

export const DotHooshListedModel = z.object({
  id: z.string().min(1),
  context_length: z.number().int().positive(),
  top_provider: z.object({ max_completion_tokens: z.number().int().positive().nullish() }).passthrough().optional(),
  pricing: Prices,
  pricing_tiers: z.array(Tier).optional(),
}).passthrough();

export const DotHooshListing = z.object({ data: z.array(DotHooshListedModel).nonempty() }).passthrough();

export interface DotHooshPrice {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  cacheWrite1h?: number;
}

export interface DotHooshEntry {
  id: string;
  context: number;
  output?: number;
  price: DotHooshPrice;
  /** Long-context bands. `above` is exclusive: the band applies to prompts longer than it. */
  tiers: (DotHooshPrice & { above: number })[];
}

// USD per token to USD per million tokens, without float noise (0.000012833334 -> 12.833334).
export function perMillion(value: string): number;
export function perMillion(value: string | undefined): number | undefined;
export function perMillion(value: string | undefined) {
  if (value === undefined) return undefined;
  return Math.round(Number(value) * 1e15) / 1e9;
}

function price(prices: z.infer<typeof Prices>): DotHooshPrice {
  return {
    input: perMillion(prices.prompt),
    output: perMillion(prices.completion),
    ...(prices.input_cache_read === undefined ? {} : { cacheRead: perMillion(prices.input_cache_read) }),
    ...(prices.input_cache_write === undefined ? {} : { cacheWrite: perMillion(prices.input_cache_write) }),
    ...(prices.input_cache_write_1h === undefined ? {} : { cacheWrite1h: perMillion(prices.input_cache_write_1h) }),
  };
}

function entry(model: z.infer<typeof DotHooshListedModel>): DotHooshEntry {
  const tiers = [...(model.pricing_tiers ?? [])].sort((a, b) => a.above_input_tokens - b.above_input_tokens);
  if (new Set(tiers.map((tier) => tier.above_input_tokens)).size !== tiers.length) {
    throw new Error(`DotHoosh model ${model.id} lists two price tiers at the same size`);
  }
  return {
    id: model.id,
    context: model.context_length,
    ...(model.top_provider?.max_completion_tokens ? { output: model.top_provider.max_completion_tokens } : {}),
    price: price(model.pricing),
    tiers: tiers.map((tier) => ({ ...price(tier), above: tier.above_input_tokens })),
  };
}

/**
 * One entry per model across both listings. A listing that is empty or malformed throws, so a failed fetch never
 * reads as "every model was removed". A model on both routes must carry the same price and limits on each.
 */
export function parseDotHooshListings(raw: unknown): DotHooshEntry[] {
  const { openai, anthropic } = raw as { openai: unknown; anthropic: unknown };
  const entries = new Map<string, DotHooshEntry>();
  for (const [route, listing] of [["OpenAI", openai], ["Anthropic", anthropic]] as const) {
    const parsed = DotHooshListing.safeParse(listing);
    if (!parsed.success) throw new Error(`DotHoosh ${route} listing is empty or malformed: ${parsed.error.message}`);
    for (const model of parsed.data.data) {
      const next = entry(model);
      const seen = entries.get(next.id);
      if (seen === undefined) entries.set(next.id, next);
      else if (JSON.stringify(seen) !== JSON.stringify(next)) {
        throw new Error(`DotHoosh lists ${next.id} on both routes with different prices or limits`);
      }
    }
  }
  return [...entries.values()];
}

type Cache = { read?: number; write?: number | { "5m": number; "1h": number } };

function cache(prices: DotHooshPrice): Cache | undefined {
  const write = prices.cacheWrite === undefined
    ? undefined
    : prices.cacheWrite1h === undefined ? prices.cacheWrite : { "5m": prices.cacheWrite, "1h": prices.cacheWrite1h };
  if (prices.cacheRead === undefined && write === undefined) return undefined;
  return { ...(prices.cacheRead === undefined ? {} : { read: prices.cacheRead }), ...(write === undefined ? {} : { write }) };
}

/** The v2 `cost.text.input` and `cost.text.output` tables the listing states, including both cache TTLs. */
export function dothooshV2Cost(item: DotHooshEntry) {
  const band = (prices: DotHooshPrice, above: number) => ({ when: { context: { gt: above } }, price: prices.input, ...(cache(prices) === undefined ? {} : { cache: cache(prices) }) });
  return {
    "cost.text.input": {
      price: item.price.input,
      ...(cache(item.price) === undefined ? {} : { cache: cache(item.price) }),
      ...(item.tiers.length === 0 ? {} : { overrides: item.tiers.map((tier) => band(tier, tier.above)) }),
    },
    "cost.text.output": {
      price: item.price.output,
      ...(item.tiers.length === 0 ? {} : { overrides: item.tiers.map((tier) => ({ when: { context: { gt: tier.above } }, price: tier.output })) }),
    },
  };
}

// Prices and limits only; everything else in the file is kept as authored. A limit is written only when the file
// already has one or the listing disagrees with what the file resolves to now (the lab's own value), and an output cap
// the listing leaves null is kept.
export function buildDotHooshModel(item: DotHooshEntry, authored: ExistingModel, resolved: ExistingModel | undefined): SyncedModel {
  const cost = {
    ...authored.cost,
    input: item.price.input,
    output: item.price.output,
    cache_read: item.price.cacheRead,
    cache_write: item.price.cacheWrite,
    tiers: item.tiers.length === 0
      ? undefined
      : item.tiers.map((tier) => ({
        input: tier.input,
        output: tier.output,
        cache_read: tier.cacheRead,
        cache_write: tier.cacheWrite,
        tier: { type: "context" as const, size: tier.above },
      })),
  };
  const output = item.output ?? authored.limit?.output;
  const differs = resolved?.limit?.context !== item.context || (item.output !== undefined && resolved?.limit?.output !== item.output);
  const limit = authored.limit === undefined && !differs
    ? undefined
    : { ...authored.limit, context: item.context, ...(output === undefined ? {} : { output }) };
  return { ...authored, cost, ...(limit === undefined ? {} : { limit }) } as SyncedModel;
}

export const dothoosh = {
  id: "dothoosh",
  name: "DotHoosh",
  modelsDir: "providers/dothoosh/models",
  // A new model needs its reasoning controls, APIs and base model written by hand, so it is reported instead of created.
  // A model the listings no longer name is removed (deleteMissing stays on), but only from a complete, valid pair of listings.
  skipCreates: true,
  sourceID(item) {
    return item.id;
  },
  skippedNotice(ids) {
    if (ids.length === 0) return [];
    return [`${ids.length} DotHoosh models have no local file: ${ids.map((id) => `\`${id}\``).join(", ")}`];
  },
  async fetchModels() {
    const get = async (url: string) => {
      const response = await fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      if (!response.ok) throw new Error(`DotHoosh listing request failed: ${url} ${response.status} ${response.statusText}`);
      return response.json();
    };
    const [openai, anthropic] = await Promise.all([get(OPENAI_ENDPOINT), get(ANTHROPIC_ENDPOINT)]);
    return { openai, anthropic };
  },
  parseModels: parseDotHooshListings,
  translateModel(item, context) {
    const authored = context.authored(item.id);
    if (authored === undefined) return undefined;
    return {
      id: item.id,
      model: buildDotHooshModel(item, authored, context.existing(item.id)),
      v2Set: dothooshV2Cost(item),
    };
  },
} satisfies SyncProvider<DotHooshEntry>;
