import { expect, test } from "bun:test";

import type { ExistingModel } from "../src/sync/index.js";
import { buildUlkCloudModel, ulkCloud, UlkCloudResponse } from "../src/sync/providers/ulk-cloud.js";

const row = {
  id: "ulk-3-abliterated",
  kind: "abliterated",
  inputPriceUsd: "0.35",
  outputPriceUsd: "1.1",
  cachedInputPriceUsd: "0.09",
  contextLength: 32768,
  maxOutputTokens: 8192,
  maxTokensLimit: 8192,
  addedInputTokens: null,
};

function authored(overrides: Record<string, unknown> = {}): ExistingModel {
  return {
    name: "ULK 3 Abliterated",
    limit: { context: 32_768, output: 8_192 },
    cost: { input: 0.3, output: 1, cache_read: 0.08 },
    ...overrides,
  } as ExistingModel;
}

test("parses string prices as numbers", () => {
  const [model] = UlkCloudResponse.parse({ models: [row] }).models;

  expect(model).toMatchObject({ inputPriceUsd: 0.35, outputPriceUsd: 1.1, cachedInputPriceUsd: 0.09 });
});

test("takes input, output and cached-input prices from the endpoint", () => {
  const [model] = UlkCloudResponse.parse({ models: [row] }).models;

  expect(buildUlkCloudModel(model!, authored())).toMatchObject({ cost: { input: 0.35, output: 1.1, cache_read: 0.09 } });
});

test("keeps hand-authored fields", () => {
  const [model] = UlkCloudResponse.parse({ models: [row] }).models;

  expect(buildUlkCloudModel(model!, authored())).toMatchObject({
    name: "ULK 3 Abliterated",
    limit: { context: 32_768, output: 8_192 },
  });
});

test("skips models the catalog does not carry", () => {
  const [model] = UlkCloudResponse.parse({ models: [row] }).models;
  const none = { existing: () => undefined, authored: () => undefined };

  expect(ulkCloud.translateModel(model!, none)).toBeUndefined();
});

test("rejects an empty model list and malformed prices", () => {
  expect(() => UlkCloudResponse.parse({ models: [] })).toThrow();
  expect(() => UlkCloudResponse.parse({ models: [{ ...row, inputPriceUsd: "$0.35" }] })).toThrow();
});
