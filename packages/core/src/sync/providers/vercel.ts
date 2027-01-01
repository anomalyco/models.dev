import { z } from "zod";
import { readFileSync } from "node:fs";
import path from "node:path";

import { describeModel } from "../../describe.js";
import { inferKimiFamily, ModelFamilyValues } from "../../family.js";
import { providerModelToV2 } from "../../model-file-v2.js";
import { ReasoningOption } from "../../schema.js";
import { HolidayV2Values, ServiceTierV2Values, type UtcDayV2 } from "../../schema-v2.js";
import { roundPrice } from "../../translate.js";
import { batchFactor, batchV2Set, withBatchV2Set, withBatchVariants } from "../batch.js";
import type { ExistingModel, SyncProvider, SyncedFullModel, SyncedModel } from "../index.js";
import { exactInputTypes } from "../mime.js";
import { fetchJsonWithRetry } from "./cloudflare-ai-gateway.js";
import { factorBaseModel, freeFamily, resolveCanonicalBaseModel, resolveMediaBaseModel } from "./openrouter.js";

const API_ENDPOINT = "https://ai-gateway.vercel.sh/v1/models";

const OUTPUT_LIMIT_OVERRIDES: Record<string, number> = {
  "alibaba/qwen3.6-27b": 65_536,
  "amazon/nova-2-lite": 65_535,
  "bytedance/seed-1.8": 32_768,
  "deepseek/deepseek-v3.1-terminus": 32_768,
  "inception/mercury-2": 50_000,
  "minimax/minimax-m2": 196_608,
  "quiverai/arrow-2": 65_536,
  "quiverai/arrow-2-telos": 65_536,
  // Catalog max_tokens (1,000,000) is close to, not equal to, the 1,048,576 context, so
  // contextOutput doesn't catch it; 65,536 is the lab file's cap.
  "thinkingmachines/inkling-2-mini": 65_536,
  "zai/glm-5-turbo": 131_072,
};

// The catalog has no `vision` tag for these, but Vercel's docs say they take images:
// https://vercel.com/docs/ai-gateway/sdks-and-apis/openai-decisions#input
const VISION_MODELS = new Set(["openai/gpt-6-luna-decisions"]);

// Still listed in /v1/models, but every call fails upstream; do not rediscover them.
const RETIRED_MODELS = new Set([
  // Prodia: "Job type is no longer available" (checked 2026-10-28).
  "prodia/flux-fast-schnell",
]);

const KnownModelType = z.enum([
  "language",
  "embedding",
  "image",
  "video",
  "reranking",
  "transcription",
  "speech",
  "realtime",
  "evaluation",
]);

const PricingTier = z.object({
  cost: z.string(),
  min: z.number().optional(),
  max: z.number().optional(),
});

const Pricing = z.object({
  input: z.string().optional(),
  output: z.string().optional(),
  input_cache_read: z.string().optional(),
  input_cache_write: z.string().optional(),
  input_tiers: z.array(PricingTier).optional(),
  output_tiers: z.array(PricingTier).optional(),
  input_cache_read_tiers: z.array(PricingTier).optional(),
  input_cache_write_tiers: z.array(PricingTier).optional(),
  // Per-token audio input price on multimodal language models.
  audio_input_token_cost: z.string().optional(),
  // USD per 1,000 searches (or grounded prompts), not per token.
  web_search: z.string().optional(),
  // Per-tier token prices, e.g. { flex: { input, output, input_cache_read } }.
  // Read with safeParse in serviceTierCost so a new shape can't fail the sync.
  service_tiers: z.unknown().optional(),
  // Fast-mode token prices for models served via gateway.speed = "fast".
  fast: z.unknown().optional(),
}).passthrough();

const VercelModelFields = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().optional(),
  created: z.number(),
  released: z.number().optional(),
  context_window: z.number().optional().default(0),
  max_tokens: z.number().optional().default(0),
  // Vercel adds new model types without notice ("evaluation" appeared Sep 2026
  // and broke the sync with a ZodError). The trailing z.string() keeps the
  // schema forward-compatible so future types fall through to the default
  // text/text handling in buildVercelModel instead of failing the whole sync.
  type: KnownModelType.or(z.string()),
  // Routing aliases such as `vercel/auto` carry `kind: "router"` (and custom team routers `type: "router"`).
  kind: z.string().optional(),
  tags: z.array(z.string()).optional().default([]),
  supported_parameters: z.array(z.string()).optional().default([]),
  // Keep the catalog parse forward-compatible with new control shapes or
  // effort values; unresolved options retain the authored menu below.
  reasoning_options: z.array(z.unknown()).optional(),
  pricing: Pricing.optional(),
  // Shutdown time in ms; the catalog keeps listing the model until then.
  deprecated_at: z.number().optional(),
  // Set by withVideoInputVariants when the endpoints page couldn't tell the listing's video prices apart.
  video_pricing_issue: z.string().optional(),
}).passthrough();

export const VercelModel = VercelModelFields.extend({
  // The model's `<id>-batch` variant, attached by parseModels.
  batch_variant: VercelModelFields.optional(),
  // Set by parseModels on a `-batch` variant whose base model the catalog doesn't list.
  batch_without_base: z.boolean().optional(),
  // Set by parseModels when the catalog also lists a separate `<id>-fast` entry.
  has_fast_variant: z.boolean().optional(),
});

const VercelResponse = z.object({
  data: z.array(VercelModel),
}).passthrough();

export type VercelModel = z.infer<typeof VercelModel>;

export const vercel = {
  id: "vercel",
  name: "Vercel AI Gateway",
  modelsDir: "providers/vercel/models",
  preserveSymlinks: true,
  // translateModel keeps authored descriptions itself (keepDescription).
  preserveDescriptions: false,
  async fetchModels() {
    const response = await fetch(API_ENDPOINT);
    if (!response.ok) {
      throw new Error(`Vercel AI Gateway request failed: ${response.status} ${response.statusText}`);
    }
    return withVideoInputVariants(await response.json());
  },
  parseModels(raw) {
    const models = VercelResponse.parse(raw).data.filter((model) => !RETIRED_MODELS.has(model.id));
    const ids = new Set(models.map((model) => model.id));
    return withBatchVariants(
      models.map((model) => (ids.has(`${model.id}-fast`) ? { ...model, has_fast_variant: true } : model)),
      "-batch",
    );
  },
  sourceNotices(models) {
    return [
      ...models
        .filter((model) => model.batch_without_base)
        .map((model) => `${model.id}: batch variant without its base model in the catalog, so no batch price`),
      ...models
        .filter((model) => model.batch_variant !== undefined && MEDIA_TYPES[model.type] !== undefined)
        .map((model) => `${model.batch_variant!.id}: batch prices of ${model.type} models aren't synced`),
      ...models
        .filter((model) => peakPricingOf(model) !== undefined && MEDIA_TYPES[model.type] !== undefined)
        .map((model) => `${model.id}: peak prices of ${model.type} models aren't synced`),
    ];
  },
  translateModel(model, context) {
    if (model.batch_without_base) return undefined;
    // Team custom routers (`type: "router"`, returned on authenticated requests) lack the `type: "language"`
    // shape buildVercelModel expects: never auto-create them, and keep any hand-authored local file as written.
    if (model.type === "router") {
      const current = context.v2?.(model.id);
      if (current !== undefined) return { id: model.id, v2: current };
      const authored = context.authored(model.id);
      return authored === undefined ? undefined : { id: model.id, model: authored as SyncedModel, keepHeader: true };
    }
    // Public routing aliases (e.g. `vercel/auto` with `type: "language"`, `kind: "router"`) carry no pricing,
    // lab identity, or reasoning_options: skip auto-creating incomplete stubs for unauthored routers, while
    // letting existing hand-authored ones sync limits, status, and catalog flags normally.
    if (model.kind === "router" && context.existing(model.id) === undefined) {
      return undefined;
    }
    const mediaType = MEDIA_TYPES[model.type];
    if (mediaType !== undefined) {
      const current = context.v2?.(model.id);
      const v2 = buildVercelMediaModel(model, mediaType, current, context.authored(model.id));
      const { conflict } = vercelMediaCost(model, mediaType);
      const cache = vercelCache(model);
      if (cache !== undefined) v2.capabilities = { ...v2.capabilities, cache: cache((current?.capabilities as Doc | undefined)?.cache) };
      const webSearch = webSearchCost(model);
      if (webSearch !== undefined) v2.cost = { ...v2.cost, web_search: webSearch((current?.cost as Doc | undefined)?.web_search) };
      return {
        id: model.id,
        v2,
        header: MEDIA_HEADERS[mediaType] + realtimePriceNote(model),
        ...(conflict === undefined
          ? {}
          : { notices: [`${model.id}: prices not synced, ${model.video_pricing_issue ?? conflict}; the file keeps its cost`] }),
      };
    }
    const existing = context.existing(model.id);
    const routeBase = freeRouteBase(model.id);
    const baseModel = existing?.base_model ?? resolveVercelBaseModel(model.id);
    const inherited = routeBase === undefined ? undefined : context.existing(routeBase);
    const translated = keepDescription(buildVercelModel(
      model,
      existing,
      inherited ?? (baseModel === undefined || baseModel === model.id ? undefined : context.existing(baseModel)),
    ), context.authored(model.id));
    const cache = vercelCache(model);
    const type = existing?.type ?? (baseModel === undefined ? undefined : labDoc(baseModel)?.type);
    // Without a catalog price there is nothing to scale, so the file's batch support is kept too.
    const batch = translated.cost === undefined ? undefined : vercelBatch(model, type);
    const peak = peakPricing(model, languageImagePrices(model, type) !== undefined);
    const v2Set = withBatchV2Set({
      ...(model.type === "evaluation" ? { api: structuredClone(DECISION_APIS) } : {}),
      ...(model.type === "language" && (type ?? "chat") === "chat"
        ? {
          api: chatApis,
          "capabilities.tools": (current: unknown) =>
            toolChoice(model, existing, baseModel === undefined ? undefined : labToolChoice(baseModel), current),
        }
        : {}),
      // The catalog only names kinds (vision, file-input); a kind the lab spells out takes the lab's MIME types.
      ...(baseModel === undefined ? {} : { "modalities.input": exactInputTypes(baseModel) }),
      ...(cache === undefined ? {} : { "capabilities.cache": cache }),
      ...languageImageCost(model, type),
      ...languageAudioCost(model),
      ...webSearchSet(model),
      ...(translated.cost === undefined ? tierMultipliers(model) : withPeakMultipliers(tierMultipliers(model), peak.set)),
    }, batch?.v2Set ?? {});
    const notices = [...(batch?.notices ?? []), ...peak.notices];
    return {
      id: model.id,
      model: translated,
      header: translated.reasoning_options?.some((option) => option.type === "toggle")
        ? "# Toggle: reasoning.enabled = true|false\n# https://vercel.com/docs/ai-gateway/sdks-and-apis/openai-chat-completions/reasoning\n"
        : undefined,
      ...(Object.keys(v2Set).length > 0 ? { v2Set } : {}),
      // A new file doesn't inherit batch support the catalog doesn't list.
      unsupported: batch !== undefined && batch.factor === undefined ? ["capabilities.batch"] : undefined,
      notices: notices.length > 0 ? notices : undefined,
    };
  },
} satisfies SyncProvider<VercelModel>;

