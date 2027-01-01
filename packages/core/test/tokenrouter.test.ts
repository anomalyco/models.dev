import { expect, test } from "bun:test";

import type { ExistingModel } from "../src/sync/index.js";
import {
  buildTokenRouterModel,
  parseTokenRouterModels,
  tokenrouter,
  tokenRouterCost,
  type TokenRouterModel,
} from "../src/sync/providers/tokenrouter.js";

function source(overrides: Partial<TokenRouterModel> = {}): TokenRouterModel {
  return {
    model_name: "anthropic/claude-sonnet-5.5",
    quota_type: 0,
    model_ratio: 1,
    completion_ratio: 5,
    cache_ratio: 0.05,
    create_cache_ratio: 1.25,
    ...overrides,
  };
}

const tiers = {
  input: [{ minTokens: 0, pricePerUnit: 2.5 }, { minTokens: 272_000, pricePerUnit: 5 }],
  output: [{ minTokens: 0, pricePerUnit: 15 }, { minTokens: 272_000, pricePerUnit: 22.5 }],
  cache_read: [{ minTokens: 0, pricePerUnit: 0.25 }, { minTokens: 272_000, pricePerUnit: 0.5 }],
};

const authored = {
  base_model: "anthropic/claude-sonnet-5-5",
  reasoning_options: [{ type: "effort", values: ["low", "high"] }],
  cost: { input: 9, output: 9, cache_read: 9, cache_write: 9, input_audio: 3 },
} as ExistingModel;

function response(overrides: Record<string, unknown> = {}) {
  return {
    success: true,
    data: Array.from({ length: 60 }, (_, index) => source({ model_name: `lab/model-${index}` })),
    group_ratio: { default: 1 },
    tiered_pricing: {},
    ...overrides,
  };
}

test("derives flat prices from ratios", () => {
  expect(tokenRouterCost(source())).toEqual({ input: 2, output: 10, cache_read: 0.1, cache_write: 2.5, tiers: undefined });
});

test("leaves cache prices out when the source has no ratio", () => {
  expect(tokenRouterCost(source({ cache_ratio: null, create_cache_ratio: undefined }))).toMatchObject({
    cache_read: undefined,
    cache_write: undefined,
  });
});

test("maps tiered prices to context tiers", () => {
  expect(tokenRouterCost(source({ model_ratio: 1.25, create_cache_ratio: null, tiers }))).toEqual({
    input: 2.5,
    output: 15,
    cache_read: 0.25,
    cache_write: undefined,
    tiers: [{ tier: { type: "context", size: 272_000 }, input: 5, output: 22.5, cache_read: 0.5, cache_write: undefined }],
  });
});

test("ignores flat cache ratios when the tier base price disagrees", () => {
  expect(tokenRouterCost(source({ model_ratio: 5, tiers })).cache_write).toBeUndefined();
});

test("rejects tiers without a matching output price", () => {
  expect(() => tokenRouterCost(source({ tiers: { ...tiers, output: [tiers.output[0]!] } }))).toThrow("no output price");
});

test("updates prices only and keeps authored fields", () => {
  expect(buildTokenRouterModel(source(), authored)).toMatchObject({
    base_model: "anthropic/claude-sonnet-5-5",
    reasoning_options: [{ type: "effort", values: ["low", "high"] }],
    cost: { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5, input_audio: 3 },
  });
});

test("only updates cache prices the file already has", () => {
  const noCache = { base_model: "anthropic/claude-opus-4-6", cost: { input: 9, output: 9 } } as ExistingModel;
  const cost = buildTokenRouterModel(source({ tiers: { ...tiers, cache_write: tiers.cache_read } }), noCache).cost;
  expect(cost).toMatchObject({ input: 2.5, output: 15 });
  // The runner strips undefined keys, so no cache price is written.
  expect(cost?.cache_read).toBeUndefined();
  expect(cost?.cache_write).toBeUndefined();
  expect(cost?.tiers?.[0]).toMatchObject({ input: 5, output: 22.5, cache_read: undefined, cache_write: undefined });

  const readOnly = { base_model: "a/b", cost: { input: 9, output: 9, cache_read: 9 } } as ExistingModel;
  expect(buildTokenRouterModel(source(), readOnly).cost).toEqual({ input: 2, output: 10, cache_read: 0.1, tiers: undefined });
});

