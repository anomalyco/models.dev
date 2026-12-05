import { expect, test } from "bun:test";

import { groups, providers, type ExistingModel, type SyncProvider } from "../src/sync/index.js";
import {
  buildCommentLLMModel,
  commentllm,
  fetchCommentLLMModels,
  type CommentLLMModel,
} from "../src/sync/providers/commentllm.js";

// One row of GET https://commentllm.com/api/models (2026-12-03).
const ROW: CommentLLMModel = {
  id: "glm-5.3-abliterated",
  name: "GLM 5.3 Abliterated",
  context_window: 1_048_576,
  max_output: 32_768,
  modalities: ["text"],
  input_micro_per_mtok: 1_250_000,
  cached_micro_per_mtok: 187_500,
  output_micro_per_mtok: 2_500_000,
  status: "ga",
};

const EXISTING = {
  base_model: "zhipuai/glm-5.3",
  name: "GLM-5.3 Abliterated",
  reasoning: true,
  reasoning_options: [{ type: "effort", values: ["low", "high", "max"] }],
  structured_output: true,
  cost: { input: 1, output: 2, cache_read: 0.15 },
  limit: { context: 1_000_000, output: 16_384 },
  modalities: { input: ["text"], output: ["text"] },
} as ExistingModel;

function context(entries: Record<string, ExistingModel>) {
  return { existing: (id: string) => entries[id], authored: (id: string) => entries[id] };
}

test("is registered and only updates files that exist", () => {
  expect((providers as Record<string, unknown>).commentllm).toBe(commentllm);
  expect(groups.direct).toContain("commentllm");
  expect(commentllm.skipCreates).toBe(true);
  expect((commentllm as SyncProvider<CommentLLMModel>).deleteMissing).toBeUndefined();
  expect(commentllm.translateModel(ROW, context({}))).toBeUndefined();
  expect(commentllm.skippedNotice([])).toEqual([]);
});

test("takes prices and limits from the catalog and keeps authored fields", () => {
  expect(buildCommentLLMModel(ROW, EXISTING)).toMatchObject({
    base_model: "zhipuai/glm-5.3",
    name: "GLM-5.3 Abliterated",
    reasoning_options: [{ type: "effort", values: ["low", "high", "max"] }],
    structured_output: true,
    cost: { input: 1.25, output: 2.5, cache_read: 0.1875 },
    limit: { context: 1_048_576, output: 32_768 },
  });
});

test("rejects an empty list and malformed prices", () => {
  expect(commentllm.parseModels([ROW])).toHaveLength(1);
  expect(() => commentllm.parseModels([])).toThrow();
  expect(() => commentllm.parseModels([{ ...ROW, input_micro_per_mtok: -1 }])).toThrow();
  expect(() => commentllm.parseModels([{ ...ROW, output_micro_per_mtok: "2500000" }])).toThrow();
});

test("fails when the catalog request fails", async () => {
  const fetcher = (async () => new Response("down", { status: 503 })) as unknown as typeof fetch;
  await expect(fetchCommentLLMModels(fetcher)).rejects.toThrow("503");
});
