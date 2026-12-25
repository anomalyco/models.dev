import { expect, test } from "bun:test";

import type { ExistingModel } from "../src/sync/index.js";
import { buildImageraModel, imagera, ImageraResponse, type ImageraModel } from "../src/sync/providers/imagera.js";

function row(pricing: Record<string, unknown> = {}) {
  return {
    id: "openai/gpt-6-luna",
    object: "model",
    max_output_tokens: 128_000,
    pricing: {
      input_per_million_usd: "0.2000",
      output_per_million_usd: "1.0000",
      cached_input_per_million_usd: "0.0200",
      ...pricing,
    },
  };
}

function parsed(pricing: Record<string, unknown> = {}): ImageraModel {
  return imagera.parseModels({ object: "list", data: [row(pricing)] })[0]!;
}

function authored(overrides: Record<string, unknown> = {}): ExistingModel {
  return {
    name: "GPT-6 Luna",
    limit: { context: 1_050_000, output: 32_000 },
    cost: { input: 0.3, output: 1.5, cache_read: 0.03 },
    ...overrides,
  } as ExistingModel;
}

test("reads decimal strings as USD per 1M tokens", () => {
  const built = buildImageraModel(parsed(), authored());

  expect(built).toMatchObject({ cost: { input: 0.2, output: 1, cache_read: 0.02 } });
});

test("adds no cache price to a file that has none", () => {
  const built = buildImageraModel(parsed(), authored({ cost: { input: 0.3, output: 1.5 } }));

  expect(built.cost?.cache_read).toBeUndefined();
});

test("drops a cache price the endpoint no longer states", () => {
  const built = buildImageraModel(parsed({ cached_input_per_million_usd: null }), authored());

  expect(built.cost?.cache_read).toBeUndefined();
});

test("keeps the hand-authored output limit and status", () => {
  const built = buildImageraModel(parsed(), authored({ status: "beta" }));

  expect(built).toMatchObject({ status: "beta", limit: { context: 1_050_000, output: 32_000 } });
});

test("skips models the catalog does not carry", () => {
  const none = { existing: () => undefined, authored: () => undefined };

  expect(imagera.translateModel(parsed(), none)).toBeUndefined();
});

test("rejects an empty list and a price that is not a number", () => {
  expect(() => ImageraResponse.parse({ object: "list", data: [] })).toThrow();
  expect(() => ImageraResponse.parse({ object: "list", data: [row({ input_per_million_usd: "free" })] })).toThrow();
});
