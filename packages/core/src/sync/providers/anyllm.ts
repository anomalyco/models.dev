import { z } from "zod";
import { isDeepStrictEqual } from "node:util";

import { CostV2, type CacheCostV2, type CostWhenV2, type InputCostV2, type OutputCostV2 } from "../../schema-v2.js";
import type { SyncProvider } from "../index.js";

const host = "https://any-llm.online/api/v1";
// Published wallet tariff, verified 2026-12-10.
const rubPerUsd = 85;
const walletFactor = 1.055 * 1.55;
const amount = z.string().regex(/^\d+(\.\d+)?$/).transform(Number).pipe(z.number().finite());
const extraRates = z.object({
  input_cache_read: amount.optional(),
  input_cache_write: amount.optional(),
  input_cache_write_1h: amount.optional(),
  input_cache_write_12h: amount.optional(),
  internal_reasoning: amount.optional(),
}).strict();
const rates = z.object({ prompt: amount.optional(), completion: amount.optional(), ...extraRates.shape });
const band = rates.extend({
  min_prompt_tokens: z.number().int().nonnegative().optional(),
  utc_start: z.number().int().optional(),
  utc_end: z.number().int().optional(),
}).passthrough();
const upstreamRates = rates.extend({ overrides: z.array(band).optional() });
const hostRow = z.object({ id: z.string().min(1), anyllm: z.unknown() });
const hostRates = z.object({
  context_window: z.number().int().positive(),
  free: z.boolean(),
  input_rub_per_million: amount,
  output_rub_per_million: amount,
  input_usd_per_million: amount,
  output_usd_per_million: amount,
  extra_token_rates_rub_per_million: extraRates,
  pricing_is_ceiling: z.literal(false),
});
const sources = z.object({
  catalog: z.object({ enabled: z.literal(true), models: z.array(hostRow).nonempty() }),
  limits: z.object({ max_context_limit: z.number().int().positive(), pro_context_limit: z.number().int().positive() }),
  upstream: z.object({ data: z.array(z.object({ id: z.string(), pricing: z.unknown() })).nonempty() }),
});

type Row = z.infer<typeof hostRow> & { paidLimit: number; upstream: unknown };

function rounded(value: number) {
  return Number(value.toPrecision(12));
}

function walletPrice(rub: number, usd: number) {
  const price = rounded(rub / rubPerUsd);
  if (Math.abs(price - usd * walletFactor) > Math.max(1, price) * 1e-10) {
    throw new Error("Any LLM wallet conversion or markup changed");
  }
  return price;
}

function tokenCosts(id: string, rate: z.infer<typeof rates>, factor: number) {
  const convert = (n: number) => rounded(n * factor);
  const input: Partial<InputCostV2> = {};
  const output: Partial<OutputCostV2> = {};
  const cache: CacheCostV2 = {};
  if (rate.prompt !== undefined) input.price = convert(rate.prompt);
  if (rate.completion !== undefined) output.price = convert(rate.completion);
  if (rate.internal_reasoning !== undefined) output.reasoning = convert(rate.internal_reasoning);
  if (rate.input_cache_read !== undefined) cache.read = convert(rate.input_cache_read);
  const gpt = /^~?openai\/gpt-(\d+)(?:\.(\d+))?(?=[-:]|$)/.exec(id);
  const major = Number(gpt?.[1]);
  const extended = major > 5 || (major === 5 && Number(gpt?.[2] ?? 0) >= 6);
  if (extended && rate.prompt !== undefined) {
    cache.write = {
      "30m": convert(rate.input_cache_write ?? rate.prompt * 1.25),
      "12h": convert(rate.input_cache_write_12h ?? rate.prompt * 2.5),
    };
  } else if (id.replace(/^~/, "").startsWith("anthropic/") || rate.input_cache_write_1h !== undefined) {
    const write: Record<string, number> = {};
    if (rate.input_cache_write !== undefined) write["5m"] = convert(rate.input_cache_write);
    if (rate.input_cache_write_1h !== undefined) write["1h"] = convert(rate.input_cache_write_1h);
    if (Object.keys(write).length) cache.write = write;
  } else if (rate.input_cache_write !== undefined && (rate.input_cache_write !== 0 || !/^~?x-ai\//.test(id))) {
    cache.write = convert(rate.input_cache_write);
  }
  if (Object.keys(cache).length) input.cache = cache;
  return { input, output };
}

function condition(id: string, rate: z.infer<typeof band>): CostWhenV2 {
  if (rate.min_prompt_tokens !== undefined && rate.utc_start === undefined && rate.utc_end === undefined) {
    // xAI's Grok long-context tier starts at 200K. Other OpenRouter bands start above the threshold.
    const threshold = rate.min_prompt_tokens;
    const inclusive = /^~?x-ai\//.test(id) && threshold === 200_000;
    return { context: inclusive ? { gte: threshold } : { gt: threshold } };
  }
  if (rate.utc_start === undefined || rate.utc_end === undefined || rate.min_prompt_tokens !== undefined) {
    throw new Error("Unrecognized Any LLM tariff condition");
  }
  const clock = (n: number) => `${String(Math.floor(n / 100)).padStart(2, "0")}:${String(n % 100).padStart(2, "0")}`;
  const start = { utc_hours: { gte: clock(rate.utc_start) } };
  const end = { utc_hours: { lt: clock(rate.utc_end) } };
  if (rate.utc_start === 0) return end;
  if (rate.utc_end === 0) return start;
  return rate.utc_start < rate.utc_end ? { all: [start, end] } : { any: [start, end] };
}

async function fetchJSON(url: string) {
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`${url} returned HTTP ${response.status}`);
  return response.json();
}

