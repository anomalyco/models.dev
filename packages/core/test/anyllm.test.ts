import { expect, test } from "bun:test";
import { anyllm } from "../src/sync/providers/anyllm.js";

const id = "any-llm.online:openai/gpt-6.2-sol";
const host = {
  input_rub_per_million: "277.9925", output_rub_per_million: "1389.9625",
  input_usd_per_million: "2", output_usd_per_million: "10",
  extra_token_rates_rub_per_million: { input_cache_read: "13.899625", input_cache_write: "347.490625" },
  pricing_is_ceiling: false, free: false, context_window: 1_050_000,
};
const tier = { min_prompt_tokens: 272_000, prompt: "0.000004", completion: "0.000015" };
const upstream = { prompt: "0.000002", completion: "0.00001", overrides: [tier] };
const model = { id, anyllm: host, paidLimit: 262_144, upstream };
const entry = { schema: 2, base_model: "openai/gpt-6.2-sol", api: { responses: {} }, cost: { web_search: { price: 1 } } };
const context = { existing: () => undefined, authored: () => undefined, v2: () => entry };

test("uses retail USD, includes both cache-write lifetimes and skips unreachable bands", () => {
  expect(anyllm.translateModel(model, context)?.v2).toEqual({
    ...entry, cost: { ...entry.cost, text: {
      input: { price: 3.2705, cache: { read: 0.163525, write: { "30m": 4.088125, "12h": 8.17625 } } },
      output: { price: 16.3525 },
    } },
  });
});

test("applies OpenRouter long-context rates above the threshold and preserves overnight UTC discounts", () => {
  const text = anyllm.translateModel({ ...model, paidLimit: 300_000, upstream: {
    ...upstream, overrides: [tier, { utc_start: 1500, utc_end: 100, completion: "0.000005" }],
  } }, context)?.v2.cost.text;
  expect(text?.output.overrides).toEqual([
    { when: { context: { gt: 272_000 } }, price: 24.52875 },
    { when: { any: [{ utc_hours: { gte: "15:00" } }, { utc_hours: { lt: "01:00" } }] }, price: 8.17625 },
  ]);
});

test("uses the OpenRouter 200K boundary for Grok and omits unavailable cache writes", () => {
  const grok = anyllm.translateModel({ ...model, id: "any-llm.online:~x-ai/grok-latest", anyllm: {
    ...host, extra_token_rates_rub_per_million: { input_cache_read: "13.899625", input_cache_write: "0" },
  }, upstream: { ...upstream, overrides: [{ ...tier, min_prompt_tokens: 200_000 }] } }, context)?.v2.cost.text;
  expect(grok?.input.cache).toEqual({ read: 0.163525 });
  expect(grok?.output.overrides?.[0]?.when).toEqual({ context: { gt: 200_000 } });

  const claude = anyllm.translateModel({ ...model, id: "any-llm.online:anthropic/claude-opus-5.5", anyllm: {
    ...host, extra_token_rates_rub_per_million: { input_cache_write_1h: "555.985" },
  } }, context)?.v2.cost.text;
  expect(claude?.input.cache?.write).toEqual({ "1h": 6.541 });
});

test("checks the billing basis and only uses upstream bands when host prices agree", () => {
  expect(() => anyllm.translateModel({ ...model, anyllm: { ...host, input_rub_per_million: "250" } }, context)).toThrow();
  expect(() => anyllm.translateModel({ ...model, paidLimit: 300_000, upstream: { ...upstream, prompt: "0.000009" } }, context)).toThrow();
});

test("rejects incomplete catalogs, reports new IDs and keeps missing files", () => {
  const response = {
    catalog: { enabled: true, models: [model] }, limits: { pro_context_limit: 262_144, max_context_limit: 262_144 },
    upstream: { data: [{ id: "openai/gpt-6.2-sol", pricing: upstream }] },
  };
  expect(anyllm.parseModels(response)).toEqual([model]);
  for (const catalog of [{ enabled: false, models: [model] }, { enabled: true, models: [] }, { enabled: true, models: [model, model] }]) {
    expect(() => anyllm.parseModels({ ...response, catalog })).toThrow();
  }
  expect(anyllm.trackMissingModels).toBe(false);
  expect(anyllm.skippedNotice(["new-id"])).toEqual(["Any LLM IDs outside the curated catalog: 1"]);
  expect(anyllm.deleteMissing).toBe(false);
});

test("a missing upstream row keeps known bands while retail base rates refresh", () => {
  const when = { context: { gt: 100_000 } };
  const inputBand = { when, price: 6 };
  const outputBand = { when, price: 25 };
  const saved = { ...entry, cost: { text: {
    input: { price: 1, overrides: [inputBand] }, output: { price: 2, overrides: [outputBand] },
  } } };
  const ctx = { ...context, v2: () => saved };
  const result = anyllm.translateModel({ ...model, upstream: undefined }, ctx)?.v2.cost.text;
  expect(result?.input.price).toBe(3.2705);
  expect(result?.output.price).toBe(16.3525);
  expect(result?.input.overrides).toEqual([inputBand]);
  expect(result?.output.overrides).toEqual([outputBand]);
  const published = anyllm.translateModel({ ...model, upstream: { ...upstream, overrides: [] } }, ctx)?.v2.cost.text;
  expect(published?.input.overrides).toBeUndefined();
  expect(published?.output.overrides).toBeUndefined();
});

test("combines a token threshold and UTC schedule using the OpenRouter rules", () => {
  const rate = { ...tier, utc_days: ["monday"], utc_start: 0, utc_end: 0 };
  const text = anyllm.translateModel({ ...model, paidLimit: 300_000, upstream: {
    ...upstream, overrides: [rate],
  } }, context)?.v2.cost.text;
  expect(text?.output.overrides?.[0]?.when).toEqual({ context: { gt: 272_000 }, utc_days: { in: ["mon"] } });
  expect(() => anyllm.translateModel({ ...model, paidLimit: 300_000, upstream: {
    ...upstream, overrides: [{ ...rate, utc_start: 2575 }],
  } }, context)).toThrow();
});
