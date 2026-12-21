import { expect, test } from "bun:test";

import type { ExistingModel } from "../src/sync/index.js";
import { buildNebiusModel, nebius, type NebiusFlavor } from "../src/sync/providers/nebius.js";

const flavor = (overrides: Partial<NebiusFlavor> = {}): NebiusFlavor => ({
  model_id: "moonshotai/Kimi-K3",
  input_price_per_million_tokens: 3,
  input_cached_price_per_million_tokens: 0.3,
  output_price_per_million_tokens: 15,
  ...overrides,
});
const authored = { base_model: "moonshotai/kimi-k3", limit: { context: 1_024_000, output: 8_000 }, cost: { input: 2, output: 10 } } as unknown as ExistingModel;

function translate(row: NebiusFlavor, resolved: ExistingModel = authored, api: Record<string, unknown> = {}) {
  return nebius.translateModel(row, {
    authored: () => authored,
    existing: () => resolved,
    v2: () => ({ api }),
  });
}

test("Nebius groups capability and context differences without changing anything except prices", () => {
  const row = flavor({
    model_type: "image2text",
    use_cases: ["image", "function_calling", "reasoning", "responses_api"],
    max_model_len: 1_048_576,
  });
  const result = translate(row);
  expect(result?.notices).toHaveLength(1);
  expect(result?.notices[0]).toContain("image input, tool calling, reasoning, Responses API");
  expect(result?.notices[0]).toContain("1048576 in the catalog and 1024000 on models.dev");
  expect(result?.model).toEqual(buildNebiusModel(row, authored));
});

test("Nebius counts inherited capabilities, uses v2 for Responses and leaves output limits alone", () => {
  const row = flavor({
    use_cases: ["image", "video", "function_calling", "reasoning", "responses_api"],
    max_model_len: 1_024_000,
  });
  const resolved: ExistingModel = {
    ...authored, tool_call: true, reasoning: true,
    modalities: { input: ["text", "image", "video"], output: ["text"] },
  };
  const result = translate(row, resolved, { responses: {} });
  expect(result?.notices).toEqual([]);
  expect(result?.model).not.toHaveProperty("tool_call");
  expect(result?.model).not.toHaveProperty("modalities");
  expect(translate(row, resolved)?.notices[0]).toContain("Responses API");
});

test("Nebius separates conflicting tags from missing media inputs", () => {
  const tags = ["image", "video"];
  const conflict = translate(flavor({ model_type: "text2text", use_cases: tags }));
  expect(conflict?.notices[0]).toContain("Verify image and video tags against model_type=text2text");
  expect(translate(flavor({ model_type: "image2text" }))?.notices[0]).toContain("image input");
  expect(translate(flavor({ use_cases: tags }))?.notices[0]).toContain("image input, video input");
});

test("Nebius does not infer removals, structured outputs or token caps from incomplete metadata", () => {
  const row = flavor({ use_cases: ["json_mode"], context_window_k: 1048 });
  expect(translate(row, { ...authored, reasoning: true, tool_call: true })?.notices).toEqual([]);
  expect(translate(flavor({ max_model_len: 8192 }))?.notices[0]).toContain("Context is 8192");
});

test("Nebius still updates prices when optional metadata is malformed", () => {
  const row = flavor({ use_cases: "image", model_type: {}, max_model_len: -1 });
  expect(translate(row)?.notices).toEqual([]);
  expect(translate(row)?.model.cost).toMatchObject({ input: 3, output: 15 });
});

test("Nebius updates token prices and keeps limits", () => {
  const built = buildNebiusModel(flavor(), authored) as unknown as ExistingModel;
  expect(built.cost).toEqual({ input: 3, output: 15, cache_read: 0.3 });
  expect(built.limit).toEqual({ context: 1_024_000, output: 8_000 });
});

test("Nebius skips deprecated rows and models with no local file", () => {
  const context = { authored: (id: string) => (id === "moonshotai/Kimi-K3" ? authored : undefined) } as never;
  expect(nebius.translateModel(flavor({ deprecated: true }), context)).toBeUndefined();
  expect(nebius.translateModel(flavor({ model_id: "new/model" }), context)).toBeUndefined();
  expect(nebius.translateModel(flavor(), context)).toMatchObject({ id: "moonshotai/Kimi-K3" });
});

test("Nebius refuses an empty catalog", () => {
  expect(() => nebius.parseModels([])).toThrow();
});
