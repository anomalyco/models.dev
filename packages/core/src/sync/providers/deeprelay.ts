import { z } from "zod";

import { MissingReasoningOptionsError } from "../missing-reasoning-options.js";
import type { ExistingModel, SyncedFullModel, SyncedModel, SyncProvider } from "../index.js";
import { factorBaseModel } from "./openrouter.js";

const API_BASE = "https://api.deeprelay.ai/v1";

// Chat models deliberately kept off models.dev. Skipped silently: no notice, no
// missing-model issue, and a file with this ID would be removed.
const EXCLUDED = new Set([
  // The 1017 checkpoint corrupts output when thinking is skipped; coding agents
  // toggle thinking freely.
  "deeprelay/deepseek-v4.1-flash-1017-fast",
]);

// The input formats deeprelay accepts when a model lists the `vision` parameter
// (the catalog states image support only through that parameter).
const IMAGE_INPUT = ["text", "image/jpeg", "image/png", "image/gif", "image/webp"];
const TEXT_INPUT = ["text"];

// Prices come as integer cents and, more precisely, integer microcents per 1M
// tokens. A block has either field or neither.
const PriceBlock = z.object({
  input_per_1m_tokens_cents: z.number().nonnegative().optional(),
  input_per_1m_tokens_microcents: z.number().nonnegative().optional(),
  output_per_1m_tokens_cents: z.number().nonnegative().optional(),
  output_per_1m_tokens_microcents: z.number().nonnegative().optional(),
  cached_input_per_1m_tokens_cents: z.number().nonnegative().optional(),
  cached_input_per_1m_tokens_microcents: z.number().nonnegative().optional(),
}).passthrough();

const PeakWindow = z.object({
  start: z.string().regex(/^\d{2}:\d{2}$/),
  end: z.string().regex(/^\d{2}:\d{2}$/),
  // ISO weekdays, 1 = Monday. Absent means every day.
  days: z.array(z.number().int().min(1).max(7)).optional(),
});

const Pricing = PriceBlock.extend({
  per_search_microcents: z.number().nonnegative().optional(),
  peak: PriceBlock.optional(),
  off_peak: PriceBlock.optional(),
  peak_windows_utc: z.array(PeakWindow).optional(),
}).passthrough();

export const DeeprelayModel = z.object({
  id: z.string().min(1),
  modality: z.string(),
  status: z.string().optional(),
  context_length: z.number().int().positive().nullable().optional(),
  max_completion_tokens: z.number().int().positive().nullable().optional(),
  supported_parameters: z.array(z.string()).optional(),
  pricing: Pricing.optional(),
  web_search: z.boolean().optional(),
}).passthrough();

export const DeeprelayResponse = z.object({
  data: z.array(DeeprelayModel),
}).passthrough();

export type DeeprelayModel = z.infer<typeof DeeprelayModel>;
type PriceBlock = z.infer<typeof PriceBlock>;
type PeakWindow = z.infer<typeof PeakWindow>;
type Doc = Record<string, unknown>;

function isListedChat(model: DeeprelayModel) {
  return model.modality === "chat" && model.status === "active" && !EXCLUDED.has(model.id);
}

