import { expect, test } from "bun:test";

import { groups, providers, type ExistingModel } from "../src/sync/index.js";
import {
  buildUttapenModel,
  usdPrices,
  uttapen,
  uttapenRate,
  type UttapenModel,
} from "../src/sync/providers/uttapen.js";

const RATE = 400_000;

// A per-token price in the wallet currency for a USD price per million tokens.
const listed = (usd: number) => ((usd * RATE) / 1e6).toFixed(10);

function row(id: string, overrides: Partial<UttapenModel> = {}): UttapenModel {
  return {
    id,
    context_length: 200_000,
    pricing_currency: "IRT",
    pricing: { prompt: listed(2), completion: listed(10), web_search: String(0.01 * RATE) },
    ...overrides,
  };
}

const anchors = ["openai", "anthropic"].flatMap((lab) => [1, 2, 3].map((n) => row(`${lab}/model-${n}`)));
const catalog = (rows: UttapenModel[] = []) => ({
  data: [
    ...anchors,
    ...rows,
    ...Array.from({ length: 300 }, (_, n) => row(`other/model-${n}`, { pricing: { prompt: "0", completion: "0" } })),
  ],
});

function translate(source: UttapenModel, authored: Record<string, unknown>, resolved = authored) {
  return uttapen.translateModel({ ...source, rate: RATE }, {
    authored: () => authored,
    existing: () => resolved,
  });
}

test("uttapen is registered and never creates files", () => {
  expect(providers.uttapen).toBe(uttapen);
  expect(groups.aggregators).toContain("uttapen");
  expect(uttapen).toMatchObject({ skipCreates: true, trackMissingModels: false, deleteMissing: true });
  expect(uttapen.translateModel({ ...row("a/b"), rate: RATE }, { authored: () => undefined, existing: () => undefined }))
    .toBeUndefined();
});

test("derives the USD rate from the web search fees", () => {
  expect(uttapen.parseModels(catalog())[0]!.rate).toBe(RATE);
});

test("fails instead of guessing the rate", () => {
  const odd = row("openai/odd", { pricing: { prompt: "1", completion: "1", web_search: "1" } });
  expect(() => uttapenRate([...anchors, odd])).toThrow("disagree");
  expect(() => uttapenRate(anchors.filter((model) => model.id.startsWith("openai/")))).toThrow("anthropic");
});

test("rejects a short catalog, another currency and a malformed price", () => {
  expect(() => uttapen.parseModels({ data: anchors })).toThrow("short catalog");
  expect(() => uttapen.parseModels(catalog([row("a/b", { pricing_currency: "USD" as "IRT" })]))).toThrow();
  expect(() => uttapen.parseModels(catalog([row("a/b", { pricing: { prompt: "", completion: "1" } })]))).toThrow("decimal");
});

test("converts prices and drops cache prices the list no longer has", () => {
  const source = row("a/b", { pricing: { prompt: listed(0.1), completion: listed(0.4), input_cache_read: listed(0.0006) } });
  const built = buildUttapenModel({ ...source, rate: RATE }, { cost: { input: 1, output: 2, cache_read: 0.5, cache_write: 1 } });
  expect(built.cost).toEqual({ input: 0.1, output: 0.4, cache_read: 0.0006, cache_write: undefined });
});

test("keeps per-TTL cache writes", () => {
  const source = row("anthropic/claude", {
    pricing: {
      prompt: listed(4),
      completion: listed(20),
      input_cache_read: listed(0.2),
      input_cache_write: listed(5),
      input_cache_write_1h: listed(8),
    },
  });
  const write = translate(source, { cost: { input: 4, output: 20 } })!.v2Set!["cost.text.input.cache.write"]!;
  expect(write({ "5m": 1, "1h": 2 })).toEqual({ "5m": 5, "1h": 8 });
  expect(write(1)).toBe(5);
});

test("keeps the authored cost of free, variable-price and routed models", () => {
  const cost = { input: 1, output: 2 };
  for (const pricing of [null, { prompt: "-1", completion: "-1" }, { prompt: "0", completion: "0" }]) {
    const source = { ...row("a/b", { pricing }), rate: RATE };
    expect(usdPrices(source)).toBeUndefined();
    expect(buildUttapenModel(source, { cost }).cost).toEqual(cost);
  }
});

test("writes the context window only when it differs from the resolved one", () => {
  const source = { ...row("a/b"), rate: RATE };
  expect(buildUttapenModel(source, {}, { limit: { context: 200_000, output: 8_000 } }).limit).toBeUndefined();
  expect(buildUttapenModel(source, { limit: { output: 8_000 } } as ExistingModel, { limit: { context: 128_000, output: 8_000 } }).limit)
    .toEqual({ context: 200_000, output: 8_000 });
  expect(buildUttapenModel({ ...source, context_length: null }, {}, {}).limit).toBeUndefined();
});
