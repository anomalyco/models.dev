import { expect, test } from "bun:test";

import { buildMartllmModel, MartllmModel, martllm, tokenPrices } from "../src/sync/providers/martllm.js";

const model = (pricing: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  MartllmModel.parse({ id: "deepseek/deepseek-v4.1-flash", available: true, pricing, ...extra });

test("reads per-million token prices including cache read", () => {
  expect(tokenPrices(model({ input_usd: 1.7, output_usd: 8.5, cache_read_usd: 0.17 })))
    .toEqual({ input: 1.7, output: 8.5, cacheRead: 0.17 });
});

test.each([
  { input_usd: 0, output_usd: 4 },
  { input_usd: 1, output_usd: 0 },
  { input_usd: null, output_usd: 4 },
])("skips models without positive token prices: %o", (pricing) => {
  expect(tokenPrices(model(pricing))).toBeUndefined();
});

test("skips models the market marks unavailable", () => {
  expect(tokenPrices(model({ input_usd: 1, output_usd: 2 }, { available: false }))).toBeUndefined();
});

test("a changed price updates input, output and cache read and keeps the rest", () => {
  const synced = buildMartllmModel(
    { input: 0.003706, output: 0.013769, cacheRead: 0.000074 },
    {
      base_model: "deepseek/deepseek-v4.1-flash",
      cost: { input: 0.005, output: 0.02, cache_read: 0.0001 },
      capabilities: { structured_output: true },
    },
  );
  expect(synced).toMatchObject({ base_model: "deepseek/deepseek-v4.1-flash" });
  expect(synced.cost).toEqual({ input: 0.003706, output: 0.013769, cache_read: 0.000074 });
});

test("an unchanged price keeps the authored cost object", () => {
  const cost = { input: 2, output: 10, cache_read: 0.2 };
  expect(buildMartllmModel({ input: 2, output: 10, cacheRead: 0.2 }, { base_model: "x/y", cost }).cost).toBe(cost);
});

test("translateModel skips ids that are not in the catalog", () => {
  const result = martllm.translateModel(model({ input_usd: 1, output_usd: 2 }), {
    existing: () => undefined,
    authored: () => undefined,
  });
  expect(result).toBeUndefined();
});
