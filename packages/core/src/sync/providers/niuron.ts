import { z } from "zod";

import type { SyncProvider } from "../index.js";

// Public and unauthenticated: Niuron's rate card, one row per served model and upstream, in USD per
// million tokens. Niuron bills each request at the lab's list price, so the card follows the labs'
// own price changes. https://niuron.ai/docs#pricing
const PRICING_ENDPOINT = "https://api.niuron.ai/v1/pricing";

const Price = z.number().nonnegative();
const Clock = z.string().regex(/^\d{2}:\d{2}$/);
const IsoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

const LongContext = z.object({
  // The first prompt size billed at this tier (prompt tokens, cache reads and writes included).
  min_prompt_tokens: z.number().int().positive(),
  input_per_million: Price,
  output_per_million: Price,
  cached_input_per_million: Price.optional(),
  cache_write_per_million: Price.optional(),
}).strict();

const OffPeak = z.object({
  // Off-peak prices are the listed prices times this factor.
  factor: z.number().positive().lt(1),
  peak_schedule: z.object({
    timezone: z.literal("UTC"),
    // 0 = Sunday … 6 = Saturday.
    weekdays: z.array(z.number().int().min(0).max(6)).min(1),
    windows: z.array(z.tuple([Clock, Clock])).min(1),
    // Whole days billed off-peak, in `offpeak_dates_timezone`.
    offpeak_dates: z.array(IsoDate).optional(),
    offpeak_dates_timezone: z.string().optional(),
  }).strict(),
}).strict();

const PricingRow = z.object({
  id: z.string().min(1),
  model: z.string().min(1),
  provider: z.string().min(1),
  input_per_million: Price,
  output_per_million: Price,
  cached_input_per_million: Price.optional(),
  cache_write_per_million: Price.optional(),
  long_context: LongContext.optional(),
  off_peak: OffPeak.optional(),
}).strict();

export const PricingResponse = z.object({
  currency: z.literal("USD"),
  as_of: z.string(),
  topup_fee_percent: z.number().nonnegative(),
  models: z.array(PricingRow).min(20, "Niuron returned a truncated price list"),
}).passthrough();

export type NiuronRow = z.infer<typeof PricingRow>;
/**
 * One model ID. A model served through several upstreams at different prices (gpt-oss-120b on
 * Cerebras and Groq) is billed at the upstream the router picks, so no single price is the model's.
 */
export type NiuronModel = { id: string; rows: NiuronRow[]; conflict: boolean };

type Doc = Record<string, any>;

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
// The holiday calendars `offpeak_dates` stand for, by the timezone they're given in.
const HOLIDAYS: Record<string, string> = { "Asia/Shanghai": "CN" };

const round = (value: number) => Math.round(value * 1e6) / 1e6;
const clean = <T extends Record<string, unknown>>(value: T) => {
  const kept = Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined));
  return Object.keys(kept).length === 0 ? undefined : kept as Partial<T>;
};

/** Rows grouped by model ID; rows for the same ID that price it differently are a conflict. */
export function groupRows(rows: NiuronRow[]): NiuronModel[] {
  const byID = new Map<string, NiuronRow[]>();
  for (const row of rows) byID.set(row.model, [...(byID.get(row.model) ?? []), row]);
  return [...byID].map(([id, group]) => {
    const prices = new Set(group.map(({ id: _id, provider: _provider, ...price }) => JSON.stringify(price)));
    return { id, rows: group, conflict: prices.size > 1 };
  });
}

/**
 * The context bound a tier starts at, in the catalog's wording: "over 100,000 tokens" (`gt`) when the
 * card's first billed size is one past a round number, else "from 200,000 tokens" (`gte`).
 */
export function contextBound(minPromptTokens: number) {
  return (minPromptTokens - 1) % 1_000 === 0 ? { gt: minPromptTokens - 1 } : { gte: minPromptTokens };
}

/**
 * A cache write price in the file's shape: a plain price, or keyed by the cache TTLs the file lists
 * (Niuron writes one TTL, so every listed TTL takes the card's price).
 */
function writePrice(price: number | undefined, current: unknown) {
  if (price === undefined) return undefined;
  if (current !== null && typeof current === "object") {
    return Object.fromEntries(Object.keys(current).map((ttl) => [ttl, price]));
  }
  return price;
}

/**
 * Peak hours as the catalog's time conditions: the weekdays and windows, outside the holiday calendar
 * the off-peak dates stand for. Undefined when the dates' calendar isn't one the catalog names.
 */
export function peakCondition(schedule: z.infer<typeof OffPeak>["peak_schedule"]) {
  let holiday: string | undefined;
  if (schedule.offpeak_dates !== undefined && schedule.offpeak_dates.length > 0) {
    holiday = HOLIDAYS[schedule.offpeak_dates_timezone ?? ""];
    if (holiday === undefined) return undefined;
  }
  const days = [...new Set(schedule.weekdays)].sort((a, b) => a - b).map((day) => DAYS[day]!);
  const windows = schedule.windows.map(([start, end]) => (end > start
    ? { all: [{ utc_hours: { gte: start } }, { utc_hours: { lt: end } }] }
    : { any: [{ utc_hours: { gte: start } }, { utc_hours: { lt: end } }] }));
  return {
    ...(days.length === 7 ? {} : { utc_days: { in: days } }),
    ...(holiday === undefined ? {} : { not: { holiday: { equals: holiday } } }),
    ...(windows.length === 1 ? windows[0] : { any: windows }),
  };
}

