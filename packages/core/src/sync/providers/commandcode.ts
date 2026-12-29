import { z } from "zod";

import type { ExistingModel, SyncProvider, SyncedModel } from "../index.js";

// Public, needs no key. The React Router data payload behind https://commandcode.ai/models: every served model with
// its effective per-million-token rates, context tiers and time-of-day prices.
const PRICING_ENDPOINT = "https://commandcode.ai/models.data";
// Served IDs and endpoints, but no prices.
const CATALOG_ENDPOINT = "https://api.commandcode.ai/provider/v1/models";
const PRICING_ROUTE = "routes/models/index";

// Command Code serves over 100 models, so a much shorter list is a broken response.
const MIN_MODELS = 80;

// turbo-stream (the encoding React Router's single fetch uses) writes these values as negative indexes. The mapping is
// turbo-stream 2.4's (HOLE -1, NAN -2, NEGATIVE_INFINITY -3, NEGATIVE_ZERO -4, NULL -5, POSITIVE_INFINITY -6,
// UNDEFINED -7 in dist/utils.js), which React Router 8 vendors in vendor/turbo-stream-v2/unflatten.js. Like that
// decoder, a hole (-1) isn't accepted as a value.
const SPECIAL_VALUES = new Map<number, unknown>([
  [-2, Number.NaN],
  [-3, Number.NEGATIVE_INFINITY],
  [-4, -0],
  [-5, null],
  [-6, Number.POSITIVE_INFINITY],
  [-7, undefined],
]);

/**
 * Decodes the first chunk of a turbo-stream payload: a flat JSON array where objects map `_<key index>` to value
 * indexes and arrays list value indexes. Only plain data and dates are expected; any other typed entry (promises,
 * maps, errors…) fails, so a changed payload stops the sync instead of being half read.
 */
export function decodeTurboStream(text: string): unknown {
  const firstLine = text.split("\n", 1)[0] ?? "";
  const table: unknown = JSON.parse(firstLine);
  if (!Array.isArray(table) || table.length === 0)
    throw new Error("Command Code pricing payload is not a turbo-stream");
  const decoded = new Map<number, unknown>();

  const decode = (index: number): unknown => {
    if (index < 0) {
      if (!SPECIAL_VALUES.has(index)) throw new Error(`Unknown turbo-stream special value ${index}`);
      return SPECIAL_VALUES.get(index);
    }
    if (decoded.has(index)) return decoded.get(index);
    if (index >= table.length) throw new Error(`turbo-stream index ${index} is out of range`);
    const entry = table[index];
    if (entry === null || typeof entry !== "object") {
      decoded.set(index, entry);
      return entry;
    }
    if (Array.isArray(entry)) {
      if (typeof entry[0] === "string") {
        if (entry[0] !== "D" || typeof entry[1] !== "number") {
          throw new Error(`Unsupported turbo-stream entry type ${JSON.stringify(entry[0])}`);
        }
        const date = new Date(entry[1]).toISOString();
        decoded.set(index, date);
        return date;
      }
      const list: unknown[] = [];
      decoded.set(index, list);
      for (const item of entry) list.push(decode(item as number));
      return list;
    }
    const object: Record<string, unknown> = {};
    decoded.set(index, object);
    for (const [key, value] of Object.entries(entry)) {
      const name = table[Number(key.slice(1))];
      if (!key.startsWith("_") || typeof name !== "string") throw new Error(`Bad turbo-stream key ${key}`);
      object[name] = decode(value as number);
    }
    return object;
  };

  return decode(0);
}

const Price = z.number().finite().nonnegative();

const Rates = z
  .object({
    input: Price,
    output: Price,
    cacheRead: Price.nullish(),
    cacheWrite: Price.nullish(),
  })
  .passthrough();

const PricingTier = z
  .object({ context: z.string().optional(), rates: Rates, listRates: Rates.nullish() })
  .passthrough();

// A discount on the billed `rates`. `expires` is set when the deal is a temporary promo.
const Deal = z
  .object({
    label: z.string().optional(),
    discountPercent: z.number().finite(),
    term: z.string().optional(),
    expires: z.string().nullish(),
  })
  .passthrough();

const PricingModel = z
  .object({
    apiId: z.string().min(1),
    contextWindow: z.number().int().positive(),
    tiers: z.array(PricingTier).min(1),
    timeOfDay: z.object({ peak: Rates, offPeak: Rates }).passthrough().nullish(),
    deal: Deal.nullish(),
    scheduledChange: z.object({ effective: z.string(), note: z.string().optional() }).passthrough().nullish(),
  })
  .passthrough();

const PricingPayload = z
  .object({
    [PRICING_ROUTE]: z
      .object({ data: z.object({ models: z.array(PricingModel).min(MIN_MODELS) }).passthrough() })
      .passthrough(),
  })
  .passthrough();

