import { expect, test } from "bun:test";

import type { ExistingModel } from "../src/sync/index.js";
import {
  buildCoralBricksModel,
  coralbricks,
  CoralBricksResponse,
  crossChecked,
  fetchCoralBricksModels,
  type CoralBricksModel,
} from "../src/sync/providers/coralbricks.js";

function context(entries: Record<string, ExistingModel>) {
  return { existing: (id: string) => entries[id], authored: (id: string) => entries[id] };
}

function source(overrides: Partial<CoralBricksModel> = {}): CoralBricksModel {
  return {
    id: "coralbricks/amazon-ergo-1.0-value",
    type: "chat",
    context_length: 1_048_576,
    max_output_tokens: 131_072,
    pricing: {
      currency: "USD",
      unit: "per_1m_tokens",
      input: "0.30",
      output: "0.90",
      cached_input: "0.009",
      cache_write: "0.00",
    },
    lifecycle: { status: "active" },
    ...overrides,
  } as CoralBricksModel;
}

// A full definition rather than a base_model overlay, so these assert the
// mapping itself instead of how factorBaseModel diffs against a lab file.
function authored(overrides: Record<string, unknown> = {}): ExistingModel {
  return {
    name: "Ergo 1.0",
    reasoning: true,
    reasoning_options: [{ type: "effort", values: ["none", "high"] }],
    tool_call: true,
    structured_output: true,
    cost: { input: 0.6, output: 1.8, cache_read: 0.018, cache_write: 0.6 },
    limit: { context: 1_000_000, output: 32_768 },
    modalities: { input: ["text"], output: ["text"] },
    ...overrides,
  } as ExistingModel;
}

test("takes prices and limits from the list, keeping authored reasoning", () => {
  expect(buildCoralBricksModel(source(), authored())).toMatchObject({
    reasoning_options: [{ type: "effort", values: ["none", "high"] }],
    cost: { input: 0.3, output: 0.9, cache_read: 0.009, cache_write: 0.3 },
    limit: { context: 1_048_576, output: 131_072 },
  });
});

test("cache write is the input price plus the listed surcharge", () => {
  const model = source({ pricing: { ...source().pricing, cache_write: "0.08" } });
  expect(buildCoralBricksModel(model, authored()).cost).toMatchObject({ input: 0.3, cache_write: 0.38 });
});

test("drops the cache read price when the list has none", () => {
  const { cached_input: _, ...pricing } = source().pricing;
  const cost = buildCoralBricksModel(source({ pricing } as Partial<CoralBricksModel>), authored()).cost;
  expect(cost?.cache_read).toBeUndefined();
  // The row still lists a write surcharge, so the write price stays.
  expect(cost?.cache_write).toBe(0.3);
});

test("publishes no cache prices for a row with no cache pricing", () => {
  const { cached_input: _, cache_write: __, ...pricing } = source().pricing;
  const cost = buildCoralBricksModel(source({ pricing } as Partial<CoralBricksModel>), authored()).cost;
  expect(cost).toMatchObject({ input: 0.3, output: 0.9 });
  expect(cost?.cache_read).toBeUndefined();
  expect(cost?.cache_write).toBeUndefined();
});

test("a deprecated model is marked deprecated; an active one keeps its status", () => {
  expect(buildCoralBricksModel(source({ lifecycle: { status: "deprecated" } }), authored()).status).toBe("deprecated");
  expect(buildCoralBricksModel(source(), authored({ status: "beta" })).status).toBe("beta");
});

test("maps the prefixed ID onto the local file", () => {
  const result = coralbricks.translateModel(source(), context({ "amazon-ergo-1.0-value": authored() }) as any);
  expect(result?.id).toBe("amazon-ergo-1.0-value");
});

test("a new ID is not created and is reported as missing", () => {
  expect(coralbricks.translateModel(source({ id: "coralbricks/new-model" }), context({}) as any)).toBeUndefined();
  expect(coralbricks.sourceID(source({ id: "coralbricks/new-model" }))).toBe("new-model");
});

test("a retired model is dropped silently so its file is removed", () => {
  const retired = source({ lifecycle: { status: "retired" } });
  expect(coralbricks.translateModel(retired, context({ "amazon-ergo-1.0-value": authored() }) as any)).toBeUndefined();
  expect(coralbricks.sourceID(retired)).toBeUndefined();
});

test("rejects an empty list, duplicate IDs and unprefixed IDs before any write", () => {
  expect(() => CoralBricksResponse.parse({ data: [] })).toThrow();
  expect(() => CoralBricksResponse.parse({ data: [source(), source()] })).toThrow("duplicate");
  expect(() => CoralBricksResponse.parse({ data: [source({ id: "amazon-ergo-1.0-value" })] })).toThrow();
});

test("fails on a non-OK response", async () => {
  const fetcher = (async () => new Response("nope", { status: 503, statusText: "Service Unavailable" })) as unknown as typeof fetch;
  await expect(fetchCoralBricksModels(fetcher)).rejects.toThrow("503");
});

const chat = (slug: string) => ({ slug, type: "chat" });

test("syncs only when the website catalog names the same models", () => {
  const list = { data: [source(), source({ id: "coralbricks/amazon-ergo-1.0" })] };
  const catalog = { models: [chat("amazon-ergo-1.0-value"), chat("amazon-ergo-1.0")] };
  expect(crossChecked({ list, catalog }).map((model) => model.id)).toEqual([
    "coralbricks/amazon-ergo-1.0-value",
    "coralbricks/amazon-ergo-1.0",
  ]);
});

test("a truncated list cannot delete files: disagreement fails before any write", () => {
  const catalog = { models: [chat("amazon-ergo-1.0-value"), chat("amazon-ergo-1.0")] };
  expect(() => crossChecked({ list: { data: [source()] }, catalog })).toThrow(
    "only in the website catalog: amazon-ergo-1.0",
  );
  const list = { data: [source(), source({ id: "coralbricks/amazon-ergo-1.0" })] };
  expect(() => crossChecked({ list, catalog: { models: [chat("amazon-ergo-1.0-value")] } })).toThrow(
    "only in /v1/models: amazon-ergo-1.0",
  );
});

test("a website row that is not a chat model does not block the sync", () => {
  const list = { data: [source(), source({ id: "coralbricks/amazon-ergo-1.0" })] };
  const catalog = {
    models: [chat("amazon-ergo-1.0-value"), chat("amazon-ergo-1.0"), { slug: "qwen3-tts", type: "speech" }],
  };
  expect(crossChecked({ list, catalog }).map((model) => model.id)).toEqual([
    "coralbricks/amazon-ergo-1.0-value",
    "coralbricks/amazon-ergo-1.0",
  ]);
});

test("a chat model missing from /v1/models still blocks writes when the website has other kinds", () => {
  const catalog = {
    models: [chat("amazon-ergo-1.0-value"), chat("amazon-ergo-1.0"), { slug: "qwen3-tts", type: "speech" }],
  };
  expect(() => crossChecked({ list: { data: [source()] }, catalog })).toThrow(
    "only in the website catalog: amazon-ergo-1.0",
  );
});

test("a website row without a type fails before any write instead of being guessed", () => {
  const list = { data: [source()] };
  expect(() => crossChecked({ list, catalog: { models: [{ slug: "amazon-ergo-1.0-value" }] } })).toThrow();
});