// Like the shared preserveDescription, except that a file gaining a base_model takes the
// lab's description instead of keeping the one it was generated with standalone.
export function keepDescription(model: SyncedModel, authored: ExistingModel | undefined): SyncedModel {
  if (model.description !== undefined || authored?.description === undefined) return model;
  if ("base_model" in model && model.base_model !== undefined && authored.base_model === undefined) return model;
  return { ...model, description: authored.description } as SyncedModel;
}

// The catalog lists each model the batch API serves again as `<id>-batch`, priced at its batch rates ("50% for most
// models"). parseModels attaches each variant to its base model, whose file gets the batch prices as a multiplier:
// removed when the catalog lists no variant, kept with a notice when the variant's prices aren't one factor of the base's.
// https://vercel.com/docs/ai-gateway/models-and-providers/batch-processing
function vercelBatch(model: VercelModel, type: string | undefined) {
  const variant = model.batch_variant;
  if (variant === undefined) return { v2Set: batchV2Set(undefined), factor: undefined };
  const result = vercelBatchFactor(model, variant, type);
  if ("reason" in result) {
    return { v2Set: {}, factor: undefined, notices: [`${variant.id}: batch price not synced: ${result.reason}`] };
  }
  return { v2Set: batchV2Set(result.factor), factor: result.factor };
}

// The token prices buildCost syncs, with their context tiers.
const BATCH_PRICES = [
  ["input", "input_tiers", ["text", "input", "price"]],
  ["output", "output_tiers", ["text", "output", "price"]],
  ["input_cache_read", "input_cache_read_tiers", ["text", "input", "cache", "read"]],
  ["input_cache_write", "input_cache_write_tiers", ["text", "input", "cache", "write"]],
] as const;

/**
 * The batch multiplier's factor from a model's prices and its `-batch` variant's, or why there is none. `type` is the
 * model's resolved type: an image model's per-image prices are compared too, as languageImageCost writes them.
 */
export function vercelBatchFactor(
  model: Pick<VercelModel, "type" | "pricing">,
  variant: Pick<VercelModel, "pricing">,
  type: string | undefined,
) {
  const base = model.pricing ?? {};
  const batch = variant.pricing ?? {};
  // The factor doesn't scale web search. Batch variants list no web search price, so the base's stands.
  if (base.web_search !== undefined && batch.web_search !== undefined && Number(base.web_search) !== Number(batch.web_search)) {
    return { reason: "web_search differs in batch" };
  }
  const tokens = BATCH_PRICES.flatMap(([key, tiers, path]) => {
    const from = tieredPrice(base[key], base[tiers]);
    const to = tieredPrice(batch[key], batch[tiers]);
    const sizes = [...new Set([0, ...from.thresholds, ...to.thresholds])].sort((a, b) => a - b);
    return sizes.map((size) => ({
      path: [...path],
      when: size === 0 ? "" : `context >= ${size}`,
      base: size === 0 ? from.base : from.at(size),
      batch: size === 0 ? to.base : to.at(size),
    }));
  });
  const audioBase = price(base.audio_input_token_cost);
  const audioBatch = price(batch.audio_input_token_cost);
  const audio = audioBase !== undefined || audioBatch !== undefined
    ? [{ path: ["audio", "input", "price"], when: "", base: audioBase, batch: audioBatch }]
    : [];
  if (languageImagePrices(model, type) === undefined) return batchFactor([...tokens, ...audio]);
  const from = imagePricesByCondition(base);
  const to = imagePricesByCondition(batch);
  // The factor's `image.output` scales the per-image price and its size or quality overrides alike.
  const images = [...new Set([...from.keys(), ...to.keys()])].map((when) => ({
    path: ["image", "output"],
    when,
    base: from.get(when),
    batch: to.get(when),
  }));
  return batchFactor([...tokens, ...audio, ...images]);
}

// Per-image prices by condition ("" for the price without one), as conditionalPrice reads them: an entry without
// conditions replaces the plain `image` price.
function imagePricesByCondition(pricing: Record<string, unknown>) {
  const images = readImagePrices(pricing);
  return new Map([
    ...(images?.base === undefined ? [] : [["", images.base] as const]),
    ...(images?.entries ?? []).map((entry) => [Object.keys(entry.when).length === 0 ? "" : JSON.stringify(entry.when), entry.price] as const),
  ]);
}

// Chat-style image models (Gemini image) list token prices plus per-image prices;
// the per-image prices are the image output cost.
function languageImageCost(model: VercelModel, type: string | undefined) {
  const images = languageImagePrices(model, type);
  if (images === undefined) return {};
  return { "cost.image": { output: { unit: "image", ...conditionalPrice(images.entries, images.base) } } };
}

// Multimodal language models (e.g. Gemini Flash) list an audio input token price
// alongside text token prices.
function languageAudioCost(model: Pick<VercelModel, "pricing">) {
  const audioInput = price(model.pricing?.audio_input_token_cost);
  if (audioInput === undefined) return {};
  return {
    "cost.audio": (current: unknown) => {
      const doc = current !== null && typeof current === "object" ? current as Doc : {};
      const input = doc.input !== null && typeof doc.input === "object" ? doc.input as Doc : {};
      return { ...doc, input: { ...input, price: audioInput } };
    },
  };
}

function languageImagePrices(model: Pick<VercelModel, "type" | "pricing">, type: string | undefined) {
  if (model.type !== "language" || type !== "image") return undefined;
  return readImagePrices(model.pricing ?? {});
}

// imagePrices, or undefined when the pricing lists none or none CostV2 can express.
function readImagePrices(pricing: Record<string, unknown>) {
  try {
    return imagePrices(pricing);
  } catch (error) {
    if (error instanceof Unrepresentable) return undefined;
    throw error;
  }
}

// `pricing.web_search` is USD per 1,000 searches. Overrides already in the file are kept.
// https://vercel.com/docs/ai-gateway/models-and-providers/web-search
export function webSearchCost(model: Pick<VercelModel, "pricing">) {
  const value = Number(model.pricing?.web_search);
  if (model.pricing?.web_search === undefined || !Number.isFinite(value) || value <= 0) return undefined;
  return (current: unknown) => ({ ...(current !== null && typeof current === "object" ? current : {}), price: value });
}

// The catalog prices web search the same on every service tier, so once a file
// has a web search price, a plain-number tier factor (which would scale it too)
// becomes a text-only one.
export function tierMultipliers(model: Pick<VercelModel, "pricing" | "has_fast_variant">) {
  const tiers = serviceTierCost(model) as Record<string, (current: unknown) => unknown>;
  if (webSearchCost(model) === undefined) return tiers;
  const synced = tiers["cost.multipliers"];
  return {
    ...tiers,
    "cost.multipliers": (current: unknown) => {
      const list = textOnlyTierFactors(current);
      return synced === undefined ? list : synced(list);
    },
  };
}

const PeakWindow = z.object({
  start_minute_utc: z.number().int().min(0).max(1440),
  end_minute_utc: z.number().int().min(0).max(1440),
  days_of_week: z.array(z.number().int().min(0).max(7)).min(1).optional(),
}).strict();
const PeakPricing = z.object({
  multiplier: z.number().positive(),
  windows: z.array(PeakWindow),
  holiday_calendar: z.string().optional(),
}).strict();

// `days_of_week` numbers: DeepSeek's peak days, Monday to Friday (https://api-docs.deepseek.com/quick_start/pricing),
// are listed as [1, 2, 3, 4, 5], so 1 is Monday. 6 is Saturday and Sunday is 0 or 7, whether the count starts on
// Sunday (0) or Monday (ISO, 7).
const WEEKDAYS: Record<number, UtcDayV2> = { 0: "sun", 1: "mon", 2: "tue", 3: "wed", 4: "thu", 5: "fri", 6: "sat", 7: "sun" };
const WEEK: UtcDayV2[] = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];

// `pricing.peak_pricing` multiplies prices during UTC windows given in minutes after midnight (Particle-1:
// `{ multiplier: 2, windows: [{ start_minute_utc: 540, end_minute_utc: 90 }] }`, 09:00 to 01:30). It becomes one
// text multiplier on `utc_hours`, with a window that crosses midnight split by `any`. A window's `days_of_week`
// adds `utc_days` (once for the rule when every window lists the same days), and `holiday_calendar` leaves out that
// country's public holidays (DeepSeek V4.1 Flash 1214: Monday to Friday, `cn`). The sync owns the multipliers
// whose only conditions are `utc_hours`, `utc_days` and `holiday`: replaced while the catalog lists a surcharge, removed once it lists none
// (no peak_pricing, multiplier 1 or no windows). A shape it can't express, or a `-batch` variant whose peak pricing
// differs (the batch multiplier applies on top, so both must peak alike), leaves the file's multipliers as they are,
// with a notice. Only text prices are scaled, so a model with per-image prices also gets a notice. Media models
// are reported in sourceNotices: their costs aren't synced with peak prices.
export function peakPricing(model: Pick<VercelModel, "id" | "pricing" | "batch_variant">, imagePrices = false) {
  const raw = peakPricingOf(model);
  const none = { set: (current: unknown) => withPeakMultiplier(current, undefined), notices: [] as string[] };
  if (raw === undefined) return none;
  const unsynced = (reason: string) => ({
    set: (current: unknown) => current,
    notices: [`${model.id}: peak pricing not synced, ${reason}: ${JSON.stringify(raw)}`],
  });
  const parsed = PeakPricing.safeParse(raw);
  if (!parsed.success) return unsynced("unknown shape");
  if (parsed.data.multiplier === 1 || parsed.data.windows.length === 0) return none;
  const holiday = parsed.data.holiday_calendar?.toUpperCase();
  if (holiday !== undefined && !(HolidayV2Values as readonly string[]).includes(holiday)) {
    return unsynced(`unknown holiday calendar ${parsed.data.holiday_calendar}`);
  }
  if (parsed.data.windows.some((window) => window.days_of_week !== undefined && window.start_minute_utc > window.end_minute_utc && window.end_minute_utc !== 0)) {
    return unsynced("a window with days_of_week crosses midnight");
  }
  const hours = peakWhen(parsed.data.windows);
  if (hours === undefined) return unsynced("a window is empty or covers the whole day");
  const when = holiday === undefined ? hours : { ...hours, not: { holiday: { equals: holiday } } };
  if (model.batch_variant !== undefined && JSON.stringify(peakPricingOf(model.batch_variant)) !== JSON.stringify(raw)) {
    return unsynced(`${model.batch_variant.id} lists different peak pricing`);
  }
  const rule = { when, factor: { text: parsed.data.multiplier } };
  return {
    set: (current: unknown) => withPeakMultiplier(current, rule),
    notices: imagePrices ? [`${model.id}: peak multiplier scales text prices only, not image prices`] : [],
  };
}