const CatalogResponse = z
  .object({
    data: z
      .array(z.object({ id: z.string().min(1), supported_endpoints: z.array(z.string()).optional() }).passthrough())
      .min(MIN_MODELS),
  })
  .passthrough();

export type CommandCodePricing = z.infer<typeof PricingModel>;

/** A served model; `pricing` is missing when the API lists an ID the pricing page doesn't. */
export interface CommandCodeModel {
  id: string;
  pricing?: CommandCodePricing;
}

export function parseCommandCodeModels(raw: unknown): CommandCodeModel[] {
  const { pricing, catalog } = z.object({ pricing: z.string(), catalog: z.unknown() }).parse(raw);
  const pages = PricingPayload.parse(decodeTurboStream(pricing))[PRICING_ROUTE].data.models;
  const byID = new Map(pages.map((model) => [model.apiId, model]));
  // The API decides what is served; a priced ID the API doesn't serve is not a model callers can use.
  return CatalogResponse.parse(catalog).data.map((model) => ({ id: model.id, pricing: byID.get(model.id) }));
}

const round = (value: number) => Math.round(value * 1_000_000) / 1_000_000;

// Tier labels read "≤ 256K", "> 256K" or "≤ 1M". K and M are decimal, as in the lab files (`gt = 256_000`).
export function tierBoundary(label: string | undefined, model: string): { op: "le" | "gt"; size: number } {
  const match = /^\s*(≤|<=|>)\s*(\d+(?:\.\d+)?)\s*([KM])\s*$/.exec(label ?? "");
  if (match === null)
    throw new Error(`Command Code model ${model} has an unreadable tier label ${JSON.stringify(label)}`);
  const scale = match[3] === "M" ? 1_000_000 : 1_000;
  return { op: match[1] === ">" ? "gt" : "le", size: Math.round(Number(match[2]) * scale) };
}

const sameRates = (a: z.infer<typeof Rates>, b: z.infer<typeof Rates>) =>
  a.input === b.input &&
  a.output === b.output &&
  (a.cacheRead ?? null) === (b.cacheRead ?? null) &&
  (a.cacheWrite ?? null) === (b.cacheWrite ?? null);

/** A temporary promo (a deal with an end date) on a paid ID. `:free` IDs keep their billed $0. */
export function datedDeal(pricing: CommandCodePricing) {
  const deal = pricing.deal;
  if (deal == null || deal.expires == null || pricing.apiId.endsWith(":free")) return undefined;
  return { ...deal, expires: deal.expires };
}

/**
 * v1 cost for a priced model. `rates` are what Command Code bills, discounts included (`listRates` are the
 * undiscounted prices), so open-ended deals stay in the price. A dated promo on a paid ID uses `listRates` instead:
 * the base price is the standard price, and the promo belongs in a dated multiplier. With time-of-day pricing the
 * rates are the off-peak ones; the peak factor stays in the file's `cost.multipliers`.
 */
export function commandCodeCost(pricing: CommandCodePricing) {
  const promo = datedDeal(pricing);
  const [first, ...rest] = pricing.tiers.map((tier) => {
    if (promo === undefined) return { context: tier.context, rates: tier.rates };
    if (tier.listRates == null) {
      throw new Error(`Command Code model ${pricing.apiId} has a dated deal but no list rates for its standard price`);
    }
    return { context: tier.context, rates: tier.listRates };
  });
  const price = (rates: z.infer<typeof Rates>) => ({
    input: round(rates.input),
    output: round(rates.output),
    cache_read: rates.cacheRead == null ? undefined : round(rates.cacheRead),
    cache_write: rates.cacheWrite == null ? undefined : round(rates.cacheWrite),
  });

  const tiers: Array<{ tier: { type: "context"; size: number } } & ReturnType<typeof price>> = [];
  let previous = first!;
  for (const [index, tier] of rest.entries()) {
    // Each band starts where the band before it ends.
    const start = tierBoundary(previous.context, pricing.apiId);
    if (start.op !== "le") throw new Error(`Command Code model ${pricing.apiId} has a tier after an open-ended one`);
    const own = tierBoundary(tier.context, pricing.apiId);
    const last = index === rest.length - 1;
    if (last ? own.op !== "gt" || own.size !== start.size : own.op !== "le" || own.size <= start.size) {
      throw new Error(`Command Code model ${pricing.apiId} has tier labels out of order`);
    }
    // A band starting at or past the context window can't apply (Qwen3.6 Plus lists "> 256K" with a 200K window).
    const reachable = start.size < pricing.contextWindow;
    if (reachable && !sameRates(tier.rates, previous.rates)) {
      tiers.push({ tier: { type: "context", size: start.size }, ...price(tier.rates) });
    }
    previous = tier;
  }

  return { ...price(first!.rates), tiers: tiers.length > 0 ? tiers : undefined };
}

