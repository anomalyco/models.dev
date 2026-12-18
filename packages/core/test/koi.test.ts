import { expect, test } from "bun:test";

import type { ExistingModel } from "../src/sync/index.js";
import { buildKoiModel, koi, KoiResponse, type KoiModel } from "../src/sync/providers/koi.js";

const listed = (overrides: Partial<KoiModel["koi"]> = {}) =>
  KoiResponse.parse({
    object: "list",
    data: [
      {
        id: "deepseek/deepseek-v4.1-flash-1017",
        object: "model",
        koi: {
          context_length: 1_048_576,
          max_output_tokens: 131_072,
          pricing: { unit: "per_1m_tokens", input_usd: "0.030000", output_usd: "0.150000", cached_input_usd: "0.002000" },
          ...overrides,
        },
      },
    ],
  }).data[0]!;

const existing = {
  limit: { context: 1_048_576, output: 131_072 },
  cost: { input: 0.02, output: 0.12, cache_read: 0.001 },
} as unknown as ExistingModel;

test("Koi updates token prices and limits from the model list", () => {
  const built = buildKoiModel(listed({ context_length: 524_288 }), existing) as unknown as ExistingModel;
  expect(built.cost).toEqual({ input: 0.03, output: 0.15, cache_read: 0.002 });
  expect(built.limit).toEqual({ context: 524_288, output: 131_072 });
});

test("Koi keeps the local cache price when the list has none", () => {
  const model = listed();
  delete (model.koi.pricing as { cached_input_usd?: number }).cached_input_usd;
  const built = buildKoiModel(model, existing) as unknown as ExistingModel;
  expect(built.cost?.cache_read).toBe(0.001);
});

test("Koi skips models with no local file and reports them", () => {
  const context = { existing: () => undefined } as never;
  const model = listed();
  expect(koi.translateModel(model, context)).toBeUndefined();
  expect(koi.sourceID?.(model)).toBe("deepseek/deepseek-v4.1-flash-1017");
  expect(koi.skippedNotice?.([model.id])).toEqual([`1 Koi models have no local file: \`${model.id}\``]);
});

test("Koi refuses an empty catalog", () => {
  expect(() => koi.parseModels({ object: "list", data: [] })).toThrow();
});
