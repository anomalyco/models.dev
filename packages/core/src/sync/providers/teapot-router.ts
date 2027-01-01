import { z } from "zod";

import type { ExistingModel, SyncProvider, SyncedModel } from "../index.js";

// Public, needs no key: every served model with the billing ratios of the standard account group that serves it.
const PRICING_ENDPOINT = "https://teapotrouter.com/api/pricing";
// Teapot Router serves 13 models on two lanes; a much shorter list is a broken response.
const MIN_MODELS = 10;

const Ratio = z.number().finite().nonnegative();

// A model bills per token either by its ratios or by a `billing_expr` with a standard and a long-context tier.
const PricingModel = z
  .object({
    model_name: z.string().min(1),
    // A price per request in USD; 0 when the model bills per token.
    model_price: Ratio,
    model_ratio: Ratio,
    completion_ratio: Ratio,
    cache_ratio: Ratio,
    quota_type: z.number().int().nonnegative(),
    billing_mode: z.string(),
    billing_expr: z.string(),
    standard_group: z.string().min(1),
    standard_group_ratio: Ratio,
  })
  .passthrough();

const Pricing = z
  .object({
    configured: z.literal(true),
    // Quota units per US dollar. A ratio is quota per 500,000 tokens, so USD per million tokens is ratio x 2.
    quotaPerUnit: z.number().int().positive(),
    pricing: z
      .array(PricingModel)
      .min(MIN_MODELS, "Teapot Router returned too few models; refusing to touch local models"),
  })
  .passthrough();

export type TeapotRouterModel = z.infer<typeof PricingModel> & { prices?: TeapotRouterPrices };

export interface TeapotRouterTier {
  input: number;
  output: number;
  cacheRead: number;
  // Cache writes per million tokens by lifetime, for the lifetimes the expression prices.
  cacheWrite?: Partial<Record<"30m" | "12h", number>>;
}

export interface TeapotRouterPrices {
  input: number;
  output: number;
  cacheRead: number;
  // Set when the model bills by expression and its long-context tier differs: those prices apply to requests with
  // more than `boundary` input tokens.
  tiers?: { boundary: number; standard: TeapotRouterTier; longContext: TeapotRouterTier };
}

// `len <= 272000 ? tier("standard", p * 8 + c * 40 + cr * 0.4 + cc * 10 + cc12h * 20) : tier("long_context", …)`.
// `len` is the request's input tokens. p, c and cr are the input, output and cache-read tokens; cc and cc12h are
// the tokens written to the cache for 30 minutes or 12 hours.
const BILLING_EXPR = /^len <= (\d+) \? tier\("standard", ([^)]+)\) : tier\("long_context", ([^)]+)\)$/;
const TERM = /^(p|c|cr|cc|cc12h) \* (\d+(?:\.\d+)?)$/;

const round = (value: number) => Math.round(value * 1_000_000) / 1_000_000;

export function parseTeapotRouterModels(raw: unknown): TeapotRouterModel[] {
  const pricing = Pricing.parse(raw);
  const seen = new Set<string>();
  return pricing.pricing.map((row) => {
    if (seen.has(row.model_name)) {
      throw new Error(`Teapot Router lists ${row.model_name} twice; refusing to touch local models`);
    }
    seen.add(row.model_name);
    return { ...row, prices: teapotRouterPrices(row, pricing.quotaPerUnit) };
  });
}

/**
 * Per-million-token prices of the standard account group that serves the model, the prices the catalog lists. A
 * model that doesn't bill per token has none. The three standard-tier prices an expression states must equal what
 * the row's ratios give, so a changed expression is refused instead of half read.
 */
export function teapotRouterPrices(row: TeapotRouterModel, quotaPerUnit: number): TeapotRouterPrices | undefined {
  if (row.quota_type !== 0 || row.model_price !== 0) return undefined;
  const group = row.standard_group_ratio;
  const input = round(row.model_ratio * (1_000_000 / quotaPerUnit) * group);
  const output = round(input * row.completion_ratio);
  const cacheRead = round(input * row.cache_ratio);
  // Every listed model is paid, so a $0 price is a promotion or a bad response, not a price to publish.
  if (input <= 0 || output <= 0) return undefined;
  const ratio: TeapotRouterPrices = { input, output, cacheRead };
  if (row.billing_mode === "" && row.billing_expr === "") return ratio;
  if (row.billing_mode !== "tiered_expr" || row.billing_expr === "") {
    throw new Error(`Teapot Router model ${row.model_name} bills in an unknown mode ${JSON.stringify(row.billing_mode)}`);
  }
  const match = BILLING_EXPR.exec(row.billing_expr);
  if (match === null) {
    throw new Error(`Teapot Router model ${row.model_name} has an unreadable billing expression ${JSON.stringify(row.billing_expr)}`);
  }
  const tier = (expression: string): TeapotRouterTier => {
    const coefficient = new Map<string, number>();
    for (const term of expression.split(" + ")) {
      const parsed = TERM.exec(term);
      if (parsed === null || coefficient.has(parsed[1]!)) {
        throw new Error(`Teapot Router model ${row.model_name} has an unreadable billing term ${JSON.stringify(term)}`);
      }
      coefficient.set(parsed[1]!, Number(parsed[2]));
    }
    const required = (variable: string) => {
      const found = coefficient.get(variable);
      if (found === undefined) {
        throw new Error(`Teapot Router model ${row.model_name} has no ${variable} price in ${JSON.stringify(expression)}`);
      }
      return round(found * group);
    };
    const optional = (variable: string) => {
      const found = coefficient.get(variable);
      return found === undefined ? undefined : round(found * group);
    };
    // An expression's coefficients already hold the model ratio and the unit, so a price is coefficient x group ratio.
    const write30m = optional("cc");
    const write12h = optional("cc12h");
    return {
      input: required("p"),
      output: required("c"),
      cacheRead: required("cr"),
      ...(write30m === undefined && write12h === undefined ? {} : { cacheWrite: { "30m": write30m, "12h": write12h } }),
    };
  };
  const standard = tier(match[2]!);
  const longContext = tier(match[3]!);
  for (const key of ["input", "output", "cacheRead"] as const) {
    if (standard[key] !== ratio[key]) {
      throw new Error(
        `Teapot Router model ${row.model_name}: its expression bills ${key} at ${standard[key]}, its ratios at ${ratio[key]}`,
      );
    }
  }
  const same =
    standard.input === longContext.input && standard.output === longContext.output && standard.cacheRead === longContext.cacheRead
    && standard.cacheWrite?.["30m"] === longContext.cacheWrite?.["30m"]
    && standard.cacheWrite?.["12h"] === longContext.cacheWrite?.["12h"];
  return same ? ratio : { ...ratio, tiers: { boundary: Number(match[1]), standard, longContext } };
}