/** Whether a multiplier is a time-of-day one, which this sync owns. */
const timed = (item: unknown) => /"(utc_hours|utc_days|holiday)"/.test(JSON.stringify(item));
/** Whether a price override is a context tier, which this sync owns. */
const contextTier = (item: unknown) => {
  const when = (item as Doc | null)?.when;
  return when !== null && typeof when === "object" && Object.keys(when).length === 1 && "context" in when;
};

/**
 * The file with its prices replaced by the card's: input, output, cache read and write, context tiers
 * and off-peak hours. A price the card doesn't list is removed. Everything else in the file (base
 * model, capabilities, API tables, service-tier and other multipliers, overrides on other conditions)
 * is hand-authored and kept.
 *
 * Off-peak models keep the catalog's convention for them: base prices are the off-peak ones and a
 * multiplier raises them during peak hours. Throws when the card states something the file can't carry.
 */
export function priceModel(row: NiuronRow, file: Doc): Doc {
  const doc = structuredClone(file);
  // Off-peak base prices are the card's times the factor; peak hours undo it.
  const scale = row.off_peak?.factor ?? 1;
  const at = (price: number | undefined) => (price === undefined ? undefined : round(price * scale));
  const input = doc.cost?.text?.input ?? {};
  const output = doc.cost?.text?.output ?? {};

  const tiers = row.long_context === undefined ? [] : [row.long_context];
  const inputTiers = tiers.map((tier) => clean({
    when: { context: contextBound(tier.min_prompt_tokens) },
    price: at(tier.input_per_million),
    cache: clean({
      read: at(tier.cached_input_per_million),
      write: writePrice(at(tier.cache_write_per_million), input.cache?.write),
    }),
  }));
  const outputTiers = tiers.map((tier) => ({
    when: { context: contextBound(tier.min_prompt_tokens) },
    price: at(tier.output_per_million),
  }));
  const keep = (overrides: unknown) => (Array.isArray(overrides) ? overrides.filter((item) => !contextTier(item)) : []);
  const list = (items: unknown[]) => (items.length === 0 ? undefined : items);

  let peak: Doc | undefined;
  if (row.off_peak !== undefined) {
    const when = peakCondition(row.off_peak.peak_schedule);
    if (when === undefined) {
      throw new Error(`off-peak dates in ${row.off_peak.peak_schedule.offpeak_dates_timezone} don't match a holiday calendar the catalog names`);
    }
    peak = { when, factor: round(1 / row.off_peak.factor) };
  }
  const multipliers = [...(Array.isArray(doc.cost?.multipliers) ? doc.cost.multipliers.filter((item: unknown) => !timed(item)) : []), ...(peak === undefined ? [] : [peak])];

  doc.cost = clean({
    ...doc.cost,
    text: clean({
      ...doc.cost?.text,
      input: clean({
        ...input,
        price: at(row.input_per_million),
        cache: clean({
          ...input.cache,
          read: at(row.cached_input_per_million),
          write: writePrice(at(row.cache_write_per_million), input.cache?.write),
        }),
        overrides: list([...keep(input.overrides), ...inputTiers]),
      }),
      output: clean({
        ...output,
        price: at(row.output_per_million),
        overrides: list([...keep(output.overrides), ...outputTiers]),
      }),
    }),
    multipliers: list(multipliers),
  });
  return doc;
}

export async function fetchNiuronPricing(fetcher: typeof fetch = fetch) {
  const response = await fetcher(PRICING_ENDPOINT, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`Niuron request failed: ${PRICING_ENDPOINT} ${response.status} ${response.statusText}`);
  return response.json() as Promise<unknown>;
}

export const niuron = {
  id: "niuron",
  name: "Niuron",
  modelsDir: "providers/niuron/models",
  // The card lists every served model, legacy ones included, but says nothing about reasoning
  // controls, API support or cache behaviour, which are researched per model. New IDs are listed in
  // the notices instead of created; the catalog carries a curated set.
  skipCreates: true,
  trackMissingModels: false,
  // The card is the served set: a model Niuron stops serving leaves it, and its file is removed.
  deleteMissing: true,
  fetchModels: () => fetchNiuronPricing(),
  parseModels(raw) {
    return groupRows(PricingResponse.parse(raw).models);
  },
  sourceID(model) {
    return model.id;
  },
  skippedNotice(ids) {
    return ids.length === 0 ? [] : [`Niuron models not created (reasoning controls and API support are hand-authored): ${ids.join(", ")}`];
  },
  sourceNotices(models) {
    const notices: string[] = [];
    const conflicts = models.filter((model) => model.conflict);
    if (conflicts.length > 0) {
      notices.push(`Niuron lists these models at different prices per upstream, so their files are left as they are: ${conflicts
        .map((model) => `${model.id} (${model.rows.map((row) => row.provider).join(", ")})`)
        .join("; ")}`);
    }
    for (const model of models) {
      const schedule = model.conflict ? undefined : model.rows[0]!.off_peak?.peak_schedule;
      if (schedule !== undefined && peakCondition(schedule) === undefined) {
        notices.push(`${model.id}: off-peak dates in ${schedule.offpeak_dates_timezone} match no holiday calendar the catalog names; file left as it is`);
      }
    }
    return notices;
  },
  translateModel(model, context) {
    const file = context.v2?.(model.id);
    if (file === undefined) return undefined;
    // Kept as authored; reported by sourceNotices.
    if (model.conflict) return { id: model.id, v2: file };
    try {
      return { id: model.id, v2: priceModel(model.rows[0]!, file) };
    } catch {
      // A schedule the file can't carry; kept as authored and reported by sourceNotices.
      return { id: model.id, v2: file };
    }
  },
} satisfies SyncProvider<NiuronModel>;