export const deeprelay = {
  id: "deeprelay",
  name: "deeprelay",
  modelsDir: "providers/deeprelay/models",
  // Reasoning controls come from a live probe of each route, not from the
  // catalog, so a new chat model opens a missing-model issue instead of a file.
  skipCreates: true,
  // The catalog lists every model deeprelay serves; a model that leaves it (or
  // stops being an active chat model) is removed.
  sourceID(model) {
    return isListedChat(model) ? model.id : undefined;
  },
  skippedNotice(ids) {
    if (ids.length === 0) return [];
    return [
      `${ids.length} deeprelay chat models were not created because their reasoning controls come from a live probe, not the catalog.`,
      `Skipped remote IDs: ${ids.map((id) => `\`${id}\``).join(", ")}`,
    ];
  },
  async fetchModels() {
    return fetchDeeprelayModels();
  },
  parseModels(raw) {
    return parseDeeprelayModels(raw);
  },
  translateModel(model, context) {
    if (!isListedChat(model)) return undefined;
    const existing = context.existing(model.id);
    if (existing === undefined) return undefined;
    const v2 = context.v2?.(model.id);
    const { model: synced, v2Set } = buildDeeprelayModel(model, existing, v2);
    const notices = offPeakNotices(model, v2);
    return { id: model.id, model: synced, v2Set, ...(notices.length > 0 ? { notices } : {}) };
  },
} satisfies SyncProvider<DeeprelayModel>;

export async function fetchDeeprelayModels(
  key = process.env.DEEPRELAY_API_KEY,
  fetcher: typeof fetch = fetch,
) {
  if (key === undefined || key === "") throw new Error("deeprelay sync requires DEEPRELAY_API_KEY");
  const response = await fetcher(`${API_BASE}/models`, {
    headers: { Authorization: `Bearer ${key}` },
  });
  if (!response.ok) {
    throw new Error(`deeprelay models request failed: ${response.status} ${response.statusText}`);
  }
  return response.json();
}

export function parseDeeprelayModels(raw: unknown): DeeprelayModel[] {
  const models = DeeprelayResponse.parse(raw).data;
  // Absence removes a model, so a list that parses but carries no chat models
  // (a truncated or error-shaped 200) must not read as a mass retirement.
  if (!models.some(isListedChat)) throw new Error("deeprelay catalog lists no active chat models");
  const seen = new Set<string>();
  for (const model of models) {
    if (seen.has(model.id)) throw new Error(`deeprelay catalog lists ${model.id} twice`);
    seen.add(model.id);
  }
  return models;
}

/** USD per 1M tokens from a price block, preferring the exact microcents field. */
export function usdPerMillion(block: PriceBlock | undefined, field: "input" | "output" | "cached_input") {
  if (block === undefined) return undefined;
  const microcents = block[`${field}_per_1m_tokens_microcents`];
  if (microcents !== undefined) return round6(microcents / 100_000_000);
  const cents = block[`${field}_per_1m_tokens_cents`];
  return cents === undefined ? undefined : round6(cents / 100);
}

function round6(value: number) {
  return Math.round(value * 1e6) / 1e6;
}

function hasPeakPricing(pricing: DeeprelayModel["pricing"]) {
  return pricing?.peak !== undefined && pricing.off_peak !== undefined && (pricing.peak_windows_utc?.length ?? 0) > 0;
}

/** The base (always-applicable) text prices: the peak rates when the model has peak/off-peak pricing. */
export function basePrices(pricing: NonNullable<DeeprelayModel["pricing"]>) {
  const block = hasPeakPricing(pricing) ? pricing.peak! : pricing;
  const input = usdPerMillion(block, "input");
  const output = usdPerMillion(block, "output");
  // A peak block without its own cached price falls back to the top-level one.
  const cacheRead = usdPerMillion(block, "cached_input") ?? usdPerMillion(pricing, "cached_input");
  return { input, output, cacheRead };
}

/**
 * Updates the fields the catalog is authoritative for: context and output
 * limits, text input/output/cache-read prices, the web search price, image
 * input, tool calling and structured output. Reasoning controls, the reasoning
 * field, cache details, off-peak overrides and header comments are
 * hand-authored from live probes and kept.
 */
export function buildDeeprelayModel(
  model: DeeprelayModel,
  existing: ExistingModel,
  v2?: Doc,
): { model: SyncedModel; v2Set?: Record<string, unknown> } {
  if (existing.reasoning === true && existing.reasoning_options === undefined) {
    throw new MissingReasoningOptionsError(
      model.id,
      "the file has no authored reasoning controls; probe the route's reasoning_effort levels and author capabilities.reasoning",
    );
  }
  const pricing = model.pricing;
  const prices = pricing === undefined ? undefined : basePrices(pricing);
  if (prices?.input === undefined || prices.output === undefined) {
    throw new Error(`deeprelay model ${model.id} has no token price in the catalog`);
  }

  const params = new Set(model.supported_parameters ?? []);
  const { base_model: baseModel, base_model_omit: baseModelOmit, ...current } = existing;
  const v2Set: Record<string, unknown> = {};

  const limit = {
    ...existing.limit,
    ...(model.context_length ? { context: model.context_length } : {}),
    ...(model.max_completion_tokens ? { output: model.max_completion_tokens } : {}),
  } as SyncedFullModel["limit"];

  const cost = {
    ...existing.cost,
    input: prices.input,
    output: prices.output,
    cache_read: prices.cacheRead,
  };
  // The catalog bills cache reads but says nothing about the cache's mechanism;
  // deeprelay's prefix cache is implicit. Authored cache details are kept.
  const capabilities = v2?.capabilities as Doc | undefined;
  if (prices.cacheRead !== undefined && capabilities?.cache === undefined) {
    v2Set.capabilities = withImplicitCache;
  }

  // Web search is billed per search (microcents); the catalog prices it per 1,000 searches.
  const perSearch = pricing?.per_search_microcents;
  v2Set["cost.web_search"] = model.web_search === true && perSearch
    ? { price: round6(perSearch / 100_000) }
    : undefined;

  // Image input is stated only by the `vision` parameter. The v1 view reduces
  // MIME types to kinds, so the file's own list is kept while image support is
  // unchanged, and the catalog's list is written when it changes.
  const vision = params.has("vision");
  const currentInput = existing.modalities?.input ?? ["text"];
  const imageChanged = currentInput.includes("image") !== vision
    || currentInput.some((kind) => kind !== "text" && kind !== "image");
  const modalities = imageChanged
    ? { input: (vision ? ["text", "image"] : ["text"]) as ("text" | "image")[], output: existing.modalities?.output ?? ["text"] }
    : existing.modalities;
  if (imageChanged) {
    v2Set.modalities = { input: vision ? IMAGE_INPUT : TEXT_INPUT, output: existing.modalities?.output ?? ["text"] };
  }

  const values = {
    ...current,
    attachment: modalities?.input.some((kind) => kind !== "text") ?? false,
    tool_call: params.has("tools"),
    // `false` is written only to retract a value the catalog no longer states.
    structured_output: params.has("structured_outputs")
      ? true
      : existing.structured_output === true ? false : existing.structured_output,
    cost,
    limit,
    modalities,
  } as SyncedFullModel;

  const synced = baseModel === undefined
    ? values
    : factorBaseModel(baseModel, values, limit, baseModelOmit);
  return { model: synced, v2Set };
}

// Adds `cache = { implicit = true }` next to the reasoning control, where
// deeprelay's files keep it, rather than at the end of the table.
function withImplicitCache(current: unknown): Doc {
  const capabilities = current !== null && typeof current === "object" ? current as Doc : {};
  if (capabilities.cache !== undefined) return capabilities;
  const entries = Object.entries(capabilities);
  const at = entries.findIndex(([key]) => key === "reasoning") + 1;
  entries.splice(at, 0, ["cache", { implicit: true }]);
  return Object.fromEntries(entries);
}

// ---- off-peak overrides: hand-authored, but checked against the catalog ----

const DAY_NAMES = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];

function minutes(hhmm: string) {
  const [hours, mins] = hhmm.split(":").map(Number);
  return hours! * 60 + mins!;
}

function hhmm(minute: number) {
  return `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
}