export const anyllm = {
  id: "anyllm",
  name: "Any LLM",
  modelsDir: "providers/anyllm/models",
  skipCreates: true,
  trackMissingModels: false,
  skippedNotice(ids) {
    return ids.length ? [`Any LLM IDs outside the curated catalog: ${ids.length}`] : [];
  },
  deleteMissing: false,
  sourceID: (model) => model.id,
  async fetchModels() {
    const [catalog, limits, upstream] = await Promise.all([
      fetchJSON(`${host}/api/config`), fetchJSON(`${host}/config`), fetchJSON("https://openrouter.ai/api/v1/models"),
    ]);
    return { catalog, limits, upstream };
  },
  parseModels(raw) {
    const { catalog, limits, upstream } = sources.parse(raw);
    if (new Set(catalog.models.map(({ id }) => id)).size !== catalog.models.length) throw new Error("Duplicate Any LLM IDs");
    const prices = new Map(upstream.data.map((model) => [model.id, model.pricing]));
    return catalog.models.map((model) => ({
      ...model,
      paidLimit: Math.max(limits.max_context_limit, limits.pro_context_limit),
      upstream: prices.get(model.id.replace(/^any-llm\.online:/, "")),
    }));
  },
  translateModel(model, context) {
    const entry = context.v2?.(model.id);
    if (!entry) return;
    const id = model.id.replace(/^any-llm\.online:/, "");
    const h = hostRates.parse(model.anyllm);
    const { input, output } = tokenCosts(id, {
      prompt: h.input_rub_per_million, completion: h.output_rub_per_million, ...h.extra_token_rates_rub_per_million,
    }, 1 / rubPerUsd);
    input.price = walletPrice(h.input_rub_per_million, h.input_usd_per_million);
    output.price = walletPrice(h.output_rub_per_million, h.output_usd_per_million);
    const remote = upstreamRates.parse(model.upstream);
    const limit = h.free ? h.context_window : Math.min(model.paidLimit, h.context_window);
    for (const tier of remote.overrides ?? []) {
      if (tier.min_prompt_tokens !== undefined && tier.min_prompt_tokens >= limit) continue;
      if (rounded((remote.prompt ?? -1) * 1e6) !== rounded(h.input_usd_per_million) ||
          rounded((remote.completion ?? -1) * 1e6) !== rounded(h.output_usd_per_million)) {
        throw new Error("Upstream and host prices differ on a tiered model; review its tariff");
      }
      if (Object.keys(tier).some((k) => k.startsWith("utc_") && k !== "utc_start" && k !== "utc_end")) {
        throw new Error("Unknown time condition in upstream tariff");
      }
      const when = condition(id, tier);
      const next = tokenCosts(id, tier, 1e6 * walletFactor);
      if (Object.entries(next.input).some(([k, v]) => !isDeepStrictEqual(input[k as keyof InputCostV2], v))) {
        (input.overrides ??= []).push({ when, ...next.input });
      }
      if (Object.entries(next.output).some(([k, v]) => !isDeepStrictEqual(output[k as keyof OutputCostV2], v))) {
        (output.overrides ??= []).push({ when, ...next.output });
      }
    }
    const previous = CostV2.parse(entry.cost);
    return { id: model.id, v2: { ...entry, cost: { ...previous, text: { ...previous.text, input, output } } } };
  },
} satisfies SyncProvider<Row>;
