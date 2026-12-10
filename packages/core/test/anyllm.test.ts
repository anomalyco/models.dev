import { expect, test } from "bun:test";

import { anyllm } from "../src/sync/providers/anyllm.js";

const id = "any-llm.online:openai/gpt-4o-mini";
const rates = {
  input_rub_per_million: "20.8494375",
  output_rub_per_million: "83.39775",
  input_usd_per_million: "0.15",
  output_usd_per_million: "0.6",
  extra_token_rates_rub_per_million: { input_cache_read: "10.42471875" },
  pricing_is_ceiling: false,
};
const entry = {
  schema: 2,
  base_model: "openai/gpt-4o-mini",
  api: { "chat-completions": {} },
  cost: { text: { input: { price: 1, cache: { write: 2 } }, output: { price: 3 } } },
};
const context = { existing: () => undefined, authored: () => undefined, v2: () => entry };

test("converts wallet and cache rates while preserving authored fields", () => {
  expect(anyllm.translateModel({ id, anyllm: rates }, context)?.v2).toEqual({
    ...entry,
    cost: { text: { input: { price: 0.2452875, cache: { read: 0.12264375, write: 2 } }, output: { price: 0.98115 } } },
  });
});

test("flags a changed billing basis or a new pricing dimension", () => {
  for (const changes of [
    { input_rub_per_million: "24" },
    { extra_token_rates_rub_per_million: { input_cache_write_1h: "5" } },
    { pricing_is_ceiling: true },
  ]) {
    expect(() => anyllm.translateModel({ id, anyllm: { ...rates, ...changes } }, context)).toThrow();
  }
});

test("requires an enabled, nonempty catalog with unique IDs and skips unreviewed models", () => {
  const model = { id, anyllm: rates };
  expect(() => anyllm.parseModels({ enabled: false, models: [model] })).toThrow();
  expect(() => anyllm.parseModels({ enabled: true, models: [] })).toThrow();
  expect(() => anyllm.parseModels({ enabled: true, models: [model, model] })).toThrow();
  expect(anyllm.translateModel(model, { ...context, v2: () => undefined })).toBeUndefined();
});
