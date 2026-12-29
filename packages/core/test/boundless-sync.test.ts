import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { ExistingModel } from "../src/sync/index.js";
import { boundless, buildBoundlessModel, listed, type BoundlessModel } from "../src/sync/providers/boundless.js";

const row = (overrides: Partial<BoundlessModel> = {}): BoundlessModel => ({
  id: "deepseek/deepseek-v4.1-flash-1017",
  contextTokens: 1_048_576,
  inputPerMillionTokens: 0.24,
  cachedInputPerMillionTokens: 0.0048,
  outputPerMillionTokens: 0.96,
  serving: true,
  supports: ["text", "reasoning", "tool-use"],
  ...overrides,
});
const authored = {
  base_model: "deepseek/deepseek-v4.1-flash-1017",
  limit: { context: 1_000_000, output: 384_000 },
  cost: { input: 0.2, output: 1, cache_read: 0.01 },
} as unknown as ExistingModel;
const lookup = (id: string) => (id === "deepseek/deepseek-v4.1-flash-1017" ? authored : undefined);
const context = { authored: lookup, existing: lookup } as never;

test("Boundless updates token prices and the context window, and keeps the output limit", () => {
  const built = buildBoundlessModel(row(), authored) as unknown as ExistingModel;
  expect(built.cost).toEqual({ input: 0.24, output: 0.96, cache_read: 0.0048 });
  expect(built.limit).toEqual({ context: 1_048_576, output: 384_000 });
});

test("Boundless does not restate a context window the base model already gives", () => {
  const inherited = { base_model: "anthropic/claude-opus-5-5", cost: { input: 4, output: 20 } } as unknown as ExistingModel;
  const built = buildBoundlessModel(row({ contextTokens: 1_000_000 }), inherited, 1_000_000, {}) as unknown as ExistingModel;
  expect(built.limit).toBeUndefined();
});

test("Boundless drops a context window the file restates from its base model", () => {
  const restated = { base_model: "moonshotai/kimi-k3.1-pro", cost: { input: 3, output: 12 }, limit: { context: 1_048_576 } } as unknown as ExistingModel;
  const built = buildBoundlessModel(row(), restated, 1_048_576, { context: 1_048_576 }) as unknown as ExistingModel;
  expect(built.limit).toBeUndefined();
});

test("Boundless keeps the authored cache price when the catalog has none", () => {
  const built = buildBoundlessModel(row({ cachedInputPerMillionTokens: null }), authored) as unknown as ExistingModel;
  expect(built.cost).toEqual({ input: 0.24, output: 0.96, cache_read: 0.01 });
});

test("Boundless drops retired, unserved, unpriced and tool-less rows, and models with no local file", () => {
  expect(boundless.translateModel(row({ retiresAt: "2026-11-26T23:59:00Z" }), context)).toBeUndefined();
  expect(boundless.translateModel(row({ serving: false }), context)).toBeUndefined();
  expect(boundless.translateModel(row({ inputPerMillionTokens: null }), context)).toBeUndefined();
  expect(boundless.translateModel(row({ supports: ["text"] }), context)).toBeUndefined();
  expect(boundless.translateModel(row({ id: "new/model" }), context)).toBeUndefined();
  expect(boundless.translateModel(row(), context)).toMatchObject({ id: "deepseek/deepseek-v4.1-flash-1017" });
});

test("Boundless keeps a model until its retirement time, marked deprecated", () => {
  const retiresAt = "2026-11-26T23:59:00Z";
  const cutoff = Date.parse(retiresAt);
  expect(listed(row({ retiresAt }), cutoff - 1)).toBe(true);
  expect(listed(row({ retiresAt }), cutoff)).toBe(false);
  expect(buildBoundlessModel(row({ retiresAt }), authored)).toMatchObject({ status: "deprecated" });
  expect((buildBoundlessModel(row(), authored) as ExistingModel).status).toBeUndefined();
  expect(() => boundless.parseModels({ data: [row({ retiresAt: "soon" })] })).toThrow();
});

test("Boundless omits the lab's input limit while its window is smaller, and restores it after", () => {
  const lab = { context: 1_050_000, input: 922_000 };
  const file = { base_model: "openai/gpt-6.2-sol", base_model_omit: ["cost"], cost: { input: 2, output: 10 } } as unknown as ExistingModel;
  const small = buildBoundlessModel(row({ contextTokens: 262_144 }), file, 1_050_000, lab) as unknown as ExistingModel;
  expect(small.limit).toEqual({ context: 262_144 });
  expect(small.base_model_omit).toEqual(["cost", "limit.input"]);

  const restored = buildBoundlessModel(row({ contextTokens: 1_050_000 }), small, 262_144, lab) as unknown as ExistingModel;
  expect(restored.limit).toBeUndefined();
  expect(restored.base_model_omit).toEqual(["cost"]);

  const own = { ...file, limit: { input: 500_000 } } as unknown as ExistingModel;
  const capped = buildBoundlessModel(row({ contextTokens: 262_144 }), own, 1_050_000, lab) as unknown as ExistingModel;
  expect(capped.limit).toEqual({ context: 262_144, input: 262_144 });
  expect(capped.base_model_omit).toEqual(["cost"]);
});

test("Boundless reports only listed models that have no local file", () => {
  expect(boundless.sourceID(row({ id: "new/model" }))).toBe("new/model");
  expect(boundless.sourceID(row({ id: "old", retiresAt: "2026-11-26T23:59:00Z" }))).toBeUndefined();
});

test("Boundless refuses a catalog with nothing listed", () => {
  expect(() => boundless.parseModels({ data: [] })).toThrow();
  expect(() => boundless.parseModels({ data: [row({ serving: false })] })).toThrow();
  expect(boundless.parseModels({ data: [row()] })).toHaveLength(1);
});

test("Boundless resolves the lab file from the catalog root it is given", () => {
  const root = mkdtempSync(path.join(tmpdir(), "boundless-root-"));
  mkdirSync(path.join(root, "models", "acme"), { recursive: true });
  writeFileSync(path.join(root, "models", "acme", "model.toml"), "[limit]\ncontext = 1_048_576\n");
  const own = { base_model: "acme/model", cost: { input: 3, output: 12 }, limit: { context: 1_048_576 } } as unknown as ExistingModel;
  const result = boundless.translateModel(row(), {
    catalogRoot: root,
    existing: () => ({ limit: { context: 1_048_576 } }) as unknown as ExistingModel,
    authored: () => own,
  });
  expect((result?.model as unknown as ExistingModel).limit).toBeUndefined();
});

test("Boundless caps an inherited output limit at a smaller window, and drops the cap after", () => {
  const lab = { context: 1_048_576, output: 1_048_576 };
  const file = { base_model: "moonshotai/kimi-k3.1-pro", cost: { input: 2, output: 10 } } as unknown as ExistingModel;
  const small = buildBoundlessModel(row({ contextTokens: 262_144 }), file, 1_048_576, lab) as unknown as ExistingModel;
  expect(small.limit).toEqual({ context: 262_144, output: 262_144 });

  const restored = buildBoundlessModel(row(), small, 262_144, lab) as unknown as ExistingModel;
  expect(restored.limit).toBeUndefined();
});
