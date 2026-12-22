import { expect, test } from "bun:test";

import { AzetResponse, buildAzetModel, tokenPrices } from "../src/sync/providers/azet.js";

const model = (pricing: Record<string, unknown> | null) =>
  AzetResponse.parse({ object: "list", data: [{ id: "glm-5.4", object: "model", owned_by: "azet", context_length: 200_000, pricing }] }).data[0]!;

test("reads per-million token prices", () => {
  expect(tokenPrices(model({ input_usd_per_1m: 1.1319, output_usd_per_1m: 3.5574 }))).toEqual({ input: 1.1319, output: 3.5574 });
});

test.each([null, { input_usd_per_1m: 0, output_usd_per_1m: 0 }])("skips models without token prices: %o", (pricing) => {
  expect(tokenPrices(model(pricing))).toBeUndefined();
});

test("rejects an empty catalog", () => {
  expect(() => AzetResponse.parse({ data: [] })).toThrow();
});

test("a changed price replaces the cost and keeps the rest", () => {
  const synced = buildAzetModel({ input: 0.3, output: 1.2 }, {
    base_model: "zhipuai/glm-5.4",
    cost: { input: 1.1319, output: 3.5574 },
    limit: { context: 200_000, output: 131_072 },
  });
  expect(synced).toMatchObject({ base_model: "zhipuai/glm-5.4", limit: { context: 200_000, output: 131_072 } });
  expect(synced.cost).toEqual({ input: 0.3, output: 1.2 });
});

test("an unchanged price keeps the authored cost", () => {
  const cost = { input: 2, output: 10 };
  expect(buildAzetModel({ input: 2, output: 10 }, { base_model: "moonshotai/kimi-k3", cost }).cost).toBe(cost);
});
