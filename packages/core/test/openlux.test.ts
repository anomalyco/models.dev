import { expect, test } from "bun:test";

import type { ExistingModel } from "../src/sync/index.js";
import { buildOpenLuxModel, openlux, parseOpenLuxModels } from "../src/sync/providers/openlux.js";

function source(overrides: Record<string, unknown> = {}) {
  return {
    group_ratio: { a: 0.3, b: 1 },
    data: [{
      model_name: "kimi-k3",
      quota_type: 0,
      model_ratio: 1.5,
      completion_ratio: 5,
      cache_ratio: 0.1,
      cache_creation_5m_ratio: 1,
      cache_creation_1h_ratio: 2,
      enable_groups: ["b", "a"],
      ...overrides,
    }],
    retired_models: [{ model: "kimi-k2", replacement: "kimi-k3" }],
  };
}

function authored(overrides: Record<string, unknown> = {}): ExistingModel {
  return {
    name: "Kimi K3",
    reasoning: true,
    tool_call: true,
    cost: { input: 0.1, output: 0.1, cache_read: 0.01, cache_write: 0.1 },
    limit: { context: 262_144, output: 32_768 },
    modalities: { input: ["text"], output: ["text"] },
    ...overrides,
  } as ExistingModel;
}

const context = (entries: Record<string, ExistingModel>, write?: unknown) => ({
  existing: (id: string) => entries[id],
  authored: (id: string) => entries[id],
  v2: () => ({ cost: { text: { input: { price: 0.1, cache: { read: 0.01, write } }, output: { price: 0.1 } } } }),
});

test("prices at the lowest group multiplier and keeps authored fields", () => {
  const [model] = parseOpenLuxModels(source());
  expect(buildOpenLuxModel(model!, authored())).toMatchObject({
    reasoning: true,
    limit: { context: 262_144, output: 32_768 },
    cost: { input: 0.9, output: 4.5, cache_read: 0.09, cache_write: 0.9 },
  });
});

test("doesn't add cache prices the file doesn't already have", () => {
  const [model] = parseOpenLuxModels(source());
  expect(buildOpenLuxModel(model!, authored({ cost: { input: 1, output: 1 } })).cost).toMatchObject({
    input: 0.9,
    cache_read: undefined,
    cache_write: undefined,
  });
});

test("bills cached input at the input price when the list has no cache ratio", () => {
  const [model] = parseOpenLuxModels(source({ cache_ratio: null }));
  expect(buildOpenLuxModel(model!, authored()).cost).toMatchObject({ input: 0.9, cache_read: 0.9 });
});

test("updates each cache write TTL the file prices", () => {
  const [model] = parseOpenLuxModels(source());
  const entries = { "kimi-k3": authored() };
  expect(openlux.translateModel(model!, context(entries, { "5m": 1, "1h": 2 }))?.v2Set).toEqual({
    "cost.text.input.cache.write": { "5m": 0.9, "1h": 1.8 },
  });
  expect(openlux.translateModel(model!, context(entries))?.v2Set).toBeUndefined();
});

test("only syncs per-token models that already have a file, and removes retired ones", () => {
  const models = parseOpenLuxModels(source());
  const entries = { "kimi-k3": authored() };
  expect(openlux.skipCreates).toBe(true);
  expect(openlux.deleteMissing).toBe(false);
  expect(openlux.translateModel(models[0]!, context({}))).toBeUndefined();
  expect(openlux.translateModel(models[0]!, context(entries))?.id).toBe("kimi-k3");
  const [perCall] = parseOpenLuxModels(source({ quota_type: 1 }));
  expect(openlux.sourceID(perCall!)).toBeUndefined();
  const [ungrouped] = parseOpenLuxModels(source({ enable_groups: ["unknown"] }));
  expect(openlux.sourceID(ungrouped!)).toBeUndefined();
  expect(openlux.retiredIDs(models)).toEqual(["kimi-k2"]);
});