type Multiplier = { factor?: unknown; when?: unknown };

/** Problems the sync can't fix itself: time-of-day factors and price changes it doesn't apply. */
export function commandCodeNotices(
  pricing: CommandCodePricing,
  multipliers: Multiplier[] | undefined,
  now = new Date(),
) {
  const notices: string[] = [];
  const id = pricing.apiId;
  const timeOfDay = pricing.timeOfDay;
  if (timeOfDay) {
    const factor = round(timeOfDay.peak.input / timeOfDay.offPeak.input);
    const authored = multipliers?.find((multiplier) => JSON.stringify(multiplier.when ?? {}).includes("utc_hours"));
    if (!sameRates(timeOfDay.offPeak, pricing.tiers[0]!.rates)) {
      notices.push(`Command Code ${id}: the listed rates aren't the off-peak rates; check the time-of-day prices.`);
    }
    if (authored === undefined) {
      notices.push(
        `Command Code ${id} has time-of-day prices (peak ${factor}x) but its file has no time-of-day multiplier.`,
      );
    } else if (typeof authored.factor !== "number" || round(authored.factor) !== factor) {
      const current = JSON.stringify(authored.factor);
      notices.push(`Command Code ${id}: peak is now ${factor}x off-peak, but the file's multiplier is ${current}.`);
    }
  }
  const promo = datedDeal(pricing);
  if (promo && new Date(promo.expires) > now) {
    const name = promo.label ?? `${promo.discountPercent}% off`;
    const term = promo.term ? ` (${promo.term})` : "";
    notices.push(
      `Command Code ${id} has a dated deal "${name}"${term} until ${promo.expires}; the file uses the list price, ` +
        "so add a cost.multipliers entry for the promo window.",
    );
  }
  const change = pricing.scheduledChange;
  if (change && new Date(change.effective) > now) {
    const note = change.note ? `: ${change.note}` : "";
    notices.push(`Command Code ${id} has a price change scheduled for ${change.effective}${note}.`);
  }
  return notices;
}

export function buildCommandCodeModel(pricing: CommandCodePricing, authored: ExistingModel): SyncedModel {
  const { id: _id, ...preserved } = authored;
  // A file without a v1 text cost isn't priced per token; its price stays hand-authored.
  if (authored.cost === undefined) return preserved as SyncedModel;
  return { ...preserved, cost: { ...authored.cost, ...commandCodeCost(pricing) } } as SyncedModel;
}

/**
 * The pricing page has prices and context windows but no capabilities or reasoning controls, so this sync only
 * updates text token prices of existing files. Limits, capabilities and reasoning controls stay hand-authored.
 */
export const commandcode = {
  id: "commandcode",
  name: "Command Code",
  modelsDir: "providers/commandcode/models",
  skipCreates: true,
  // New IDs need researched reasoning controls; they're listed in the report instead of opening an issue each.
  trackMissingModels: false,
  deleteMissing: false,
  sourceID(model) {
    return model.pricing === undefined ? undefined : model.id;
  },
  // A served ID without a price is still live: keep its file as is instead of reporting it as dropped.
  missingModelID(model) {
    return model.pricing === undefined ? model.id : undefined;
  },
  skippedNotice(ids) {
    if (ids.length === 0) return [];
    return [
      `${ids.length} Command Code models are missing from the local catalog and need hand-authored metadata.`,
      `Missing remote IDs: ${ids.map((id) => `\`${id}\``).join(", ")}`,
    ];
  },
  missingNotice(paths) {
    return paths.map((file) => `Command Code no longer lists ${file}; review for manual deprecation or removal.`);
  },
  sourceNotices(models) {
    const unpriced = models.filter((model) => model.pricing === undefined).map((model) => `\`${model.id}\``);
    return unpriced.length === 0
      ? []
      : [`${unpriced.length} served Command Code IDs have no price on the pricing page: ${unpriced.join(", ")}`];
  },
  async fetchModels() {
    const get = async (url: string) => {
      const response = await fetch(url);
      if (!response.ok)
        throw new Error(`Command Code request failed: ${url} ${response.status} ${response.statusText}`);
      return response;
    };
    const [pricing, catalog] = await Promise.all([get(PRICING_ENDPOINT), get(CATALOG_ENDPOINT)]);
    return { pricing: await pricing.text(), catalog: await catalog.json() };
  },
  parseModels: parseCommandCodeModels,
  translateModel(model, context) {
    const authored = context.authored(model.id);
    if (model.pricing === undefined || authored === undefined) return undefined;
    const multipliers = (context.v2?.(model.id)?.cost as { multipliers?: Multiplier[] } | undefined)?.multipliers;
    return {
      id: model.id,
      model: buildCommandCodeModel(model.pricing, authored),
      notices: commandCodeNotices(model.pricing, multipliers),
    };
  },
} satisfies SyncProvider<CommandCodeModel>;