function peakPricingOf(model: Pick<VercelModel, "pricing">) {
  return (model.pricing as Record<string, unknown> | undefined)?.peak_pricing;
}

function withPeakMultipliers(tiers: Record<string, unknown>, peak: (current: unknown) => unknown) {
  const own = tiers["cost.multipliers"] as ((current: unknown) => unknown) | undefined;
  return { ...tiers, "cost.multipliers": (current: unknown) => peak(own === undefined ? current : own(current)) };
}

function peakWhen(windows: z.infer<typeof PeakWindow>[]): Doc | undefined {
  const conditions = windows.map(peakWindow);
  if (conditions.some((condition) => condition === undefined)) return undefined;
  const days = windows.map((window) => peakDays(window.days_of_week));
  const shared = days.every((list) => JSON.stringify(list) === JSON.stringify(days[0])) ? days[0] : undefined;
  if (shared !== undefined || days.every((list) => list === undefined)) {
    const hours = conditions.length === 1 ? conditions[0]! : { any: conditions };
    return shared === undefined ? hours : { utc_days: { in: shared }, ...hours };
  }
  return {
    any: conditions.map((condition, at) => {
      const list = days[at];
      return list === undefined ? condition : { all: [{ utc_days: { in: list } }, condition] };
    }),
  };
}

// A window's days as `utc_days` values in week order, or undefined when it lists none or every day.
function peakDays(days: number[] | undefined): UtcDayV2[] | undefined {
  if (days === undefined) return undefined;
  const set = new Set(days.map((day) => WEEKDAYS[day]!));
  return set.size === WEEK.length ? undefined : WEEK.filter((day) => set.has(day));
}

// One window as a `utc_hours` condition, or undefined when it is empty or covers the whole day.
function peakWindow(window: z.infer<typeof PeakWindow>): Doc | undefined {
  const start = window.start_minute_utc;
  const end = window.end_minute_utc === 0 ? 1440 : window.end_minute_utc;
  if (start === 1440 || start === end || (start === 0 && end === 1440)) return undefined;
  const from = { utc_hours: { gte: utcTime(start) } };
  const to = { utc_hours: { lt: utcTime(end) } };
  if (start > end) return { any: [from, to] };
  if (start === 0) return to;
  if (end === 1440) return from;
  return { all: [from, to] };
}

function utcTime(minutes: number) {
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}

function withPeakMultiplier(current: unknown, rule: Doc | undefined) {
  const list = Array.isArray(current) ? current : [];
  const index = list.findIndex(isPeakRule);
  if (rule === undefined) {
    if (index === -1) return current;
    const kept = list.filter((item) => !isPeakRule(item));
    return kept.length > 0 ? kept : undefined;
  }
  if (index === -1) return [...list, rule];
  return list.flatMap((item, at) => (at === index ? [rule] : isPeakRule(item) ? [] : [item]));
}

function isPeakRule(rule: unknown) {
  return rule !== null && typeof rule === "object" && onlySchedule((rule as Doc).when);
}

const SCHEDULE_KEYS = new Set(["utc_hours", "utc_days", "holiday"]);

function onlySchedule(when: unknown): boolean {
  if (when === null || typeof when !== "object" || Array.isArray(when)) return false;
  const entries = Object.entries(when);
  return entries.length > 0 && entries.every(([key, value]) =>
    SCHEDULE_KEYS.has(key)
    || (key === "not" && onlySchedule(value))
    || ((key === "any" || key === "all") && Array.isArray(value) && value.length > 0 && value.every(onlySchedule))
  );
}

function textOnlyTierFactors(current: unknown) {
  if (!Array.isArray(current)) return current;
  return current.map((rule: Doc) =>
    tierRule(rule) !== undefined && typeof rule.factor === "number" ? { ...rule, factor: { text: rule.factor } } : rule
  );
}

function webSearchSet(model: VercelModel) {
  if (model.pricing === undefined) return {};
  const cost = webSearchCost(model);
  return { "cost.web_search": cost };
}

const TierPrice = z.object({
  input: z.string().optional(),
  output: z.string().optional(),
  input_cache_read: z.string().optional(),
  input_cache_write: z.string().optional(),
}).passthrough();
const TierPrices = z.record(TierPrice);

const TIER_PRICE_KEYS = ["input", "output", "input_cache_read", "input_cache_write"] as const;
// Existing Vercel files list priority before flex.
const MULTIPLIER_ORDER = ["priority", "flex", "ultrafast", "fast", "standby"];

function serviceTierFactors(pricing: VercelModel["pricing"], hasFastVariant = false) {
  if (pricing === undefined) return undefined;
  const raw = pricing as Record<string, unknown>;
  const factors = new Map<string, unknown>();
  let unknownServiceTiers = false;
  if (raw.service_tiers !== undefined) {
    const parsed = TierPrices.safeParse(raw.service_tiers);
    if (!parsed.success) return undefined;
    for (const [tier, prices] of Object.entries(parsed.data)) {
      if (!(ServiceTierV2Values as readonly string[]).includes(tier)) continue;
      const factor = tierFactor(raw, prices);
      if (factor !== undefined) factors.set(tier, factor);
    }
    unknownServiceTiers = Object.keys(parsed.data).length > 0 && factors.size === 0;
  }
  // Models without a separate `<id>-fast` catalog entry expose fast mode via `pricing.fast`
  // (https://vercel.com/docs/ai-gateway/models-and-providers/fast-mode).
  if (!hasFastVariant && raw.fast !== undefined && !factors.has("fast")) {
    const parsedFast = TierPrice.safeParse(raw.fast);
    if (parsedFast.success) {
      const factor = tierFactor(raw, parsedFast.data);
      if (factor !== undefined) factors.set("fast", factor);
    }
  }
  // If the catalog listed tiers we couldn't recognize or compute, keep the file's tiers as they are.
  if (unknownServiceTiers && factors.size === 0) return undefined;
  return factors;
}

// `pricing.service_tiers` lists each tier's token prices (and `pricing.fast` does
// the same for fast-mode models that have no separate `<id>-fast` entry). Each
// tier becomes a `service_tier` value and a multiplier on text prices only (object
// factor, so web_search is unscaled): `{ text = 2 }` when every listed price
// scales the same, else per price. A price the tier doesn't list (Gemini flex
// cache reads) keeps the standard rate. Tiers the catalog drops are cleared along
// with their multipliers; non-text factor parts (audio) on remaining tiers and
// other multipliers (region, batch, peak) stay as the file has them.
export function serviceTierCost(model: Pick<VercelModel, "pricing" | "has_fast_variant">) {
  const factors = serviceTierFactors(model.pricing, model.has_fast_variant);
  if (factors === undefined) return {};
  const tierOrder = (tier: string) => (ServiceTierV2Values as readonly string[]).indexOf(tier);
  const multiplierOrder = (tier: string) => MULTIPLIER_ORDER.indexOf(tier);
  const nextTiers = [...factors.keys()].sort((a, b) => tierOrder(a) - tierOrder(b));
  return {
    "capabilities.service_tier": () => (nextTiers.length > 0 ? nextTiers : undefined),
    "cost.multipliers": (current: unknown) => {
      const list = (Array.isArray(current) ? [...current] as Doc[] : []).filter((rule) => {
        const tier = tierRule(rule);
        return tier === undefined || factors.has(tier);
      });
      const tiers = [...factors.keys()].sort((a, b) => multiplierOrder(a) - multiplierOrder(b));
      for (const tier of tiers) {
        const text = factors.get(tier);
        const index = list.findIndex((rule) => tierRule(rule) === tier);
        if (index === -1) {
          list.push({ when: { service_tier: { equals: tier } }, factor: { text } });
          continue;
        }
        const factor = list[index]!.factor;
        list[index] = {
          ...list[index],
          factor: factor !== null && typeof factor === "object" ? { ...factor, text } : { text },
        };
      }
      return list.length > 0 ? list : undefined;
    },
  };
}

function pruneExperimentalModes(
  experimental: ExistingModel["experimental"],
  factors: Map<string, unknown> | undefined,
): ExistingModel["experimental"] {
  if (experimental === undefined || factors === undefined) return experimental;
  const modes = experimental.modes;
  if (modes === undefined) return experimental;
  const kept = Object.fromEntries(
    Object.entries(modes).filter(([, mode]) => {
      const tier = (mode as { provider?: { body?: { service_tier?: unknown } } })?.provider?.body?.service_tier;
      return typeof tier !== "string"
        || !(ServiceTierV2Values as readonly string[]).includes(tier)
        || factors.has(tier);
    }),
  );
  if (Object.keys(kept).length === Object.keys(modes).length) return experimental;
  const { modes: _modes, ...rest } = experimental;
  const next = Object.keys(kept).length > 0 ? { ...rest, modes: kept } : rest;
  return Object.keys(next).length > 0 ? next : undefined;
}

function tierFactor(pricing: Record<string, unknown>, prices: Record<string, unknown>) {
  const ratios: Partial<Record<(typeof TIER_PRICE_KEYS)[number], number>> = {};
  let unscaled = false;
  for (const key of TIER_PRICE_KEYS) {
    const base = Number(pricing[key]);
    if (pricing[key] === undefined || !Number.isFinite(base) || base <= 0) continue;
    const tier = Number(prices[key]);
    if (prices[key] === undefined || !Number.isFinite(tier) || tier < 0) {
      unscaled = true;
      continue;
    }
    ratios[key] = Math.round((tier / base) * 1e10) / 1e10;
  }
  if (ratios.input === undefined || ratios.output === undefined) return undefined;
  const values = Object.values(ratios);
  if (!unscaled && values.every((value) => value === values[0])) return values[0];
  const cache = {
    ...(ratios.input_cache_read === undefined ? {} : { read: ratios.input_cache_read }),
    ...(ratios.input_cache_write === undefined ? {} : { write: ratios.input_cache_write }),
  };
  return {
    input: { price: ratios.input, ...(Object.keys(cache).length > 0 ? { cache } : {}) },
    output: { price: ratios.output },
  };
}

// The tier a multiplier applies to, when its only condition is one service tier.
function tierRule(rule: Doc) {
  const when = rule?.when;
  if (when === null || typeof when !== "object" || Object.keys(when).length !== 1) return undefined;
  const condition = when.service_tier;
  return condition !== null && typeof condition === "object" && Object.keys(condition).length === 1
    ? condition.equals
    : undefined;
}

// A tool-calling model that lists `tool_choice` takes "auto", "none", "required"
// and a named function, narrowed to the base model's own `choice` when its lab
// file sets one. A choice equal to the lab's is inherited, not restated.
// https://vercel.com/docs/ai-gateway/inputs-and-tools/tool-use
// https://vercel.com/docs/ai-gateway/sdks-and-apis/openai-chat-completions/tool-calling
function toolChoice(model: VercelModel, existing: ExistingModel | undefined, labChoice: unknown[] | undefined, current: unknown) {
  const { choice: _choice, ...rest } = (current ?? {}) as Doc;
  const tools = catalogFlag(existing?.tool_call, model.tags.includes("tool-use"));
  const choice = ["auto", "none", "required", "tool"].filter((value) => labChoice?.includes(value) ?? true);
  if (!tools || !model.supported_parameters.includes("tool_choice") || sameChoice(choice, labChoice)) {
    return Object.keys(rest).length > 0 ? rest : undefined;
  }
  return { ...rest, supported: true, choice };
}

