import { expect, test } from "bun:test";

import type { ExistingModel } from "../src/sync/index.js";
import { buildSidehopModel, sidehop, SidehopResponse, type SidehopModel } from "../src/sync/providers/sidehop.js";

function sidehopModel(overrides: Partial<SidehopModel> = {}): SidehopModel {
  return {
    id: "kimi-k3",
    context_length: 1_048_576,
    pricing: { input: 1.15, output: 6.01, unit: "USD per 1M tokens" },
    ...overrides,
  };
}

function authored(overrides: Record<string, unknown> = {}): ExistingModel {
  return {
    base_model: "moonshotai/kimi-k3",
    reasoning_options: [{ type: "effort", values: ["none", "low", "high", "max"] }],
    cost: { input: 1, output: 4.5 },
    ...overrides,
  } as ExistingModel;
}

test("takes prices from the endpoint and keeps hand-authored fields", () => {
  const built = buildSidehopModel(sidehopModel(), authored());

  expect(built).toMatchObject({
    base_model: "moonshotai/kimi-k3",
    reasoning_options: [{ type: "effort", values: ["none", "low", "high", "max"] }],
    cost: { input: 1.15, output: 6.01 },
  });
});

test("does not write a context window the base model already states", () => {
  const resolved = authored({ limit: { context: 1_048_576, output: 1_048_576 } });

  expect(buildSidehopModel(sidehopModel(), authored(), resolved).limit).toBeUndefined();
});

test("overrides a context window that differs and keeps the authored output limit", () => {
  const file = authored({ limit: { output: 262_144 } });
  const resolved = authored({ limit: { context: 1_048_576, output: 262_144 } });
  const built = buildSidehopModel(sidehopModel({ context_length: 1_000_000 }), file, resolved);

  expect(built.limit).toEqual({ context: 1_000_000, output: 262_144 });
});

test("skips models the catalog does not carry", () => {
  const none = { existing: () => undefined, authored: () => undefined };

  expect(sidehop.translateModel(sidehopModel(), none)).toBeUndefined();
});

test("rejects an empty list and unknown price units", () => {
  const cents = { ...sidehopModel(), pricing: { input: 115, output: 601, unit: "cents per 1M tokens" } };

  expect(() => SidehopResponse.parse({ object: "list", data: [] })).toThrow();
  expect(() => SidehopResponse.parse({ object: "list", data: [cents] })).toThrow();
});
