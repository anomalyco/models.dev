import { expect, test } from "bun:test";

import type { ExistingModel } from "../src/sync/index.js";
import { buildWormGPTModel, reasoningOptions, wormgpt, WormGPTPricing, type WormGPTModel } from "../src/sync/providers/wormgpt.js";

const row = (overrides: Partial<WormGPTModel> = {}): WormGPTModel => ({
  id: "wormgpt-line-v8",
  name: "WormGPT V8",
  input: 2.45,
  output: 4.9,
  context: 1_000_000,
  max_output: 131_072,
  reasoning_effort: ["low", "high", "max"],
  reasoning_default: "high",
  thinking_toggle: true,
  ...overrides,
});

const authored = {
  limit: { context: 128_000, output: 4_096, image: { max_per_request: 1 } },
  cost: { input: 9, output: 9 },
  reasoning_options: [{ type: "toggle" }],
  modalities: { input: ["text"], output: ["text"] },
} as unknown as ExistingModel;

test("WormGPT refreshes token prices and limits, keeping hand-written fields", () => {
  const built = buildWormGPTModel(row(), authored) as unknown as ExistingModel;
  expect(built.cost).toEqual({ input: 2.45, output: 4.9 });
  expect(built.limit).toEqual({ context: 1_000_000, output: 131_072, image: { max_per_request: 1 } });
  expect(built.modalities).toEqual({ input: ["text"], output: ["text"] });
});

test("WormGPT publishes no token cost for a per-credit line", () => {
  const built = buildWormGPTModel(row({ id: "wormgpt-vision", input: null, output: null }), authored) as unknown as ExistingModel;
  expect(built.cost).toBeUndefined();
  expect(built.limit).toEqual({ context: 1_000_000, output: 131_072, image: { max_per_request: 1 } });
});

test("WormGPT syncs reasoning through the v1 reasoning_options contract", () => {
  const built = buildWormGPTModel(row(), authored) as unknown as ExistingModel;
  expect(built.reasoning_options).toEqual([
    { type: "toggle" },
    { type: "effort", values: ["low", "high", "max"] },
  ]);
});

test("WormGPT sorts and filters effort values to the schema enum", () => {
  const options = reasoningOptions(row({ reasoning_effort: ["max", "auto", "low", "bogus"], thinking_toggle: false }));
  expect(options).toEqual([{ type: "effort", values: ["low", "max"] }]);
});

test("WormGPT drops the toggle when effort already carries none", () => {
  const options = reasoningOptions(row({ reasoning_effort: ["none", "high"], thinking_toggle: true }));
  expect(options).toEqual([{ type: "effort", values: ["none", "high"] }]);
});

test("WormGPT keeps authored reasoning controls when the catalog publishes none", () => {
  const built = buildWormGPTModel(row({ reasoning_effort: null, thinking_toggle: false }), authored) as unknown as ExistingModel;
  expect(built.reasoning_options).toEqual([{ type: "toggle" }]);
});

test("WormGPT leaves a non-enum default out of v2Set", () => {
  const context = { authored: () => authored } as never;
  const translated = wormgpt.translateModel(row({ reasoning_default: "auto" }), context);
  expect(translated?.v2Set).toBeUndefined();
  const high = wormgpt.translateModel(row(), context);
  expect(high?.v2Set).toBeDefined();
});

test("WormGPT skips models with no local file", () => {
  const context = { authored: () => undefined } as never;
  expect(wormgpt.translateModel(row({ id: "brand-new" }), context)).toBeUndefined();
});

test("WormGPT rejects malformed and empty catalogs", () => {
  expect(() => wormgpt.parseModels({ schema: "wormgpt.api-pricing/1", currency: "USD", unit: "per_1m_tokens", models: [] })).toThrow();
  expect(() => wormgpt.parseModels({ schema: "other/1", currency: "USD", unit: "per_1m_tokens", models: [row()] })).toThrow();
  expect(() => wormgpt.parseModels({ schema: "wormgpt.api-pricing/1", models: [row()] })).toThrow();
  expect(WormGPTPricing.parse({ schema: "wormgpt.api-pricing/1", currency: "USD", unit: "per_1m_tokens", models: [row()] }).models).toHaveLength(1);
});
