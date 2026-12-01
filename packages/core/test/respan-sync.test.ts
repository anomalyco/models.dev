import { expect, test } from "bun:test";

import { buildRespanModel, RespanModel, tokenPrices } from "../src/sync/providers/respan.js";

const model = (pricing: Record<string, unknown>) =>
  RespanModel.parse({ id: "claude-sonnet-5.5", owned_by: "anthropic", context_length: 1_000_000, pricing });

test("reads per-million token prices", () => {
  expect(tokenPrices(model({ input_cost: 1.7, output_cost: 8.5, input_price_unit: "token", output_price_unit: "token" })))
    .toEqual({ input: 1.7, output: 8.5 });
});

test.each([
  { input_cost: 0.006, output_cost: 0, input_price_unit: "minute", output_price_unit: "minute" },
  { input_cost: 0, output_cost: 0, input_price_unit: "token", output_price_unit: "token" },
  { input_cost: 1, output_cost: 2, input_price_unit: null, output_price_unit: null },
])("skips models without token prices: %o", (pricing) => {
  expect(tokenPrices(model(pricing))).toBeUndefined();
});

test("updates input and output, keeps cache and drops a stale reasoning price", () => {
  const synced = buildRespanModel({ input: 0.06, output: 0.24 }, {
    base_model: "deepseek/deepseek-v4.1-flash",
    cost: { input: 0.15, output: 0.6, reasoning: 0.6, cache_read: 0.003 },
  });
  expect(synced).toMatchObject({
    base_model: "deepseek/deepseek-v4.1-flash",
    cost: { input: 0.06, output: 0.24, cache_read: 0.003 },
  });
  expect((synced.cost as { reasoning?: number }).reasoning).toBeUndefined();
});