// A file's true is kept, and its false only while the catalog doesn't tag the model,
// so a tag the catalog adds later (Step 5 Preview gained tool-use and reasoning) turns it on.
function catalogFlag(stored: boolean | undefined, tagged: boolean) {
  return stored === true || tagged;
}

function sameChoice(choice: string[], labChoice: unknown[] | undefined) {
  return labChoice !== undefined && choice.length === labChoice.length && choice.every((value) => labChoice.includes(value));
}

// The `tools.choice` a lab file sets for the model on every host.
function labToolChoice(modelID: string) {
  const tools = labDoc(modelID)?.capabilities?.tools;
  return Array.isArray(tools?.choice) ? tools.choice as unknown[] : undefined;
}

// The catalog tags each model `implicit-caching` and/or `explicit-caching`. An
// untagged model with a cache read price caches implicitly, except Anthropic's,
// which only cache with explicit markers. Details a file already has for a kind
// (TTLs, breakpoints) are kept; other untagged models keep whatever the file says.
export function vercelCache(model: Pick<VercelModel, "id" | "tags" | "pricing">) {
  const tagged = model.tags.includes("implicit-caching") || model.tags.includes("explicit-caching");
  const priced = !tagged && model.pricing?.input_cache_read !== undefined;
  const anthropic = model.id.startsWith("anthropic/");
  const implicit = model.tags.includes("implicit-caching") || (priced && !anthropic);
  const explicit = model.tags.includes("explicit-caching") || (priced && anthropic);
  if (!implicit && !explicit) return undefined;
  const kind = (current: unknown) => (current !== null && typeof current === "object" ? current : true);
  return (current: { implicit?: unknown; explicit?: unknown } | false | undefined) => ({
    ...(implicit ? { implicit: kind(current && current.implicit) } : {}),
    ...(explicit ? { explicit: kind(current && current.explicit) } : {}),
  });
}

export function buildVercelModel(
  model: VercelModel,
  existing: ExistingModel | undefined,
  base: ExistingModel | undefined = undefined,
): SyncedModel {
  const tags = new Set(VISION_MODELS.has(model.id) ? [...model.tags, "vision"] : model.tags);
  const releaseDate = model.released
    ? dateFromTimestamp(model.released)
    : existing?.release_date ?? new Date().toISOString().slice(0, 10);
  const context = model.context_window > 0
    ? model.context_window
    : existing?.limit?.context ?? 0;
  const labOutput = labOutputLimit(existing?.base_model ?? resolveVercelBaseModel(model.id));
  const output = OUTPUT_LIMIT_OVERRIDES[model.id] ?? (model.max_tokens > 0
    ? contextOutput(model, labOutput, context) ?? model.max_tokens
    : existing?.limit?.output ?? 0);
  const input = model.id.startsWith("openai/") && context > output
    ? context - output
    : undefined;
  const cost = buildCost(model.pricing, existing?.cost);
  const modalities: NonNullable<SyncedFullModel["modalities"]> = {
    input: model.type === "transcription"
      ? ["audio"]
      : model.type === "realtime"
      ? ["text", "audio"]
      : ["text", tags.has("vision") ? "image" : undefined, tags.has("file-input") ? "pdf" : undefined]
        .filter((value): value is "text" | "image" | "pdf" => value !== undefined),
    output: model.type === "speech"
      ? ["audio"]
      : model.type === "realtime"
      ? ["text", "audio"]
      : model.type === "image"
      ? ["image"]
      : model.type === "video"
      ? ["video"]
      : tags.has("video-generation")
      ? ["video"]
      : tags.has("image-generation")
      ? ["text", "image"]
      : ["text"],
  };

  // Self-heal bogus `family = "o"` stamps left by the old substring matcher
  // (e.g. cohere rerank, fish-audio, alibaba wan). Same precedent as OpenRouter.
  const inferredFamily = inferFamily(model.id, model.name);
  const family = existing?.family === "o" && inferredFamily !== "o"
    ? inferredFamily
    : (existing?.family ?? inferredFamily);
  // A stored false only turns true when the catalog also lists reasoning controls we can
  // publish, so a tagged model without them keeps its false until someone researches its controls.
  const reasoning = catalogFlag(
    existing?.reasoning,
    tags.has("reasoning") && (existing?.reasoning !== false || catalogReasoningOptions(model) !== undefined),
  );

  const synced: SyncedFullModel = {
    type: model.type === "evaluation" ? "decision" : existing?.type,
    name: existing?.name ?? model.name,
    description: model.type === "evaluation"
      ? existing?.description ?? model.description ?? "Decision model for typed evaluation of shared state"
      : existing?.description ?? describeModel({
      id: model.id,
      name: existing?.name ?? model.name,
      family,
      reasoning,
      tool_call: model.type === "language"
        ? catalogFlag(existing?.tool_call, tags.has("tool-use"))
        : tags.has("tool-use"),
      structured_output: existing?.structured_output,
      open_weights: existing?.open_weights ?? false,
      limit: { context, input, output },
      modalities,
    }),
    family,
    release_date: releaseDate,
    last_updated: existing?.last_updated ?? releaseDate,
    // Follows the synced input modalities, so a model that gains image or PDF input
    // doesn't keep a stale text-only attachment flag the v2 file can't express.
    attachment: modalities.input.some((value) => value !== "text"),
    reasoning,
    reasoning_options: reasoning ? vercelReasoningOptions(model, existing, base) : undefined,
    temperature: existing?.temperature,
    tool_call: model.type === "language"
      ? catalogFlag(existing?.tool_call, tags.has("tool-use"))
      : tags.has("tool-use"),
    structured_output: existing?.structured_output,
    knowledge: existing?.knowledge,
    open_weights: existing?.open_weights ?? false,
    status: model.deprecated_at !== undefined ? "deprecated" : existing?.status,
    interleaved: existing?.interleaved,
    experimental: pruneExperimentalModes(existing?.experimental, serviceTierFactors(model.pricing, model.has_fast_variant)),
    provider: model.type === "evaluation" ? DECISION_V1_PROVIDER : existing?.provider,
    cost,
    limit: { context, input, output },
    modalities,
  };

  const baseModel = existing?.base_model ?? resolveVercelBaseModel(model.id);
  if (baseModel === undefined) return synced;

  // The description generated above is only for standalone files: a base_model file
  // inherits the lab's.
  return factorBaseModel(baseModel, {
    type: synced.type,
    name: synced.name,
    family: freeFamily(baseModel, existing?.family),
    // A file moving onto a lab file drops the description it carried standalone.
    description: existing?.base_model === undefined ? undefined : existing.description,
    attachment: synced.attachment,
    reasoning: synced.reasoning,
    reasoning_options: synced.reasoning_options,
    temperature: synced.temperature,
    tool_call: synced.tool_call,
    structured_output: synced.structured_output,
    status: synced.status,
    interleaved: synced.interleaved,
    experimental: synced.experimental,
    provider: synced.provider,
    cost: synced.cost,
    limit: synced.limit,
    modalities: synced.modalities,
  }, synced.limit, existing?.base_model_omit);
}

// The catalog fills `max_tokens` with the context window for many models (Gemini 4,
// Grok 4.x, Muse Spark: 1,000,000 or more), which isn't a real output cap. When the lab
// caps output lower, its cap is used instead, capped at the served context.
export function contextOutput(model: Pick<VercelModel, "max_tokens" | "context_window">, labOutput: number | undefined, context: number) {
  if (model.max_tokens <= 0 || model.max_tokens !== model.context_window) return undefined;
  if (labOutput === undefined || labOutput <= 0 || labOutput >= model.max_tokens) return undefined;
  return Math.min(labOutput, context);
}

function labOutputLimit(modelID: string | undefined) {
  const output = modelID === undefined ? undefined : labDoc(modelID)?.limit?.output;
  return typeof output === "number" ? output : undefined;
}

function vercelReasoningOptions(
  model: VercelModel,
  existing: ExistingModel | undefined,
  base: ExistingModel | undefined,
): SyncedFullModel["reasoning_options"] {
  const authored = existing?.reasoning_options?.length
    ? existing.reasoning_options
    : base?.reasoning_options ?? existing?.reasoning_options;
  if (model.reasoning_options === undefined) return authored;
  if (model.reasoning_options.length === 0) return [];

  const options = catalogReasoningOptions(model);
  if (options === undefined) return authored;
  // An effort of "none" already disables reasoning; don't duplicate the off
  // control with the catalog's separate toggle.
  const effortHasNone = options.some((option) => option.type === "effort" && option.values.includes("none"));
  return effortHasNone ? options.filter((option) => option.type !== "toggle") : options;
}

// The catalog's reasoning controls, when it lists some and every one fits the schema.
// Unrecognized effort tokens (e.g. Mercury 3's "instant") are filtered out so the
// remaining documented levels still sync; an effort menu with no recognized levels
// left fails so authored controls are kept.
function catalogReasoningOptions(model: VercelModel) {
  const raw = model.reasoning_options ?? [];
  if (raw.length === 0) return undefined;
  const parsed = raw.map((option) => {
    if (
      option !== null
      && typeof option === "object"
      && (option as Doc).type === "effort"
      && Array.isArray((option as Doc).values)
    ) {
      const values = ((option as Doc).values as unknown[]).filter(
        (value) => ReasoningOption.safeParse({ type: "effort", values: [value] }).success,
      );
      if (values.length === 0) return { success: false as const };
      return ReasoningOption.safeParse({ ...(option as Doc), values });
    }
    return ReasoningOption.safeParse(option);
  });
  if (parsed.some((result) => !result.success)) return undefined;
  return parsed.flatMap((result) => result.success ? [result.data] : []);
}

function resolveVercelBaseModel(modelID: string) {
  const routeBase = freeRouteBase(modelID);
  return resolveCanonicalBaseModel(modelID)
    ?? (routeBase === undefined ? undefined : resolveCanonicalBaseModel(routeBase));
}

function freeRouteBase(modelID: string) {
  return modelID.endsWith("-free") ? modelID.slice(0, -"-free".length) : undefined;
}

function dateFromTimestamp(timestamp: number) {
  return new Date(timestamp * 1000).toISOString().slice(0, 10);
}

function price(value: string | undefined) {
  if (value === undefined) return undefined;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0
    ? Math.round(number * 1_000_000_000_000) / 1_000_000
    : undefined;
}

