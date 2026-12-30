import { expect, test } from "bun:test";

import { syncProviderMatrix, type ExistingModel } from "../src/sync/index.js";
import {
  buildLinkrraAiModel,
  fetchLinkrraAiModels,
  linkrraAi,
  linkrraAiOutputLimit,
  parseLinkrraAiModels,
  type LinkrraAiModel,
} from "../src/sync/providers/linkrra-ai.js";

// https://ai.linkrra.com/v1/models as served on 2026-12-14 (23:26 UTC).
const fixture = await Bun.file(new URL("./fixtures/linkrra-ai-models.json", import.meta.url)).json();
const rows = parseLinkrraAiModels(fixture);
const row = (id: string) => rows.find((model) => model.id === id)!;

function context(entries: Record<string, ExistingModel>) {
  return { existing: (id: string) => entries[id], authored: (id: string) => entries[id] };
}

// A full definition rather than a base_model overlay, so these assert the mapping
// itself instead of how factorBaseModel diffs against a lab file.
function authored(overrides: Record<string, unknown> = {}): ExistingModel {
  return {
    name: "gpt-oss-20b",
    reasoning: true,
    tool_call: true,
    structured_output: true,
    open_weights: true,
    cost: { input: 1, output: 2, cache_read: 0.5 },
    limit: { context: 1_000, output: 1_000 },
    modalities: { input: ["text"], output: ["text"] },
    ...overrides,
  } as ExistingModel;
}

test("is registered for scheduled sync", () => {
  expect(syncProviderMatrix().include.some((entry) => entry.provider === linkrraAi.id)).toBe(true);
});

test("parses the live feed", () => {
  expect(rows).toHaveLength(16);
});

test("refuses duplicate IDs and truncated lists", () => {
  const data = (fixture as { data: Array<{ id: string }> }).data;
  const gptOss = data.find((model) => model.id === "gpt-oss-20b")!;
  expect(() => parseLinkrraAiModels({ data: [...data, gptOss] })).toThrow("lists gpt-oss-20b twice");
  expect(() => parseLinkrraAiModels({ data: data.slice(0, 3) })).toThrow("refusing to treat it as complete");
});

test("takes list prices, the cached price, the context and the served max_tokens from the feed", () => {
  expect(linkrraAiOutputLimit(row("gpt-oss-20b"))).toBe(131_072);
  expect(buildLinkrraAiModel(row("gpt-oss-20b"), authored())).toMatchObject({
    reasoning: true,
    structured_output: true,
    cost: { input: 0.017, output: 0.085, cache_read: 0.008 },
    limit: { context: 131_072, output: 131_072 },
  });
});

test("keeps the file's output limit when the row states none, capped at the context", () => {
  const brokered = row("deepseek/deepseek-v4-pro");
  expect(linkrraAiOutputLimit(brokered)).toBeUndefined();
  expect(buildLinkrraAiModel(brokered, authored({ limit: { context: 1, output: 393_216 } })).limit)
    .toMatchObject({ context: 1_048_576, output: 393_216 });
  const small = { ...brokered, context_length: 8_192 };
  expect(buildLinkrraAiModel(small, authored({ limit: { context: 1, output: 393_216 } })).limit)
    .toMatchObject({ context: 8_192, output: 8_192 });
});

test("publishes no cache read price when the feed has none or it equals the list price", () => {
  const gemma = buildLinkrraAiModel(row("gemma-4-26b-a4b-it"), authored());
  expect(gemma.cost).toMatchObject({ input: 0.04, output: 0.21, cache_read: undefined });
  const base = row("gpt-oss-20b");
  const flat = { ...base, pricing: { ...base.pricing!, cached_prompt_per_million: 0.017 } };
  expect(buildLinkrraAiModel(flat, authored()).cost).toMatchObject({ cache_read: undefined });
});

test("fails on a chat row without a price or context", () => {
  const model: LinkrraAiModel = { ...row("gpt-oss-20b"), context_length: null };
  expect(() => buildLinkrraAiModel(model, authored())).toThrow("missing a price or context length");
});

test("accepts a null output price on the embedding row, and refuses one on a chat row", () => {
  const nullOutput = (id: string) => ({
    data: (fixture as { data: LinkrraAiModel[] }).data.map((model) =>
      model.id === id ? { ...model, pricing: { ...model.pricing!, completion_per_million: null } } : model),
  });
  expect(parseLinkrraAiModels(nullOutput("qwen3-embedding-0.6b"))).toHaveLength(16);
  const chat = parseLinkrraAiModels(nullOutput("gpt-oss-20b")).find((model) => model.id === "gpt-oss-20b")!;
  expect(() => buildLinkrraAiModel(chat, authored())).toThrow("missing a price or context length");
});

test("skips the embedding row silently", () => {
  const embedding = row("qwen3-embedding-0.6b");
  expect(linkrraAi.sourceID(embedding)).toBeUndefined();
  expect(linkrraAi.translateModel(embedding, context({ [embedding.id]: authored() }))).toBeUndefined();
});

test("does not create files for listed models it has no file for", () => {
  for (const id of ["qwen/qwen3-vl-30b-a3b-instruct", "qwen/qwen4-35b-a3b"]) {
    expect(linkrraAi.translateModel(row(id), context({}))).toBeUndefined();
    expect(linkrraAi.sourceID(row(id))).toBe(id);
  }
});

test("fails on an error response", async () => {
  const fetcher = (async () => new Response("down", { status: 503, statusText: "Service Unavailable" })) as unknown as typeof fetch;
  await expect(fetchLinkrraAiModels(fetcher)).rejects.toThrow("503");
});