/**
 * v1 cost for an existing file. The list is what Teapot Router bills, so the sync owns every token price it states:
 * a price or tier the list no longer states is removed. The ratios give no cache write price for a model billed by
 * ratios (Claude), so that write price stays hand-authored.
 */
export function buildTeapotRouterModel(prices: TeapotRouterPrices, authored: ExistingModel): SyncedModel {
  const { id: _id, ...preserved } = authored;
  const { tiers: _tiers, cache_write, ...rest } = authored.cost ?? {};
  const tiers = prices.tiers;
  const cost = tiers === undefined
    ? { ...rest, cache_write, input: prices.input, output: prices.output, cache_read: prices.cacheRead }
    : {
      ...rest,
      input: prices.input,
      output: prices.output,
      cache_read: prices.cacheRead,
      cache_write: tiers.standard.cacheWrite?.["30m"],
      tiers: [{
        tier: { type: "context" as const, size: tiers.boundary },
        input: tiers.longContext.input,
        output: tiers.longContext.output,
        cache_read: tiers.longContext.cacheRead,
        cache_write: tiers.longContext.cacheWrite?.["30m"],
      }],
    };
  return { ...preserved, cost } as SyncedModel;
}

type InputOverride = { when?: { context?: { gt?: number; gte?: number } }; cache?: { read?: unknown; write?: unknown } };

// v1 has one cache write price, so the long-context tier's per-lifetime write is set on its override entry afterwards.
export function withTierCacheWrite(current: unknown, boundary: number, write: Partial<Record<"30m" | "12h", number>>) {
  if (!Array.isArray(current)) return current;
  return current.map((entry) => {
    const override = entry as InputOverride;
    const size = override.when?.context?.gt ?? override.when?.context?.gte;
    return size === boundary ? { ...override, cache: { ...override.cache, write } } : entry;
  });
}

/**
 * The endpoint gives prices but no capabilities or reasoning controls, so this sync only keeps the token prices of
 * existing files current. New models are reported, not created.
 */
export const teapotRouter = {
  id: "teapot-router",
  name: "Teapot Router",
  modelsDir: "providers/teapot-router/models",
  skipCreates: true,
  // New IDs need researched controls; they're listed in the report instead of opening an issue each.
  trackMissingModels: false,
  deleteMissing: false,
  sourceID(model) {
    return model.prices === undefined ? undefined : model.model_name;
  },
  skippedNotice(ids) {
    if (ids.length === 0) return [];
    return [
      `${ids.length} Teapot Router models are missing from the local catalog and need hand-authored metadata.`,
      `Missing remote IDs: ${ids.map((id) => `\`${id}\``).join(", ")}`,
    ];
  },
  missingNotice(paths) {
    return paths.map((file) => `Teapot Router no longer lists ${file}; review it for manual deprecation or removal.`);
  },
  sourceNotices(models) {
    const unpriced = models.filter((model) => model.prices === undefined).map((model) => `\`${model.model_name}\``);
    return unpriced.length === 0
      ? []
      : [`${unpriced.length} Teapot Router models have no per-token price and were not synced: ${unpriced.join(", ")}`];
  },
  async fetchModels() {
    const response = await fetch(PRICING_ENDPOINT, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) {
      throw new Error(`Teapot Router pricing request failed: ${response.status} ${response.statusText}`);
    }
    return response.json();
  },
  parseModels: parseTeapotRouterModels,
  translateModel(model, context) {
    const authored = context.authored(model.model_name);
    const prices = model.prices;
    if (prices === undefined || authored === undefined) return undefined;
    const tiers = prices.tiers;
    if (tiers?.standard.cacheWrite === undefined) {
      return { id: model.model_name, model: buildTeapotRouterModel(prices, authored) };
    }
    // The entries catalog Chat Completions, where the 12-hour lifetime can't be selected, so only the 30-minute
    // write is priced; a file that also catalogs Responses gets both.
    const api = context.v2?.(model.model_name)?.api as { responses?: unknown } | undefined;
    const writes = (tier: TeapotRouterTier) => {
      const write = tier.cacheWrite!;
      return api?.responses === undefined ? { "30m": write["30m"] } : write;
    };
    return {
      id: model.model_name,
      model: buildTeapotRouterModel(prices, authored),
      v2Set: {
        "cost.text.input.cache.write": writes(tiers.standard),
        ...(tiers.longContext.cacheWrite === undefined
          ? {}
          : { "cost.text.input.overrides": (current: unknown) => withTierCacheWrite(current, tiers.boundary, writes(tiers.longContext)) }),
      },
    };
  },
} satisfies SyncProvider<TeapotRouterModel>;
