import { expect, test } from "bun:test";

import type { ExistingModel } from "../src/sync/index.js";
import {
  buildSparrowCodesModel,
  parseSparrowCodesModels,
  sparrowcodes,
  type SparrowCodesModel,
} from "../src/sync/providers/sparrowcodes.js";

function source(pricing: Record<string, unknown> | null = {}, id = "lab/model"): SparrowCodesModel {
  return {
    id,
    type: "chat",
    available: true,
    pricing_usd:
      pricing === null
        ? null
        : { currency: "USD", unit: "per 1M tokens", input: 2, output: 8, cache_read: 0.2, ...pricing },
  } as SparrowCodesModel;
}

const many = (count: number) => Array.from({ length: count }, (_, index) => source({}, `lab/model-${index}`));

test("rejects short lists and duplicate IDs, which could delete files", () => {
  expect(parseSparrowCodesModels({ data: many(50) })).toHaveLength(50);
  expect(() => parseSparrowCodesModels({ data: many(49) })).toThrow();
  expect(() => parseSparrowCodesModels({ data: [...many(50), source({}, "lab/model-0")] })).toThrow("duplicate");
});

test("updates base prices and keeps hand-authored fields", () => {
  const authored = {
    base_model: "lab/model",
    reasoning_options: [{ type: "effort", values: ["low", "high"] }],
    cost: { input: 1, output: 4, cache_read: 0.1, cache_write: 1.25 },
  } as ExistingModel;
  const { model, notices } = buildSparrowCodesModel(source(), authored);
  expect(model).toEqual({ ...authored, cost: { input: 2, output: 8, cache_read: 0.2, cache_write: 1.25 } } as never);
  expect(notices[0]).toContain("prices changed");
});

test("keeps the authored cache read price when the API lists none", () => {
  const authored = { base_model: "lab/model", cost: { input: 2, output: 8, cache_read: 2 } } as ExistingModel;
  const { model, notices } = buildSparrowCodesModel(source({ cache_read: null }), authored);
  expect(model.cost).toEqual({ input: 2, output: 8, cache_read: 2 } as never);
  expect(notices).toHaveLength(1);
  expect(notices[0]).toContain("no cache read price");
});

const band = (size: number, input: number, output: number, cache_read: number) => ({
  tier: { type: "context", size },
  input,
  output,
  cache_read,
});
const banded = {
  base_model: "lab/model",
  cost: { input: 2, output: 8, cache_read: 0.2, tiers: [band(31_999, 3, 9, 0.4), band(255_999, 8, 32, 0.8)] },
} as ExistingModel;
const first = { from_prompt_tokens: 32_000, input: 3, output: 9 };
const second = { from_prompt_tokens: 256_000, input: 8, output: 32 };

test("updates every long-prompt band, keeps its cache price and asks for a check", () => {
  const same = buildSparrowCodesModel(source({ long_context: first, longer_tiers: [second] }), banded);
  expect(same).toEqual({ model: banded as never, notices: [] });

  const pricing = { long_context: { ...first, input: 4 }, longer_tiers: [{ ...second, output: 40 }] };
  const { model, notices } = buildSparrowCodesModel(source(pricing), banded);
  expect(model.cost?.tiers).toEqual([band(31_999, 4, 9, 0.4), band(255_999, 8, 40, 0.8)] as never);
  expect(notices).toHaveLength(1);
  expect(notices[0]).toContain("prices changed");
});

test("reports long-prompt bands that differ between the API and the file", () => {
  for (const pricing of [
    {},
    { long_context: first },
    { long_context: first, longer_tiers: [{ ...second, from_prompt_tokens: 128_000 }] },
    { long_context: first, longer_tiers: [second, { ...second, from_prompt_tokens: 512_000 }] },
  ]) {
    const { model, notices } = buildSparrowCodesModel(source(pricing), banded);
    expect(model).toEqual(banded as never);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("review its bands");
  }
  const flat = { base_model: "lab/model", cost: { input: 2, output: 8, cache_read: 0.2 } } as ExistingModel;
  expect(buildSparrowCodesModel(source({ long_context: first }), flat).notices[0]).toContain("review its bands");
});

test("keeps the file's prices when the API lists a $0 input or output price", () => {
  for (const pricing of [
    { input: 0 },
    { output: 0 },
    { long_context: { ...first, input: 0 }, longer_tiers: [second] },
    { long_context: { ...first, output: 0 }, longer_tiers: [second] },
    { long_context: first, longer_tiers: [{ ...second, input: 0 }] },
  ]) {
    const { model, notices } = buildSparrowCodesModel(source({ cache_read: 0.5, ...pricing }), banded);
    expect(model).toEqual(banded as never);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("$0");
  }
  const authored = { base_model: "lab/model", cost: { input: 2, output: 8, cache_read: 0.2 } } as ExistingModel;
  const freeCache = buildSparrowCodesModel(source({ cache_read: 0 }), authored);
  expect(freeCache.model.cost?.cache_read).toBe(0);
});

test("opens no missing-model issue for test, unavailable or $0 models", () => {
  expect(sparrowcodes.sourceID(source())).toBe("lab/model");
  expect(sparrowcodes.sourceID({ ...source(), test: true })).toBeUndefined();
  expect(sparrowcodes.sourceID({ ...source(), available: false })).toBeUndefined();
  expect(sparrowcodes.sourceID(source({ output: 0 }))).toBeUndefined();
});

test("keeps the unpriced router as is", () => {
  const authored = { name: "Sparrow Auto" } as ExistingModel;
  expect(buildSparrowCodesModel(source(null, "sparrow/auto"), authored)).toEqual({
    model: { name: "Sparrow Auto" } as never,
    notices: [],
  });
});

test("ignores the model API keys can't call, whose price has no unit", () => {
  const free = { id: "sparrow/free", type: "chat", available: true, pricing_usd: { currency: "USD", input: 0, output: 0 } };
  const ids = parseSparrowCodesModels({ data: [free, ...many(50)] }).map((model) => model.id);
  expect(ids).toHaveLength(50);
  expect(ids).not.toContain("sparrow/free");
  expect(() => parseSparrowCodesModels({ data: [{ ...free, id: "lab/no-unit" }, ...many(50)] })).toThrow();
  expect(sparrowcodes.sourceID(source({}, "lab/new"))).toBe("lab/new");
});
