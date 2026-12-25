import { expect, test } from "bun:test";

import type { ExistingModel } from "../src/sync/index.js";
import {
  buildSynapEmbeddingModel,
  buildSynapModel,
  fetchSynapModels,
  parseSynapModels,
  synap,
  synapBatch,
  type SynapModel,
} from "../src/sync/providers/synap.js";

// https://synap402.com/v1/models as served on 2026-12-09, trimmed to the fields the sync reads.
const fixture = await Bun.file(new URL("./fixtures/synap-models.json", import.meta.url)).json();
const rows = parseSynapModels(fixture);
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

test("parses the live feed", () => {
  expect(rows).toHaveLength(21);
});

test("refuses duplicate IDs and truncated lists", () => {
  const data = (fixture as { data: unknown[] }).data;
  expect(() => parseSynapModels({ data: [...data, data[6]] })).toThrow("lists gpt-oss-20b twice");
  expect(() => parseSynapModels({ data: data.slice(0, 6) })).toThrow("refusing to treat it as complete");
});

test("takes list prices, the cached price and the served limits from the feed", () => {
  expect(buildSynapModel(row("gpt-oss-20b"), authored())).toMatchObject({
    reasoning: true,
    structured_output: true,
    cost: { input: 0.017, output: 0.085, cache_read: 0.008 },
    limit: { context: 131_072, output: 131_072 },
  });
});

test("publishes no cache read price when the cached price is the list price", () => {
  const built = buildSynapModel(row("huihui-ai/qwen3.8-27b-abliterated"), authored());
  expect(built.cost).toMatchObject({ input: 0.14, output: 2.15, cache_read: undefined });
});

test("caps the output limit at the context", () => {
  const model = { ...row("gpt-oss-20b"), top_provider: { context_length: 8_192, max_completion_tokens: 16_384 } };
  expect(buildSynapModel(model, authored()).limit).toMatchObject({ context: 8_192, output: 8_192 });
});

test("fails on a chat row without a price or limit", () => {
  const model = { ...row("gpt-oss-20b"), top_provider: { context_length: null, max_completion_tokens: null } };
  expect(() => buildSynapModel(model, authored())).toThrow("missing a price or limit");
});

test("derives the batch factor from the batch prices, leaving cache reads alone", () => {
  expect(synapBatch(row("gpt-oss-20b"))).toEqual({ factor: { text: { input: { price: 0.5 }, output: 0.5 } } });
  // 0.040634 / 0.081267 rounds to 0.5 at 6 decimals.
  expect(synapBatch(row("qwen/qwen3-30b-a3b-instruct-2507"))).toEqual({ factor: { text: { input: { price: 0.5 }, output: 0.5 } } });
});

test("drops the batch multiplier when a row is not batch-eligible", () => {
  expect(synapBatch(row("deepseek/deepseek-v4-pro"))).toEqual({ factor: undefined });
  const model = { ...row("gpt-oss-20b"), batch: { eligible: false } };
  expect(synapBatch(model)).toEqual({ factor: undefined });
});

test("reports batch prices no ratio reproduces", () => {
  const base = row("gpt-oss-20b");
  const model = { ...base, pricing: { ...base.pricing!, batch_prompt_per_million: 0.02 } };
  expect(synapBatch(model)).toHaveProperty("reason");
});

test("skips routers and aliases silently", () => {
  for (const id of ["synap-v1", "synap-v1-pro", "team-planner", "team-worker"]) {
    expect(synap.sourceID(row(id))).toBeUndefined();
    expect(synap.translateModel(row(id), context({ [id]: authored() }))).toBeUndefined();
  }
});

test("removes rows the feed marks not ready, and keeps rows that carry no readiness flag", () => {
  const notReady = row("gemma-4-26b-a4b-it");
  expect(synap.translateModel(notReady, context({ [notReady.id]: authored() }))).toBeUndefined();
  const unflagged: SynapModel = row("deepseek/deepseek-v4-pro");
  expect(unflagged.is_ready).toBeUndefined();
  expect(synap.translateModel(unflagged, context({ [unflagged.id]: authored() }))?.id).toBe(unflagged.id);
});

test("does not create files for served models it has no file for", () => {
  expect(synap.translateModel(row("z-ai/glm-5.3-flash"), context({}))).toBeUndefined();
  expect(synap.sourceID(row("z-ai/glm-5.3-flash"))).toBe("z-ai/glm-5.3-flash");
});

test("fails on an error response", async () => {
  const fetcher = (async () => new Response("down", { status: 503, statusText: "Service Unavailable" })) as unknown as typeof fetch;
  await expect(fetchSynapModels(fetcher)).rejects.toThrow("503");
});

test("syncs the embedding model's input price and keeps its limits", () => {
  const embedding = row("qwen3-embedding-0.6b");
  expect(synap.sourceID(embedding)).toBe("qwen3-embedding-0.6b");
  const built = buildSynapEmbeddingModel(embedding, authored({ limit: { context: 32_768, output: 0 } }));
  expect(built.cost).toMatchObject({ input: 0.009, output: 0, cache_read: undefined });
  expect(built.limit).toEqual({ context: 32_768, output: 0 });
  expect(synap.translateModel(embedding, context({ [embedding.id]: authored() }))?.id).toBe(embedding.id);
});

test("accepts the input-only embedding row's null output price without rejecting the feed", () => {
  const current = structuredClone(fixture) as { data: Array<Record<string, any>> };
  const embedding = current.data.find((model) => model.id === "qwen3-embedding-0.6b")!;
  embedding.pricing.completion_per_million = null;
  const parsed = parseSynapModels(current).find((model) => model.id === embedding.id)!;
  expect(buildSynapEmbeddingModel(parsed, authored()).cost).toMatchObject({ input: 0.009, output: 0 });
});

test("a null chat output price is unknown, never a free output price", () => {
  const base = row("gpt-oss-20b");
  const model = { ...base, pricing: { ...base.pricing!, completion_per_million: null } };
  expect(() => buildSynapModel(model, authored())).toThrow("missing a price or limit");
  expect(synapBatch(model)).toHaveProperty("reason");
});

test("an input-only embedding batch never invents a billed output multiplier", () => {
  const base = row("qwen3-embedding-0.6b");
  const model = { ...base, batch: { eligible: true }, pricing: {
    ...base.pricing!, completion_per_million: null,
    batch_prompt_per_million: 0.0045, batch_completion_per_million: 0.0045,
  } };
  expect(synapBatch(model)).toEqual({ factor: { text: { input: { price: 0.5 } } } });
});
