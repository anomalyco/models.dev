import { expect, test } from "bun:test";

import type { ExistingModel } from "../src/sync/index.js";
import { buildGondolaModel, gondola, GondolaResponse, type GondolaModel } from "../src/sync/providers/gondola.js";

const model: GondolaModel = {
  id: "claude-haiku-5-5",
  pricing: {
    input_usd_per_mtok: 0.08,
    output_usd_per_mtok: 0.4,
    cached_input_usd_per_mtok: 0.008,
    cache_write_usd_per_mtok: 0.1,
  },
};

function authored(cost: Record<string, unknown>): ExistingModel {
  return { base_model: "anthropic/claude-haiku-5-5", limit: { context: 1_000_000 }, cost } as ExistingModel;
}

test("takes the four prices from the list and keeps other fields", () => {
  const built = buildGondolaModel(model, authored({ input: 0.06, output: 0.3, cache_read: 0.006, cache_write: 0.075 }));

  expect(built).toMatchObject({
    base_model: "anthropic/claude-haiku-5-5",
    limit: { context: 1_000_000 },
    cost: { input: 0.08, output: 0.4, cache_read: 0.008, cache_write: 0.1 },
  });
});

test("keeps each long-context price at its multiple of the base price", () => {
  const built = buildGondolaModel(model, authored({
    input: 0.06,
    output: 0.3,
    cache_read: 0.006,
    cache_write: 0.075,
    tiers: [{ input: 0.3, output: 1.5, cache_read: 0.03, cache_write: 0.375, tier: { type: "context", size: 100_000 } }],
  }));

  expect(built.cost?.tiers).toEqual([
    { input: 0.4, output: 2, cache_read: 0.04, cache_write: 0.5, tier: { type: "context", size: 100_000 } },
  ]);
});

test("skips models without a price and models the catalog does not carry", () => {
  const none = { existing: () => undefined, authored: () => undefined };
  const some = { existing: () => undefined, authored: () => authored({ input: 1, output: 2 }) };

  expect(gondola.translateModel(model, none)).toBeUndefined();
  expect(gondola.translateModel({ id: model.id, pricing: null }, some)).toBeUndefined();
});

test("rejects an empty model list", () => {
  expect(() => GondolaResponse.parse({ data: [] })).toThrow();
});
