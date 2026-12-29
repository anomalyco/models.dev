import { expect, test } from "bun:test";

import { TokenRailModel, buildTokenRailModel, tokenrail, tokenrailPrices } from "../src/sync/providers/tokenrail.js";

const model = (overrides: Record<string, unknown> = {}) =>
  TokenRailModel.parse({
    model_name: "claude-haiku-4-5",
    model_ratio: 0.5,
    completion_ratio: 5,
    quota_type: 0,
    model_price: 0,
    enable_groups: ["default", "claude-eco"],
    ...overrides,
  });

test("reads default-group per-million prices", () => {
  expect(tokenrailPrices(model(), 0.55)).toEqual({ input: 0.55, output: 2.75 });
});

test("rounds output prices to the catalog's 4 decimals", () => {
  expect(tokenrailPrices(model({ model_ratio: 6.5, completion_ratio: 5.230769 }), 0.55)).toEqual({ input: 7.15, output: 37.4 });
});

test("keeps 6 decimals for sub-dollar prices", () => {
  expect(tokenrailPrices(model({ model_ratio: 0.0123, completion_ratio: 4 }), 0.55)).toEqual({ input: 0.01353, output: 0.05412 });
});

test.each([
  { quota_type: 1 },
  { model_price: 0.056 },
  { enable_groups: ["cn-official"] },
  { enable_groups: undefined },
  { model_ratio: 0, completion_ratio: 5 },
  { model_ratio: 1, completion_ratio: 0 },
])("skips entries without a token price in the default group: %o", (overrides) => {
  expect(tokenrailPrices(model(overrides), 0.55)).toBeUndefined();
});

test("parses only priced default-group models and attaches computed prices", () => {
  const parsed = tokenrail.parseModels({
    group_ratio: { default: 0.55, "cn-eco": 0.06 },
    data: [
      { model_name: "kimi-k3", model_ratio: 10, completion_ratio: 5, quota_type: 0, model_price: 0, enable_groups: ["default"] },
      { model_name: "per-call", model_ratio: 0, completion_ratio: 0, quota_type: 1, model_price: 0.05, enable_groups: ["default"] },
      { model_name: "cn-only", model_ratio: 1, completion_ratio: 4, quota_type: 0, model_price: 0, enable_groups: ["cn-eco"] },
    ],
  });
  expect(parsed).toHaveLength(1);
  expect(parsed[0]).toMatchObject({ model_name: "kimi-k3", prices: { input: 11, output: 55 } });
});

test("refuses an empty priced catalog instead of touching local models", () => {
  expect(() => tokenrail.parseModels({ group_ratio: { default: 0.55 }, data: [] })).toThrow(
    "TokenRail returned no default-group token-priced models",
  );
});

test("a price change keeps hand-authored fields and updates both prices", () => {
  const authored = {
    base_model: "anthropic/claude-haiku-4-5",
    cost: { input: 0.5, output: 2.5 },
    capabilities: { reasoning: true },
  };
  const synced = buildTokenRailModel({ input: 0.55, output: 2.75 }, authored);
  expect(synced).toMatchObject({
    base_model: "anthropic/claude-haiku-4-5",
    cost: { input: 0.55, output: 2.75 },
    capabilities: { reasoning: true },
  });
});

test("an unchanged price keeps the authored cost", () => {
  const cost = { input: 0.55, output: 2.75 };
  expect(buildTokenRailModel({ input: 0.55, output: 2.75 }, { cost }).cost).toBe(cost);
});

test("flags local files the catalog no longer prices", () => {
  expect(tokenrail.missingNotice?.(["old-model.toml"], [])).toEqual([
    "TokenRail pricing no longer lists old-model.toml; review for manual deprecation or removal.",
  ]);
});

test("translateModel writes schema-2 price paths for existing files", () => {
  const authored = { base_model: "anthropic/claude-haiku-4-5", cost: { input: 0.5, output: 2.5 } };
  const translated = tokenrail.translateModel(
    { ...model(), prices: { input: 0.55, output: 2.75 } },
    {
      existing: () => authored,
      authored: () => authored,
      v2: () => ({ schema: 2, base_model: authored.base_model, cost: { text: { input: { price: 0.5 }, output: { price: 2.5 } } } }),
    },
  );
  expect(translated?.id).toBe("claude-haiku-4-5");
  expect(translated?.v2Set).toEqual({ "cost.text.input.price": 0.55, "cost.text.output.price": 2.75 });
});