function tieredPrice(value: string | undefined, tiers: z.infer<typeof PricingTier>[] | undefined) {
  const base = price(value);
  const normalized = (tiers ?? [])
    .map((tier, index, values) => ({
      start: tier.min ?? (index === 0 ? 0 : values[index - 1]?.max ?? 0),
      cost: price(tier.cost),
    }))
    .filter((tier): tier is { start: number; cost: number } => tier.cost !== undefined)
    .sort((a, b) => a.start - b.start);

  return {
    base: normalized.find((tier) => tier.start === 0)?.cost ?? base,
    thresholds: normalized.map((tier) => tier.start).filter((start) => start > 0),
    at(threshold: number) {
      return normalized.findLast((tier) => tier.start <= threshold)?.cost ?? base;
    },
  };
}

function buildCost(pricing: VercelModel["pricing"], existing?: ExistingModel["cost"]) {
  const inputPrice = tieredPrice(pricing?.input, pricing?.input_tiers);
  const outputPrice = tieredPrice(pricing?.output, pricing?.output_tiers);
  const cacheReadPrice = tieredPrice(pricing?.input_cache_read, pricing?.input_cache_read_tiers);
  const cacheWritePrice = tieredPrice(pricing?.input_cache_write, pricing?.input_cache_write_tiers);
  const input = inputPrice.base;
  const output = outputPrice.base;
  if (input === undefined || output === undefined) return undefined;

  const thresholds = new Set([
    ...inputPrice.thresholds,
    ...outputPrice.thresholds,
    ...cacheReadPrice.thresholds,
    ...cacheWritePrice.thresholds,
  ]);
  const tiers: NonNullable<NonNullable<ExistingModel["cost"]>["tiers"]> = [];
  let previous = {
    input,
    output,
    cache_read: cacheReadPrice.base,
    cache_write: cacheWritePrice.base,
  };
  for (const size of [...thresholds].sort((a, b) => a - b)) {
    const tierInput = inputPrice.at(size);
    const tierOutput = outputPrice.at(size);
    if (tierInput === undefined || tierOutput === undefined) continue;
    const current = {
      input: tierInput,
      output: tierOutput,
      cache_read: cacheReadPrice.at(size),
      cache_write: cacheWritePrice.at(size),
    };
    if (JSON.stringify(current) === JSON.stringify(previous)) continue;
    tiers.push({ tier: { type: "context", size }, ...current });
    previous = current;
  }

  return {
    input,
    output,
    reasoning: existing?.reasoning,
    cache_read: cacheReadPrice.base,
    cache_write: cacheWritePrice.base,
    input_audio: price(pricing?.audio_input_token_cost) ?? existing?.input_audio,
    tiers: tiers.length > 0 ? tiers : undefined,
  };
}

function inferFamily(modelID: string, name: string) {
  const kimiFamily = inferKimiFamily(modelID, name);
  if (kimiFamily !== undefined) return kimiFamily;

  // Word-boundary matching like the other gateway syncs. Deliberately no
  // fuzzy/subsequence fallback: matching a family by scattered letters
  // produces false positives (e.g. "typesafe-ai/jev" -> "yi"), and plain
  // substring matching lets single-letter families like "o" match anything
  // containing that letter (e.g. cohere rerank, fish-audio, alibaba wan).
  const target = `${modelID} ${name}`.toLowerCase();
  return [...ModelFamilyValues]
    .sort((a, b) => b.length - a.length)
    .find((family) => {
      const value = family.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      if (family === "o") {
        return new RegExp(`(^|[^a-z0-9])${value}(?=\\d|$|[^a-z0-9])`).test(target);
      }
      return new RegExp(`(^|[^a-z0-9])${value}(?=$|[^a-z0-9.]|\\.(?!\\d))`).test(target);
    });
}

// ---------------------------------------------------------------------------
// Image, video, embedding, rerank, speech, transcription and realtime models
// ---------------------------------------------------------------------------

type MediaType = "image" | "video" | "embedding" | "reranking" | "speech" | "transcription" | "realtime";

// Vercel's catalog `type` → ours. `language` and `evaluation` (decision) stay
// on the chat path above.
const MEDIA_TYPES: Record<string, MediaType> = {
  image: "image",
  video: "video",
  embedding: "embedding",
  reranking: "reranking",
  speech: "speech",
  transcription: "transcription",
  realtime: "realtime",
};

const MODELS_DIR = path.join(import.meta.dirname, "..", "..", "..", "..", "..", "models");

// The provider's npm, @ai-sdk/gateway, calls every model type under this base
// URL: POST /image-model, /video-model, /embedding-model, /reranking-model,
// /speech-model, /transcription-model, and the WebSocket /realtime-model.
// https://vercel.com/docs/ai-gateway/modalities/text-to-speech (REST: /v4/ai/speech-model)
// https://vercel.com/docs/ai-gateway/modalities/speech-to-text (REST: /v4/ai/transcription-model)
// https://vercel.com/docs/ai-gateway/modalities/realtime
const MEDIA_BASE_URL = "https://ai-gateway.vercel.sh/v4/ai";
const MEDIA_PROTOCOLS: Record<MediaType, string> = {
  image: "images",
  video: "videos",
  embedding: "embeddings",
  reranking: "rerank",
  speech: "speech",
  transcription: "transcriptions",
  realtime: "realtime",
};
// GPT-Live has its own Live endpoint (wss .../v4/ai/live-model), not the
// realtime one, and @ai-sdk/gateway has no Live model:
// https://vercel.com/docs/ai-gateway/modalities/realtime/gpt-live
// Every GPT-Live version (gpt-live-1, gpt-live-1.1, ...); not gpt-live-transcribe.
const LIVE_MODEL = /^openai\/gpt-live-\d+(?:\.\d+)?$/;
// The gateway's other endpoints have no standard equivalent:
// POST /v1/audio/speech, /v1/audio/transcriptions and /v1/videos return 404.
const MEDIA_SDK = { opencodeai: "none" };
// Image, embedding and rerank models are also served on the gateway's standard
// endpoints, under the same model IDs: OpenAI's /v1/images/generations (and
// /v1/images/edits), OpenAI's /v1/embeddings and Cohere's /v1/rerank.
// https://vercel.com/docs/ai-gateway/sdks-and-apis
const STANDARD_BASE_URL = "https://ai-gateway.vercel.sh/v1";
const STANDARD_MEDIA_APIS: Partial<Record<MediaType, Doc>> = {
  image: { base_url: STANDARD_BASE_URL, sdk: { aisdk: "@ai-sdk/openai", opencodeai: "@opencode/ai/providers/vercel-ai-gateway/images" } },
  embedding: { base_url: STANDARD_BASE_URL, sdk: { aisdk: "@ai-sdk/openai", opencodeai: "@opencode/ai/providers/vercel-ai-gateway/embeddings" } },
  reranking: { base_url: STANDARD_BASE_URL, sdk: { aisdk: "@ai-sdk/cohere", opencodeai: "none" } },
};
// Decision models: POST /v1/decisions, OpenAI's Decisions format, which
// @ai-sdk/openai's decisionModel and OpenCode's vercel-ai-gateway/decisions entry
// speak with this baseURL. @ai-sdk/gateway's decisionModel uses its own
// /v4/ai/decision-model endpoint instead.
// https://vercel.com/docs/ai-gateway/modalities/decision
const DECISION_APIS = {
  decisions: {
    base_url: STANDARD_BASE_URL,
    sdk: { aisdk: "@ai-sdk/openai", opencodeai: "@opencode/ai/providers/vercel-ai-gateway/decisions" },
  },
};
// v1 reads the first API as `provider`.
const DECISION_V1_PROVIDER = {
  npm: DECISION_APIS.decisions.sdk.aisdk,
  api: DECISION_APIS.decisions.base_url,
};
const LIVE_SDK = { aisdk: "none", opencodeai: "none" };
// Every language model is also served on the OpenAI Responses and Anthropic
// Messages endpoints, under the same model IDs:
// https://vercel.com/docs/ai-gateway/sdks-and-apis
// https://ai-sdk.dev/providers/ai-sdk-providers/open-responses
const CHAT_EXTRA_APIS = {
  responses: {
    base_url: STANDARD_BASE_URL,
    sdk: { aisdk: "@ai-sdk/open-responses", opencodeai: "@opencode/ai/providers/vercel-ai-gateway/responses" },
  },
  messages: {
    base_url: STANDARD_BASE_URL,
    sdk: { aisdk: "@ai-sdk/anthropic", opencodeai: "@opencode/ai/providers/vercel-ai-gateway/messages" },
  },
};

// A text model's APIs: its default one first (what v1 reads; an empty table
// takes the provider's), then the extra endpoints, keeping their hand-authored
// per-API `capabilities`.
export function chatApis(current: Doc | undefined): Doc {
  const { responses, messages, ...own } = current ?? {};
  const capabilities: Doc = { responses: responses?.capabilities, messages: messages?.capabilities };
  const extra = Object.fromEntries(
    Object.entries(structuredClone(CHAT_EXTRA_APIS)).map(([key, table]) => [
      key,
      capabilities[key] === undefined ? table : { ...table, capabilities: capabilities[key] },
    ]),
  );
  return {
    ...(Object.keys(own).length > 0 ? own : { "chat-completions": {} }),
    ...extra,
  };
}

const MEDIA_HEADERS: Record<MediaType, string> = {
  image: "# Synced from https://ai-gateway.vercel.sh/v1/models (type image)\n# https://vercel.com/docs/ai-gateway/modalities/image-generation\n",
  video: "# Synced from https://ai-gateway.vercel.sh/v1/models (type video)\n# https://vercel.com/docs/ai-gateway/modalities/video-generation\n",
  embedding: "# Synced from https://ai-gateway.vercel.sh/v1/models (type embedding)\n# https://vercel.com/docs/ai-gateway/modalities/embeddings\n",
  reranking: "# Synced from https://ai-gateway.vercel.sh/v1/models (type reranking)\n# https://vercel.com/docs/ai-gateway/modalities/reranking\n",
  speech: "# Synced from https://ai-gateway.vercel.sh/v1/models (type speech)\n# https://vercel.com/docs/ai-gateway/modalities/text-to-speech\n",
  transcription: "# Synced from https://ai-gateway.vercel.sh/v1/models (type transcription)\n# https://vercel.com/docs/ai-gateway/modalities/speech-to-text\n",
  realtime: "# Synced from https://ai-gateway.vercel.sh/v1/models (type realtime)\n# https://vercel.com/docs/ai-gateway/modalities/realtime\n",
};

const MEDIA_DESCRIPTIONS: Record<MediaType, string> = {
  image: "Image model for prompt-driven generation, editing, and visual design workflows",
  video: "Video model for prompt-guided generation, editing, and motion workflows",
  embedding: "Embedding model for semantic search, retrieval, clustering, and ranking pipelines",
  reranking: "Reranking model for improving retrieval quality in search and recommendation systems",
  speech: "Speech generation model for controllable voice, narration, and audio delivery",
  transcription: "Speech transcription model for accurate audio-to-text and captioning workflows",
  realtime: "Realtime voice model for low-latency spoken conversations",
};

// Format names in `video_capabilities.input_limits.*.supported_formats`.
const FORMAT_MIME: Record<string, string> = {
  jpeg: "image/jpeg",
  jpg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  gif: "image/gif",
  bmp: "image/bmp",
  tiff: "image/tiff",
  heic: "image/heic",
  heif: "image/heif",
  avif: "image/avif",
  mp4: "video/mp4",
  mov: "video/quicktime",
  wav: "audio/wav",
  mp3: "audio/mpeg",
};

