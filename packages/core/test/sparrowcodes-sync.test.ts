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
  expect(notices[0]).toContain("base price changed");
});

test("keeps the authored cache read price when the API lists none", () => {
  const authored = { base_model: "lab/model", cost: { input: 2, output: 8, cache_read: 2 } } as ExistingModel;
  const { model, notices } = buildSparrowCodesModel(source({ cache_read: null }), authored);
  expect(model.cost).toEqual({ input: 2, output: 8, cache_read: 2 } as never);
  expect(notices).toHaveLength(1);
  expect(notices[0]).toContain("no cache read price");
});

test("updates the matching long-prompt band and keeps its cache price and later bands", () => {
  const band = (size: number, input: number, output: number, cache_read: number) => ({
    tier: { type: "context", size },
    input,
    output,
    cache_read,
  });
  const authored = {
    base_model: "lab/model",
    cost: { input: 2, output: 8, cache_read: 0.2, tiers: [band(31_999, 3, 9, 0.4), band(255_999, 8, 32, 0.8)] },
  } as ExistingModel;
  const long_context = { from_prompt_tokens: 32_000, input: 4, output: 16 };
  const { model, notices } = buildSparrowCodesModel(source({ long_context }), authored);
  expect(model.cost?.tiers).toEqual([band(31_999, 4, 16, 0.4), band(255_999, 8, 32, 0.8)] as never);
  expect(notices).toEqual([]);

  const moved = { ...long_context, from_prompt_tokens: 64_000 };
  const stale = buildSparrowCodesModel(source({ long_context: moved }), authored);
  expect(stale.model.cost?.tiers).toEqual(authored.cost?.tiers as never);
  expect(stale.notices[0]).toContain("review its bands");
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