/**
 * The `when` conditions covering every UTC minute outside the peak windows, in
 * the form deeprelay's generator writes them. A window whose end is not after
 * its start runs past midnight into the next day.
 */
export function offPeakConditions(windows: PeakWindow[]): Doc[] {
  const peak = new Map<number, boolean[]>();
  for (let day = 1; day <= 7; day++) peak.set(day, new Array(1440).fill(false));
  for (const window of windows) {
    const start = minutes(window.start);
    const end = minutes(window.end);
    for (const day of window.days ?? [1, 2, 3, 4, 5, 6, 7]) {
      const spans: Array<[number, number, number]> = end > start
        ? [[day, start, end]]
        : [[day, start, 1440], [(day % 7) + 1, 0, end]];
      for (const [d, a, b] of spans) {
        for (let i = a; i < b; i++) peak.get(d)![i] = true;
      }
    }
  }
  const byRanges = new Map<string, { ranges: Array<[number, number]>; days: number[] }>();
  for (let day = 1; day <= 7; day++) {
    const flags = peak.get(day)!;
    const ranges: Array<[number, number]> = [];
    let i = 0;
    while (i < 1440) {
      if (flags[i]) {
        i++;
        continue;
      }
      let j = i;
      while (j < 1440 && !flags[j]) j++;
      ranges.push([i, j]);
      i = j;
    }
    if (ranges.length === 0) continue;
    const key = JSON.stringify(ranges);
    const entry = byRanges.get(key) ?? { ranges, days: [] };
    entry.days.push(day);
    byRanges.set(key, entry);
  }
  const out: Doc[] = [];
  for (const { ranges, days } of byRanges.values()) {
    const utc_days = { in: days.map((day) => DAY_NAMES[day - 1]!) };
    for (const [a, b] of ranges) {
      if (a === 0 && b === 1440) out.push({ utc_days });
      else if (a === 0) out.push({ utc_days, utc_hours: { lt: hhmm(b) } });
      else if (b === 1440) out.push({ utc_days, utc_hours: { gte: hhmm(a) } });
      else out.push({ utc_days, all: [{ utc_hours: { gte: hhmm(a) } }, { utc_hours: { lt: hhmm(b) } }] });
    }
  }
  return out;
}