// The realtime endpoint streams base64 PCM16 audio both ways:
// https://vercel.com/docs/ai-gateway/modalities/realtime
const REALTIME_AUDIO = ["audio/pcm"];

const INPUT_KINDS = ["image", "video", "audio", "application/pdf"] as const;

// Request fields each endpoint takes. Image, video, embedding, rerank, speech and
// transcription calls take no tools or sampling parameters; realtime sessions
// take tool definitions ("tools: realtime tool definitions the model can call").
const MEDIA_CAPABILITY_KEYS = ["tools", "reasoning", "temperature", "top_p", "top_k"];

type Doc = Record<string, any>;

export function buildVercelMediaModel(
  model: VercelModel,
  type: MediaType,
  current?: Doc,
  authored?: ExistingModel,
): Doc {
  const isNew = current === undefined && authored === undefined;
  const base = typeof current?.base_model === "string"
    ? current.base_model
    : authored?.base_model
      ?? resolveVercelBaseModel(model.id)
      ?? (isNew ? resolveMediaBaseModel(model.id) : undefined);
  const lab = base === undefined ? undefined : labDoc(base);
  const existing = current ?? (authored === undefined ? undefined : v1ToDoc(authored, lab));
  // New media files are v2-only; files already published in v1 stay there.
  const doc: Doc = existing === undefined || existing.v2_only === true
    ? { schema: 2, v2_only: true }
    : { schema: 2 };
  const route = routeCapabilities(model, type);

  if (base !== undefined && lab !== undefined) {
    doc.base_model = base;
    if (existing?.base_model_omit !== undefined) doc.base_model_omit = existing.base_model_omit;
    const sameType = (lab.type ?? "chat") === type;
    if (!sameType) doc.type = type;
    // Model facts, including the description, stay with the lab. A display name
    // that differs from the lab's is kept: the file's (so published names don't
    // change on resync), or Vercel's for a new file.
    const name = existing === undefined ? model.name : existing.name;
    if (name !== undefined && name !== lab.name) doc.name = name;
    const status = model.deprecated_at !== undefined ? "deprecated" : existing?.status;
    if (status !== undefined) doc.status = status;
    // A lab of this type keeps its inputs and outputs, so only a host override
    // (with generic kinds made exact from the lab) is kept. A lab of another type
    // takes on what this endpoint accepts and returns.
    const modalities = sameType
      ? existing?.modalities && fixedOutput(type, exactModalities(existing.modalities, lab.modalities))
      : mediaModalities(model, type, existing?.modalities, lab.modalities);
    if (modalities !== undefined && !sameValue(modalities, lab.modalities)) doc.modalities = modalities;
    const capabilities = Object.fromEntries(
      Object.entries(orderedCapabilities({ ...pickCapabilities(existing?.capabilities), ...route }))
        .filter(([key, value]) => !sameValue(value, lab.capabilities?.[key])),
    );
    // When the catalog lists no reasoning controls for a realtime model, a reasoning
    // lab model gets an explicit `supported = true` (no caller control) instead of
    // inheriting the lab's, which leaves v1 without reasoning_options.
    if (type === "realtime" && capabilities.reasoning === undefined && lab.capabilities?.reasoning?.supported === true) {
      capabilities.reasoning = { supported: true };
    }
    if (Object.keys(capabilities).length > 0) doc.capabilities = capabilities;
    const limit = Object.fromEntries(
      Object.entries(mediaLimit(model, type, lab.limit))
        .filter(([key, value]) => value !== lab.limit?.[key]),
    );
    if (Object.keys(limit).length > 0) doc.limit = limit;
  } else {
    doc.type = type;
    doc.name = existing?.name ?? model.name;
    doc.description = existing?.description ?? MEDIA_DESCRIPTIONS[type];
    const family = existing?.family ?? inferFamily(model.id, model.name);
    if (family !== undefined) doc.family = family;
    doc.open_weights = existing?.open_weights ?? model.tags.includes("open-weights");
    if (existing?.knowledge !== undefined) doc.knowledge = existing.knowledge;
    doc.release_date = existing?.release_date ?? (model.released
      ? dateFromTimestamp(model.released)
      : dateFromTimestamp(model.created));
    if (existing?.last_updated !== undefined) doc.last_updated = existing.last_updated;
    const status = model.deprecated_at !== undefined ? "deprecated" : existing?.status;
    if (status !== undefined) doc.status = status;
    doc.modalities = mediaModalities(model, type, existing?.modalities, undefined);
    doc.capabilities = orderedCapabilities({
      tools: { supported: false },
      reasoning: { supported: false },
      ...pickCapabilities(existing?.capabilities),
      ...route,
    });
    doc.limit = mediaLimit(model, type, undefined, existing?.limit?.context);
  }

  doc.api = LIVE_MODEL.test(model.id)
    ? { live: { base_url: MEDIA_BASE_URL, sdk: { ...LIVE_SDK } } }
    : { [MEDIA_PROTOCOLS[type]]: structuredClone(STANDARD_MEDIA_APIS[type] ?? { base_url: MEDIA_BASE_URL, sdk: MEDIA_SDK }) };
  const { cost, issue, conflict } = vercelMediaCost(model, type);
  if (issue !== undefined) console.warn(`Vercel ${model.id}: no cost written, ${issue}`);
  // With no catalog price, or prices that can't be told apart, the file's cost is kept.
  const kept = cost ?? (issue === undefined ? existing?.cost : undefined);
  if (kept !== undefined) doc.cost = kept;
  for (const key of ["experimental", "metadata"]) {
    if (existing?.[key] !== undefined) doc[key] = existing[key];
  }
  return doc;
}

// Limits come from Vercel's catalog for the model's type, else the lab's. Embedding
// and rerank calls produce no output tokens, and the catalog's `max_tokens` for
// them only repeats the input window, so their output is the lab's (0 without a
// lab). Chat-path output and input limits in the file are not kept; a standalone
// file keeps its context, an earlier catalog value, when the catalog gives none.
function mediaLimit(
  model: VercelModel,
  type: MediaType,
  lab: { context?: number; output?: number } | undefined,
  context?: number,
) {
  const tokenOutput = type !== "embedding" && type !== "reranking";
  return {
    context: model.context_window > 0 ? model.context_window : lab?.context ?? context ?? 0,
    output: tokenOutput && model.max_tokens > 0 ? model.max_tokens : lab?.output ?? 0,
  };
}

// The caveat for duration-priced realtime sessions, written to new files' leading
// comment (existing comments are kept on resync).
export function realtimePriceNote(model: VercelModel) {
  const pricing = (model.pricing ?? {}) as Record<string, unknown>;
  if (pricing.realtime_session_duration_cost_per_second === undefined) return "";
  const message = pricing.realtime_client_message_cost;
  return message === undefined
    ? "# Price: session duration billed as audio input per second\n"
    : `# Price: session duration billed as audio input per second; $${Number(message)} per client message not represented\n`;
}

// Realtime sessions use the WebSocket /v4/ai/realtime-model surface, which does not
// document a reasoning on/off wire field, so sync only effort and budget controls here.
function realtimeReasoning(model: VercelModel): Doc | undefined {
  const options = catalogReasoningOptions(model);
  if (options === undefined) return undefined;
  const support: Doc = { supported: true };
  for (const option of options) {
    if (option.type === "effort") support.effort = option.values;
    if (option.type === "budget_tokens") {
      support.budget = Object.fromEntries(
        Object.entries({ min: option.min, max: option.max }).filter(([, value]) => value !== undefined),
      );
    }
  }
  return Object.keys(support).length > 1 ? support : undefined;
}

function routeCapabilities(model: VercelModel, type: MediaType): Doc {
  if (type === "realtime") {
    const temperature = (model as { temperature?: unknown }).temperature;
    const reasoning = realtimeReasoning(model);
    return {
      tools: { supported: true },
      ...(reasoning === undefined ? {} : { reasoning }),
      ...(typeof temperature === "boolean" ? { temperature } : {}),
    };
  }
  return {
    tools: { supported: false },
    reasoning: { supported: false },
    temperature: false,
    top_p: false,
    top_k: false,
  };
}

function pickCapabilities(capabilities: Doc | undefined) {
  return Object.fromEntries(
    Object.entries(capabilities ?? {}).filter(([key]) => MEDIA_CAPABILITY_KEYS.includes(key)),
  );
}

function orderedCapabilities(capabilities: Doc) {
  return Object.fromEntries(
    MEDIA_CAPABILITY_KEYS.filter((key) => capabilities[key] !== undefined).map((key) => [key, capabilities[key]]),
  );
}

// Inputs: the catalog's kinds (`modalities.input`, `video_capabilities.input_limits`)
// plus any the file already lists. MIME types per kind come from the catalog's
// `supported_formats`, else the file's exact entries, else the lab's.
function mediaModalities(
  model: VercelModel,
  type: MediaType,
  current: { input?: string[]; output?: string[] } | undefined,
  lab: { input?: string[]; output?: string[] } | undefined,
) {
  const exact = (values: string[] | undefined, kind: string) =>
    (values ?? []).filter((value) => value.includes("/") && (value === kind || value.startsWith(`${kind}/`)));
  const pick = (kind: string, catalog: string[] = [], fallback: string[] = [kind]) => {
    for (const values of [catalog, exact(current?.input, kind), exact(lab?.input, kind)]) {
      if (values.length > 0) return values;
    }
    return fallback;
  };
  const pickOutput = (kind: string, fallback: string[] = [kind]) => {
    for (const values of [exact(current?.output, kind), exact(lab?.output, kind)]) {
      if (values.length > 0) return values;
    }
    return fallback;
  };

  switch (type) {
    case "embedding":
    case "reranking":
    case "image":
    case "video": {
      const limits = videoInputLimits(model);
      const kinds = new Set<string>();
      for (const value of [...((model as { modalities?: { input?: string[] } }).modalities?.input ?? []), ...Object.keys(limits)]) {
        kinds.add(value === "file" ? "application/pdf" : value);
      }
      for (const value of current?.input ?? []) {
        kinds.add(value === "pdf" || value === "application/pdf" ? "application/pdf" : value.split("/")[0]!);
      }
      const input = ["text"];
      for (const kind of INPUT_KINDS) {
        if (!kinds.has(kind)) continue;
        input.push(...(kind === "application/pdf" ? ["application/pdf"] : pick(kind, limits[kind])));
      }
      const output = type === "image"
        ? pickOutput("image")
        : type === "video"
          ? pickOutput("video")
          : [type];
      return { input: [...new Set(input)], output };
    }
    case "speech":
      return { input: ["text"], output: pickOutput("audio") };
    case "transcription":
      return { input: pick("audio"), output: ["text"] };
    case "realtime":
      return {
        input: ["text", ...pick("audio", [], REALTIME_AUDIO)],
        output: ["text", ...pickOutput("audio", REALTIME_AUDIO)],
      };
  }
}

