import { expect, test } from "bun:test";

import type { ExistingModel } from "../src/sync/index.js";
import { buildCerebrasModel, cerebras, type CerebrasModel } from "../src/sync/providers/cerebras.js";

const row = (overrides: Partial<CerebrasModel> = {}): CerebrasModel => ({
  id: "gpt-oss-120b",
  pricing: { prompt: "0.0000004", completion: "0.0000008" },
  deprecated: false,
  ...overrides,
});

const authored = {
  base_model: "openai/gpt-oss-120b",
  limit: { context: 131_072, output: 40_960 },
  cost: { input: 0.35, output: 0.75, cache_read: 0.35 },
} as unknown as ExistingModel;

test("Cerebras updates token prices and keeps everything else", () => {
  const built = buildCerebrasModel(row(), authored) as unknown as ExistingModel;
  expect(built.cost).toEqual({ input: 0.4, output: 0.8, cache_read: 0.4 });
  expect(built.limit).toEqual({ context: 131_072, output: 40_960 });
});

const zeroRates = { prompt: "0", completion: "0.000" };
const inkling = {
  ...authored,
  base_model: "thinkingmachines/inkling-2-small",
  cost: { input: 0.19, output: 1.5, cache_read: 0.19 },
};
const translate = (remote: CerebrasModel, local: ExistingModel) => {
  const context = { authored: () => local } as never;
  return cerebras.translateModel(remote, context)?.model;
};

test("Cerebras preserves authored Inkling rates when the public feed reports a zero pair", () => {
  expect(translate(row({ id: "inkling-2-small", pricing: zeroRates }), inkling)).toEqual(inkling);
});

test("Cerebras still syncs zero rates for other models", () => {
  expect(translate(row({ pricing: zeroRates }), authored)?.cost).toEqual({ input: 0, output: 0, cache_read: 0 });
});

test("Cerebras resumes normal Inkling sync when either remote rate is nonzero", () => {
  expect(translate(row({ id: "inkling-2-small", pricing: { prompt: "0", completion: "0.0000016" } }), inkling)?.cost)
    .toEqual({ input: 0, output: 1.6, cache_read: 0 });
  expect(translate(row({ id: "inkling-2-small", pricing: { prompt: "0.0000002", completion: "0.0000016" } }), inkling)?.cost)
    .toEqual({ input: 0.2, output: 1.6, cache_read: 0.2 });
});

test("Cerebras still syncs zero rates when Inkling has no authored paid rates", () => {
  expect(translate(row({ id: "inkling-2-small", pricing: zeroRates }), { ...inkling, cost: undefined })?.cost)
    .toEqual({ input: 0, output: 0 });
});

test("Cerebras skips models with no local file and deprecated rows", () => {
  const context = { authored: (id: string) => (id === "gpt-oss-120b" ? authored : undefined) } as never;
  expect(cerebras.translateModel(row({ id: "new-model" }), context)).toBeUndefined();
  expect(cerebras.translateModel(row({ deprecated: true }), context)).toBeUndefined();
  expect(cerebras.translateModel(row(), context)).toMatchObject({ id: "gpt-oss-120b" });
});

test("Cerebras refuses an empty catalog", () => {
  expect(() => cerebras.parseModels({ object: "list", data: [] })).toThrow();
});
