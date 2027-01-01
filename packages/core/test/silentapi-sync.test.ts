import { expect, test } from "bun:test";

import { silentapi } from "../src/sync/providers/silentapi.js";

const rates = { input: 13, output: 65, cacheRead: 1.3 };
const chat = (prices: Record<string, unknown>) => ({
  id: "claude-haiku-5.5",
  category: "multimodal",
  pricing: { credits: { tokensPerMillion: prices } },
});

const current = {
  schema: 2,
  base_model: "anthropic/claude-haiku-5-5",
  capabilities: { cache: { explicit: true } },
  cost: { text: { input: { price: 1, overrides: [{ when: { context: { gt: 200_000 } }, price: 2 }] } } },
};

function sync(prices: Record<string, unknown>, existing = true) {
  const [model] = silentapi.parseModels({ data: [chat(prices)] });
  return silentapi.translateModel(model!, {
    existing: () => undefined,
    authored: () => undefined,
    v2: () => existing ? current : undefined,
  });
}

test("SilentAPI converts credits to USD, including cache TTLs and both sides of a context tier", () => {
  const result = sync({
    ...rates, cacheWrite: 16.5, cacheWrite1h: 26,
    tiers: [{
      threshold: 100_000, input: 65, output: 325, cacheRead: 6.5,
      cacheWrite: 82.5, cacheWrite1h: 130,
    }],
  });
  const when = { context: { gt: 100_000 } };
  expect(result?.v2).toEqual({
    ...current,
    cost: { text: {
      input: {
        price: 0.13, cache: { read: 0.013, write: { "5m": 0.165, "1h": 0.26 } },
        overrides: [{ when, price: 0.65, cache: { read: 0.065, write: { "5m": 0.825, "1h": 1.3 } } }],
      },
      output: { price: 0.65, overrides: [{ when, price: 3.25 }] },
    } },
  });
});

test("SilentAPI removes obsolete tiers and keeps a single write rate as a number", () => {
  expect(sync({ ...rates, cacheWrite: 16.5 })?.v2.cost).toEqual({
    text: { input: { price: 0.13, cache: { read: 0.013, write: 0.165 } }, output: { price: 0.65 } },
  });
});

test("SilentAPI keeps image and audio token prices separate from text", () => {
  expect(sync({ input: 6.25, output: 31.3, cacheRead: 0.625, imageInput: 12.5 })?.v2.cost).toEqual({
    text: { input: { price: 0.0625, cache: { read: 0.00625 } }, output: { price: 0.313 } },
    image: { input: { price: 0.125 } },
  });
  expect(sync({ ...rates, audioInput: 520 })?.v2.cost.audio).toEqual({ input: { price: 5.2 } });
});

test("SilentAPI skips non-chat products and leaves new model mappings for review", () => {
  const data = [{ id: "tts", category: "speech" }, chat(rates)];
  expect(silentapi.parseModels({ data }).map(m => m.id)).toEqual(["claude-haiku-5.5"]);
  expect(sync(rates, false)).toBeUndefined();
});

test("SilentAPI refuses empty catalogs, invalid prices and incomplete TTL pairs", () => {
  expect(() => silentapi.parseModels({ data: [] })).toThrow();
  for (const input of ["", -1, NaN, Infinity, null]) {
    expect(() => sync({ ...rates, input })).toThrow();
  }
  expect(() => sync({ ...rates, cacheWrite1h: 26 })).toThrow();
});