test("keeps an authored cache price the source no longer lists", () => {
  const cost = buildTokenRouterModel(source({ cache_ratio: null, create_cache_ratio: undefined }), authored).cost;
  expect(cost).toMatchObject({ input: 2, output: 10, cache_read: 9, cache_write: 9 });

  // A tier base price that disagrees with model_ratio discards the flat cache ratios; the authored price stays.
  const disagree = buildTokenRouterModel(source({ model_ratio: 5, tiers: { input: tiers.input, output: tiers.output } }), authored).cost;
  expect(disagree).toMatchObject({ input: 2.5, cache_read: 9, cache_write: 9 });
});

test("keeps authored tier cache prices when the source has no matching band", () => {
  const tiered = {
    base_model: "a/b",
    cost: {
      input: 9,
      output: 9,
      cache_read: 9,
      tiers: [{ tier: { type: "context", size: 272_000 }, input: 9, output: 9, cache_read: 4 }],
    },
  } as ExistingModel;
  const cost = buildTokenRouterModel(source({ model_ratio: 1.25, tiers: { input: tiers.input, output: tiers.output } }), tiered).cost;
  expect(cost?.tiers).toEqual([
    { tier: { type: "context", size: 272_000 }, input: 5, output: 22.5, cache_read: 4, cache_write: undefined },
  ]);
});

test("keeps authored tiers when the source lists the model without tiers", () => {
  const authoredTiers = [{ tier: { type: "context" as const, size: 200_000 }, input: 9, output: 9 }];
  const tiered = { base_model: "a/b", cost: { input: 9, output: 9, tiers: authoredTiers } } as ExistingModel;
  expect(buildTokenRouterModel(source(), tiered).cost).toMatchObject({ input: 2, output: 10, tiers: authoredTiers });
});

test("keeps the authored price of free, per-request and unpriced models", () => {
  expect(buildTokenRouterModel(source({ model_ratio: 0 }), authored).cost).toEqual(authored.cost);
  expect(buildTokenRouterModel(source({ quota_type: 1 }), authored).cost).toEqual(authored.cost);
  expect(buildTokenRouterModel(source(), { base_model: "a/b" } as ExistingModel).cost).toBeUndefined();
});

test("tracks paid and free token-billed models, not per-request ones", () => {
  expect(tokenrouter.sourceID(source())).toBe("anthropic/claude-sonnet-5.5");
  expect(tokenrouter.sourceID(source({ model_name: "deepseek/deepseek-v4.1-flash-1214-free", model_ratio: 0 }))).toBe(
    "deepseek/deepseek-v4.1-flash-1214-free",
  );
  expect(tokenrouter.sourceID(source({ quota_type: 1 }))).toBeUndefined();
  expect(tokenrouter.sourceID(source({ model_name: "stealth/union-alpha" }))).toBeUndefined();
});

test("never creates or deletes files, and opens missing-model issues instead", () => {
  expect(tokenrouter).toMatchObject({ skipCreates: true, deleteMissing: false, trackMissingModels: true });
});

test("skips models without a file so the runner can open an issue", () => {
  const context = { authored: () => undefined } as unknown as Parameters<typeof tokenrouter.translateModel>[1];
  expect(tokenrouter.translateModel(source({ model_ratio: 0 }), context)).toBeUndefined();
});

test("prices a model from its flat ratios when its tier entry only lists cache writes by TTL", () => {
  const ttl = { cache_write_by_ttl: { "5m": [{ minTokens: 0, pricePerUnit: 2 }], "1h": [{ minTokens: 0, pricePerUnit: 4 }] } };
  const [model] = parseTokenRouterModels(response({ tiered_pricing: { "lab/model-0": ttl } }));
  expect(tokenRouterCost(model!)).toEqual({ input: 2, output: 10, cache_read: 0.1, cache_write: 2.5, tiers: undefined });

  // An entry with only one of input and output is still malformed.
  expect(() => parseTokenRouterModels(response({ tiered_pricing: { "lab/model-0": { ...ttl, input: tiers.input } } }))).toThrow();
});

test("fails on a short, unsuccessful, re-based or malformed response", () => {
  expect(parseTokenRouterModels(response())).toHaveLength(60);
  expect(() => parseTokenRouterModels(response({ data: [source()] }))).toThrow();
  expect(() => parseTokenRouterModels(response({ success: false }))).toThrow();
  expect(() => parseTokenRouterModels(response({ group_ratio: { default: 0.9 } }))).toThrow();
  expect(() => parseTokenRouterModels(response({ tiered_pricing: { "lab/model-0": { input: [] } } }))).toThrow();
});
