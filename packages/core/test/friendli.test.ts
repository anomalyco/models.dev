import { expect, test } from "bun:test";

import type { ExistingModel } from "../src/sync/index.js";
import { exactInputTypes } from "../src/sync/mime.js";
import { friendli, FriendliModel } from "../src/sync/providers/friendli.js";

const model = FriendliModel.parse({
  id: "example/model",
  name: "Example Model",
  created: 1_775_088_000,
  context_length: 128_000,
  max_completion_tokens: 128_000,
  functionality: {
    tool_call: true,
    structured_output: true,
  },
  pricing: {
    input: "0.000001",
    output: "0.000002",
  },
});

test("tracks active Friendli models missing lab metadata", () => {
  expect(friendli.missingModelID(model)).toBe(model.id);
});

test("rejects an empty Friendli catalog", () => {
  expect(() => friendli.parseModels({ data: [] })).toThrow("empty model catalog");
});

test("skips a factored model when its lab metadata cannot be resolved", () => {
  expect(friendli.translateModel(model, {
    existing: () => ({ base_model: "example/missing" }),
    authored: () => ({ base_model: "example/missing" }),
  })).toBeUndefined();
});

test("does not track deprecated Friendli models as missing", () => {
  expect(friendli.missingModelID({
    ...model,
    deprecation_date: "2000-01-01T00:00:00Z",
  })).toBeUndefined();
});

const glm = FriendliModel.parse({
  id: "zai-org/GLM-5.4",
  name: "zai-org/GLM-5.4",
  created: 1_796_146_664,
  context_length: 1_048_576,
  max_completion_tokens: 1_048_576,
  functionality: { tool_call: true, structured_output: true },
  pricing: { input: "0.0000014", output: "0.0000044", input_cache_read: "0.00000026" },
  reasoning: true,
  reasoning_options: [{ type: "budget_tokens", min: -1, max: 1_048_576 }],
  input_modalities: ["text", "image", "video"],
  output_modalities: ["text"],
  interleaved: "reasoning_content",
});

test("writes Friendli's documented image types and the lab's video types for generic kinds", () => {
  const translated = friendli.translateModel(glm, { existing: () => undefined, authored: () => undefined });
  const input = (translated as { v2Set: Record<string, (values: string[]) => string[]> }).v2Set["modalities.input"]!;
  expect(input(["text", "image", "video"])).toEqual([
    "text", "image/jpeg", "image/png", "image/avif", "video/mp4", "video/x-matroska", "video/quicktime",
  ]);
  // Exact types already in the file are kept.
  expect(input(["text", "image/png"])).toEqual(["text", "image/png"]);
});

test("keeps a hand-authored effort the catalog doesn't list, next to the catalog's budget", () => {
  const created = friendli.translateModel(glm, { existing: () => undefined, authored: () => undefined });
  expect(created?.model.reasoning_options).toEqual([{ type: "budget_tokens" }]);

  const existing: ExistingModel = {
    base_model: "zhipuai/glm-5.4",
    reasoning_options: [{ type: "effort", values: ["low", "high", "max"] }, { type: "budget_tokens" }],
  };
  const kept = friendli.translateModel(glm, { existing: () => existing, authored: () => existing });
  expect(kept?.model.reasoning_options).toEqual([{ type: "effort", values: ["low", "high", "max"] }, { type: "budget_tokens" }]);
  expect(kept?.header).toContain('# Effort: reasoning_effort = "low" | "high" | "max"');

  // A control the catalog does list replaces the file's.
  const listed = friendli.translateModel({ ...glm, reasoning_options: [{ type: "effort", values: ["high", "low"] }] }, {
    existing: () => existing,
    authored: () => existing,
  });
  expect(listed?.model.reasoning_options).toEqual([{ type: "effort", values: ["low", "high"] }, { type: "budget_tokens" }]);
});

test("exactInputTypes leaves a kind neither the host nor the lab spells out generic", () => {
  expect(exactInputTypes(undefined)(["text", "image"])).toEqual(["text", "image"]);
  expect(exactInputTypes("zhipuai/glm-5.4")(["text", "image", "audio"])).toEqual(["text", "image/jpeg", "image/png", "audio"]);
});