function videoInputLimits(model: VercelModel) {
  const limits = (model as { video_capabilities?: { input_limits?: Record<string, unknown> } | null })
    .video_capabilities?.input_limits ?? {};
  const result: Record<string, string[]> = {};
  for (const [kind, value] of Object.entries(limits)) {
    if (!["image", "video", "audio"].includes(kind) || value === null || typeof value !== "object") continue;
    const formats = (value as { supported_formats?: unknown }).supported_formats;
    result[kind] = Array.isArray(formats)
      ? [...new Set(formats.flatMap((format) => FORMAT_MIME[String(format).toLowerCase()] ?? []))]
      : [];
  }
  return result;
}

// Generic kinds in a host override take the lab's exact types of that kind.
function exactModalities(
  current: { input?: string[]; output?: string[] },
  lab: { input?: string[]; output?: string[] } | undefined,
) {
  const fix = (values: string[] | undefined, labValues: string[] | undefined) => {
    if (values === undefined) return labValues;
    return [...new Set(values.flatMap((value) => {
      if (value.includes("/") || value === "text") return [value];
      const kind = value === "pdf" ? "application/pdf" : value;
      const exact = (labValues ?? []).filter((item) => item === kind || item.startsWith(`${kind}/`));
      return exact.length > 0 ? exact : [kind];
    }))];
  };
  return { input: fix(current.input, lab?.input) ?? [], output: fix(current.output, lab?.output) ?? [] };
}

function fixedOutput(type: MediaType, modalities: { input: string[]; output: string[] }) {
  return type === "embedding" || type === "reranking" ? { ...modalities, output: [type] } : modalities;
}

// A v1 file as the v2 file it stands for, with a base_model override's missing
// modality side taken from the lab.
function v1ToDoc(authored: ExistingModel, lab: Doc | undefined): Doc {
  const modalities = authored.modalities as { input?: string[]; output?: string[] } | undefined;
  const { cost: _cost, attachment: _attachment, ...rest } = authored as Record<string, unknown>;
  return providerModelToV2({
    ...rest,
    modalities: modalities === undefined
      ? undefined
      : { input: modalities.input ?? lab?.modalities?.input, output: modalities.output ?? lab?.modalities?.output },
  });
}

// The lab file as v2 fields (v1 labs are translated).
function labDoc(modelID: string): Doc | undefined {
  let raw: Doc;
  try {
    raw = Bun.TOML.parse(readFileSync(path.join(MODELS_DIR, `${modelID}.toml`), "utf8")) as Doc;
  } catch {
    return undefined;
  }
  if (raw.schema === 2) return raw;
  return {
    type: raw.type,
    name: raw.name,
    limit: raw.limit,
    modalities: raw.modalities && {
      input: raw.modalities.input?.map((value: string) => value === "pdf" ? "application/pdf" : value),
      output: raw.modalities.output?.map((value: string) => value === "pdf" ? "application/pdf" : value),
    },
    capabilities: {
      ...(raw.tool_call !== undefined ? { tools: { supported: raw.tool_call } } : {}),
      ...(raw.reasoning !== undefined ? { reasoning: { supported: raw.reasoning } } : {}),
      ...(raw.temperature !== undefined ? { temperature: raw.temperature } : {}),
    },
  };
}

function sameValue(a: unknown, b: unknown) {
  return stableValue(a) === stableValue(b);
}