function isTimeCondition(when: unknown) {
  const text = JSON.stringify(when ?? {});
  return text.includes("utc_days") || text.includes("utc_hours");
}

/**
 * Off-peak overrides are hand-authored (the runner keeps them), but the catalog
 * states them too. Report a file whose overrides no longer match the catalog's
 * off-peak prices and windows, so they are regenerated by hand.
 */
export function offPeakNotices(model: DeeprelayModel, v2: Doc | undefined): string[] {
  const text = ((v2?.cost as Doc | undefined)?.text ?? {}) as Doc;
  const inputOverrides = (((text.input as Doc | undefined)?.overrides ?? []) as Doc[]).filter((o) => isTimeCondition(o.when));
  const outputOverrides = (((text.output as Doc | undefined)?.overrides ?? []) as Doc[]).filter((o) => isTimeCondition(o.when));
  const pricing = model.pricing;
  if (pricing === undefined || !hasPeakPricing(pricing)) {
    return inputOverrides.length + outputOverrides.length > 0
      ? [`${model.id}: the file has time-of-day price overrides, but the catalog no longer lists peak/off-peak pricing; remove them by hand.`]
      : [];
  }
  const off = pricing.off_peak!;
  const input = usdPerMillion(off, "input");
  const output = usdPerMillion(off, "output");
  const cacheRead = usdPerMillion(off, "cached_input") ?? usdPerMillion(pricing, "cached_input");
  const conditions = offPeakConditions(pricing.peak_windows_utc!).map((when) => stable(when)).sort();
  const sameWhens = (overrides: Doc[]) => JSON.stringify(overrides.map((o) => stable(o.when)).sort()) === JSON.stringify(conditions);
  const inputOk = sameWhens(inputOverrides) && inputOverrides.every((o) =>
    o.price === input && ((o.cache as Doc | undefined)?.read ?? undefined) === cacheRead);
  const outputOk = sameWhens(outputOverrides) && outputOverrides.every((o) => o.price === output);
  if (inputOk && outputOk) return [];
  return [
    `${model.id}: the file's off-peak overrides don't match the catalog (pricing.off_peak input ${input}, cache read ${cacheRead}, output ${output}; peak_windows_utc ${JSON.stringify(pricing.peak_windows_utc)}); regenerate them by hand.`,
  ];
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stable((value as Doc)[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}