// Lists of plain values compare as sets, like factored base_model overrides.
function stableValue(value: unknown): string {
  if (Array.isArray(value)) {
    const items = value.map(stableValue);
    return `[${(value.every((item) => item === null || typeof item !== "object") ? items.sort() : items).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    return `{${Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${stableValue(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

// ---------------------------------------------------------------------------
// Media prices → CostV2
// ---------------------------------------------------------------------------

// Per-call tool fees (USD per 1,000 calls). Chat routes list them too and no
// model price carries them; they aren't a price of the model's input or output.
const TOOL_FEES = new Set(["web_search", "maps_search"]);
// Fields CostV2 cannot represent (per-message realtime fees, per-option
// transcription add-on/variant rates), skipped so base prices (or hand-authored
// streaming prices) still sync cleanly.
const UNPRICED_FIELDS = new Set(["realtime_client_message_cost", "transcription_option_pricing"]);
// Not a price: peakPricing reads peak_pricing (and sourceNotices reports it on media models),
// and varies_by_provider only flags that upstream routes differ; base prices still sync.
const PRICE_METADATA = new Set(["peak_pricing", "varies_by_provider"]);
const PRICE_FIELDS = new Set([
  "input",
  "output",
  "input_cache_read",
  "input_cache_write",
  "audio_input_token_cost",
  "audio_output_token_cost",
  "speech_input_character_cost",
  "speech_output_cost_per_second",
  "transcription_duration_cost_per_second",
  "realtime_session_duration_cost_per_second",
  "image",
  "image_dimension_quality_pricing",
  "video_duration_pricing",
  "video_token_pricing",
  "regional",
]);
// Condition fields of the per-resolution, per-mode price lists, in the order they
// are written. `size` is the image size the request asks for.
const CONDITION_FIELDS: Record<string, string> = {
  resolution: "resolution",
  size: "resolution",
  quality: "quality",
  style: "style",
  mode: "mode",
  audio: "generate_audio",
  voice_control: "voice_control",
  input_video: "input_video",
  max_pixels: "megapixels",
  min_pixels: "megapixels",
  duration_over_seconds: "duration",
};
// Range fields: `max_pixels` is an upper bound (written in megapixels), `duration_over_seconds` a lower one.
const RANGE_FIELDS: Record<string, (value: number) => Range> = {
  max_pixels: (value) => ({ lte: value / 1_000_000 }),
  min_pixels: (value) => ({ gte: value / 1_000_000 }),
  duration_over_seconds: (value) => ({ gt: value }),
};

type Range = { lte: number } | { gte: number } | { gt: number };
type Conditions = Record<string, string | number | boolean | Range>;
const sameCondition = (a: Conditions[string] | undefined, b: Conditions[string]) => JSON.stringify(a) === JSON.stringify(b);
type Priced = { when: Conditions; price: number };

class Unrepresentable extends Error {}
// Two prices under the same conditions: writing both would let the later one silently win.
class ConflictingPrices extends Unrepresentable {}

/**
 * Vercel's price fields as CostV2. Token prices are per token (written per 1M),
 * `speech_input_character_cost` per character (per 1M), duration prices per
 * second and `image` per image. When a field has no CostV2 expression, the model
 * gets no cost and `issue` says why.
 */
export function vercelMediaCost(model: VercelModel, type: MediaType): { cost?: Doc; issue?: string; conflict?: string } {
  const pricing = (model.pricing ?? {}) as Record<string, unknown>;
  const fields = Object.keys(pricing).filter((key) => !TOOL_FEES.has(key) && !UNPRICED_FIELDS.has(key) && !PRICE_METADATA.has(key));
  if (fields.length === 0) return {};
  const unknown = fields.filter((key) => !PRICE_FIELDS.has(key));
  if (unknown.length > 0) return { issue: `no CostV2 field for ${unknown.join(", ")}` };
  try {
    const outputs = (model as { modalities?: { output?: string[] } }).modalities?.output;
    return { cost: mediaCost(pricing, type, outputs?.includes("text") ?? true) };
  } catch (error) {
    if (error instanceof ConflictingPrices) return { conflict: error.message };
    if (error instanceof Unrepresentable) return { issue: error.message };
    throw error;
  }
}

function mediaCost(pricing: Record<string, unknown>, type: MediaType, textOutput: boolean): Doc | undefined {
  const value = (key: string) => amount(pricing[key], key);
  const perMillion = (number: number) => Math.round(number * 1_000_000_000_000) / 1_000_000;
  const cost: Doc = {};
  const set = (modality: string, direction: string, entry: Doc) => {
    (cost[modality] ??= {})[direction] = entry;
  };

  let input = value("input");
  const output = value("output");
  const characters = value("speech_input_character_cost");
  const seconds = value("transcription_duration_cost_per_second");
  if (characters !== undefined) {
    // Character-priced speech repeats the same per-character price in `input`.
    if (input !== undefined && input !== characters) {
      throw new Unrepresentable("input differs from speech_input_character_cost");
    }
    set("text", "input", { unit: "character", price: perMillion(characters) });
    input = undefined;
  }
  if (seconds !== undefined) {
    // Next to a duration price, `input` is a nominal placeholder (0 to 0.0000000002
    // per token seen, under $0.001 per 1M); a real token price can't be combined.
    if (input !== undefined && input * 1_000_000 >= 0.001) {
      throw new Unrepresentable("input next to transcription_duration_cost_per_second");
    }
    set("audio", "input", { unit: "second", price: roundPrice(seconds) });
    input = undefined;
  }

  const cacheRead = value("input_cache_read");
  const cacheWrite = value("input_cache_write");
  if (input !== undefined) {
    const cache = {
      ...(cacheRead !== undefined ? { read: perMillion(cacheRead) } : {}),
      ...(cacheWrite !== undefined ? { write: perMillion(cacheWrite) } : {}),
    };
    set("text", "input", { price: perMillion(input), ...(Object.keys(cache).length > 0 ? { cache } : {}) });
  } else if (cacheRead !== undefined || cacheWrite !== undefined) {
    throw new Unrepresentable("cache prices without an input price");
  }
  const images = imagePrices(pricing);
  // With no separate per-image price, an image model's output tokens are image tokens,
  // not a second text price. Keep only genuine text prices for v1; image prices stay in v2.
  // Without text output, `output` repeats the audio output token price; it isn't a text price.
  const audioOnly = !textOutput && pricing.audio_output_token_cost !== undefined;
  if (output !== undefined && (type !== "image" || images !== undefined) && !audioOnly) {
    set("text", "output", { price: perMillion(output) });
  }
  if (images !== undefined) {
    set("image", "output", { unit: "image", ...conditionalPrice(images.entries, images.base) });
  } else if (type === "image" && output !== undefined) {
    set("image", "output", { price: perMillion(output) });
  }

  const speechSeconds = value("speech_output_cost_per_second");
  if (speechSeconds !== undefined) {
    if (type === "speech" && (cost.text?.output !== undefined || cost.audio?.output !== undefined)) {
      throw new Unrepresentable("speech_output_cost_per_second next to an output token price");
    }
    set("audio", "output", { unit: "second", price: roundPrice(speechSeconds) });
  }

  const audioInput = value("audio_input_token_cost");
  if (audioInput !== undefined) set("audio", "input", { price: perMillion(audioInput) });
  // Realtime sessions billed by duration: the session second is priced as a
  // second of audio input.
  const session = value("realtime_session_duration_cost_per_second");
  if (session !== undefined) {
    if (audioInput !== undefined) {
      throw new Unrepresentable("both audio_input_token_cost and realtime_session_duration_cost_per_second");
    }
    set("audio", "input", { unit: "second", price: roundPrice(session) });
  }
  const audioOutput = value("audio_output_token_cost");
  if (audioOutput !== undefined) set("audio", "output", { price: perMillion(audioOutput) });

  const videoSeconds = videoDurationPrices(pricing.video_duration_pricing);
  const videoTokens = videoTokenPrices(pricing.video_token_pricing);
  if (videoSeconds !== undefined && videoTokens !== undefined) {
    throw new Unrepresentable("both video_duration_pricing and video_token_pricing");
  }
  if (videoSeconds !== undefined) set("video", "output", { unit: "second", ...conditionalPrice(videoSeconds) });
  // "Token count includes both input and output video"; written as output.
  if (videoTokens !== undefined) set("video", "output", conditionalPrice(videoTokens));

  regionalPrices(pricing.regional, cost, perMillion);

  const ordered = Object.fromEntries(
    ["text", "image", "audio", "video"].filter((modality) => cost[modality] !== undefined)
      .map((modality) => [modality, cost[modality]]),
  );
  return Object.keys(ordered).length > 0 ? ordered : undefined;
}

function amount(value: unknown, field: string) {
  if (value === undefined) return undefined;
  const number = typeof value === "string" || typeof value === "number" ? Number(value) : Number.NaN;
  if (!Number.isFinite(number) || number < 0) throw new Unrepresentable(`${field} is not a price`);
  return number;
}

function conditions(entry: Record<string, unknown>, priceKeys: string[], skip: string[] = []) {
  const when: Conditions = {};
  for (const [key, value] of Object.entries(entry)) {
    if (priceKeys.includes(key) || skip.includes(key)) continue;
    const field = CONDITION_FIELDS[key];
    if (field === undefined || !["string", "number", "boolean"].includes(typeof value)) {
      throw new Unrepresentable(`no CostV2 condition for ${key}`);
    }
    // An image size of "default" is the price when no size is requested.
    if (key === "size" && value === "default") continue;
    // A band with both bounds is written by its upper bound; overrides are ordered so a narrower band applies last.
    if (key === "min_pixels" && entry.max_pixels !== undefined) continue;
    const range = RANGE_FIELDS[key];
    if (range !== undefined) {
      if (typeof value !== "number") throw new Unrepresentable(`${key} is not a number`);
      when[field] = range(value);
      continue;
    }
    when[field] = value as string | number | boolean;
  }
  return Object.fromEntries(
    Object.values(CONDITION_FIELDS)
      .filter((field, index, all) => all.indexOf(field) === index && when[field] !== undefined)
      .map((field) => [field, when[field]!]),
  );
}

// `image` is the per-image price; `image_dimension_quality_pricing` lists prices
// per size, quality or style. `operation: "web-grounding"` entries are a per-call
// grounding fee, like the tool fees above.
function imagePrices(pricing: Record<string, unknown>) {
  const base = amount(pricing.image, "image");
  const list = pricing.image_dimension_quality_pricing;
  if (list !== undefined && !Array.isArray(list)) throw new Unrepresentable("image_dimension_quality_pricing is not a list");
  const entries: Priced[] = [];
  for (const entry of (list ?? []) as Record<string, unknown>[]) {
    if (entry.operation !== undefined) {
      if (entry.operation === "web-grounding") continue;
      throw new Unrepresentable(`no CostV2 field for image operation ${String(entry.operation)}`);
    }
    entries.push({ when: conditions(entry, ["cost"]), price: roundPrice(amount(entry.cost, "image cost")!) });
  }
  if (base === undefined && entries.length === 0) return undefined;
  return { base, entries: distinct(entries, "image_dimension_quality_pricing") };
}

function videoDurationPrices(list: unknown) {
  if (list === undefined) return undefined;
  if (!Array.isArray(list) || list.length === 0) throw new Unrepresentable("video_duration_pricing is not a list");
  return distinct((list as Record<string, unknown>[]).map((entry) => ({
    when: conditions(entry, ["cost_per_second"]),
    price: roundPrice(amount(entry.cost_per_second, "cost_per_second")!),
  })), "video_duration_pricing");
}

function distinct(entries: Priced[], field: string) {
  const seen = new Map<string, number>();
  for (const entry of entries) {
    const key = JSON.stringify(entry.when);
    const price = seen.get(key);
    if (price !== undefined && price !== entry.price) {
      throw new ConflictingPrices(`${field} has ${price} and ${entry.price} under the same conditions ${key}`);
    }
    seen.set(key, entry.price);
  }
  return entries;
}

// /v1/models drops `has_video_input` from video_duration_pricing, so prices for requests with and without an input
// video can share the same conditions (bfl/flux-3.1-video, klingai/kling-4.0). The model's endpoints page lists them
// with it, so only those models are looked up there. When the lookup fails or still can't tell the prices apart,
// the listing is left as it is and the model records why; its file then keeps its cost.
export async function withVideoInputVariants(raw: unknown, fetchJson = fetchJsonWithRetry) {
  const data = (raw as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) return raw;
  for (const model of data as Record<string, any>[]) {
    const list = model?.pricing?.video_duration_pricing;
    if (model?.type !== "video" || !Array.isArray(list) || !sharesConditions(list)) continue;
    try {
      model.pricing.video_duration_pricing = videoInputVariants(await fetchEndpoints(model.id, fetchJson), list);
    } catch (error) {
      if (!(error instanceof VariantsUnavailable)) throw error;
      model.video_pricing_issue = `video_duration_pricing has prices under the same conditions and ${error.message}`;
    }
  }
  return raw;
}

class VariantsUnavailable extends Error {}

const durationKey = (entry: Record<string, unknown>) =>
  JSON.stringify(Object.entries(entry).filter(([key]) => key !== "cost_per_second").sort(([a], [b]) => a.localeCompare(b)));

function sharesConditions(list: Record<string, unknown>[]) {
  const seen = new Map<string, unknown>();
  return list.some((entry) => {
    const key = durationKey(entry);
    const clash = seen.has(key) && Number(seen.get(key)) !== Number(entry.cost_per_second);
    seen.set(key, entry.cost_per_second);
    return clash;
  });
}

// The endpoints page's `capabilities.pricing.variants` as video_duration_pricing entries, with
// `has_video_input` as `input_video`. They must price the same entries as the listing.
function videoInputVariants(page: unknown, listing: Record<string, unknown>[]) {
  const variants = (page as { data?: { capabilities?: { pricing?: { variants?: unknown } } } } | null)?.data?.capabilities?.pricing?.variants;
  if (!Array.isArray(variants) || variants.length === 0) throw new VariantsUnavailable("the endpoints page lists no price variants");
  const entries = (variants as Record<string, unknown>[]).map(({ cost_per_second_usd, has_video_input, ...rest }) => ({
    ...rest,
    ...(has_video_input === true ? { input_video: true } : {}),
    cost_per_second: cost_per_second_usd,
  }));
  const prices = (list: Record<string, unknown>[]) => list.map((entry) => Number(entry.cost_per_second)).sort((a, b) => a - b).join();
  if (prices(entries) !== prices(listing)) throw new VariantsUnavailable("the endpoints page's prices differ from the listing's");
  if (sharesConditions(entries)) throw new VariantsUnavailable("the endpoints page doesn't tell them apart either");
  return entries;
}

async function fetchEndpoints(id: string, fetchJson: typeof fetchJsonWithRetry) {
  const url = `${API_ENDPOINT}/${id}/endpoints`;
  try {
    const { response, json } = await fetchJson(url, {});
    if (!response.ok || json === undefined) throw new VariantsUnavailable(`${url} returned ${response.status}`);
    return json;
  } catch (error) {
    if (error instanceof VariantsUnavailable) throw error;
    throw new VariantsUnavailable(`${url} failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

// Token prices per resolution, reduced when the input contains video.
function videoTokenPrices(value: unknown) {
  if (value === undefined) return undefined;
  const tiers = (value as { tiers?: unknown } | null)?.tiers;
  if (!Array.isArray(tiers) || tiers.length === 0) throw new Unrepresentable("video_token_pricing has no tiers");
  const entries: Priced[] = [];
  for (const tier of tiers as Record<string, unknown>[]) {
    const when = conditions(tier, ["no_video_input", "with_video_input"]);
    for (const [key, withVideo] of [["no_video_input", false], ["with_video_input", true]] as const) {
      const price = (tier[key] as { cost_per_million_tokens?: unknown } | undefined)?.cost_per_million_tokens;
      if (price === undefined) continue;
      entries.push({
        when: withVideo ? { ...when, input_video: true } : when,
        price: roundPrice(amount(price, "cost_per_million_tokens")!),
      });
    }
  }
  return distinct(entries, "video_token_pricing");
}

// The tightest upper bound in an entry's conditions, so wider bands sort before narrower ones.
const upperBound = (when: Conditions) =>
  Math.min(...Object.values(when).map((item) => (typeof item === "object" && "lte" in item ? item.lte : Number.POSITIVE_INFINITY)));

// One base price plus overrides. The base is the explicit price, else the entry
// without conditions, else the first entry. Overrides are ordered by how many
// conditions they have, so the most specific match is applied last, and entries
// the earlier rules already price are left out.
function conditionalPrice(entries: Priced[], base?: number) {
  const fallback = base === undefined
    ? entries.find((entry) => Object.keys(entry.when).length === 0) ?? entries[0]
    : undefined;
  const price = base ?? fallback!.price;
  const overrides: Priced[] = [];
  const rest = entries
    .filter((entry) => entry !== fallback)
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => Object.keys(a.entry.when).length - Object.keys(b.entry.when).length
      || upperBound(b.entry.when) - upperBound(a.entry.when)
      || a.index - b.index)
    .map(({ entry }) => entry);
  for (const entry of rest) {
    const current = overrides.reduce(
      (value, override) =>
        Object.entries(override.when).every(([key, item]) => sameCondition(entry.when[key], item)) ? override.price : value,
      price,
    );
    if (current === entry.price) continue;
    overrides.push(entry);
  }
  return {
    price,
    ...(overrides.length > 0
      ? {
          overrides: overrides.map((override) => ({
            when: Object.fromEntries(Object.entries(override.when).map(([key, item]) => [key, typeof item === "object" ? item : { equals: item }])),
            price: override.price,
          })),
        }
      : {}),
  };
}

// Regional token prices that differ from the global ones become region overrides.
function regionalPrices(regional: unknown, cost: Doc, perMillion: (value: number) => number) {
  if (regional === undefined) return;
  if (regional === null || typeof regional !== "object") throw new Unrepresentable("regional is not an object");
  for (const [region, prices] of Object.entries(regional as Record<string, Record<string, unknown>>)) {
    for (const [key, raw] of Object.entries(prices ?? {})) {
      const direction = key === "input" ? "input" : key === "output" ? "output" : undefined;
      const entry = cost.text?.[direction ?? ""];
      if (direction === undefined || entry === undefined || entry.unit !== undefined) {
        throw new Unrepresentable(`no CostV2 field for regional ${key}`);
      }
      const price = perMillion(amount(raw, `regional ${key}`)!);
      if (price === entry.price) continue;
      (entry.overrides ??= []).push({ when: { region: { equals: region } }, price });
    }
  }
}
