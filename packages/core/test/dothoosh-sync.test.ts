import { afterEach, expect, test } from "bun:test";

import type { ExistingModel } from "../src/sync/index.js";
import { buildDotHooshModel, dothoosh, dothooshV2Cost, parseDotHooshListings, perMillion } from "../src/sync/providers/dothoosh.js";

const gpt = {
  id: "gpt-6.2-sol",
  context_length: 1_050_000,
  top_provider: { max_completion_tokens: 128_000 },
  pricing: { prompt: "0.000002566667", completion: "0.000012833334", input_cache_read: "0.000000128336", input_cache_write: "0.000003208334", request: "0" },
  pricing_tiers: [
    { above_input_tokens: 272_000, prompt: "0.000005133335", completion: "0.000019250003", input_cache_read: "0.000000256669", input_cache_write: "0.000006416669" },
  ],
  // The listing says tools work on Chat Completions; the sync must never read it.
  capabilities: ["tools"],
  protocols: [{ protocol: "openai-chat-completions" }, { protocol: "openai-responses" }],
};

const claude = {
  id: "claude-fable-5-2",
  context_length: 1_000_000,
  top_provider: { max_completion_tokens: 128_000 },
  pricing: { prompt: "0.00001026667", completion: "0.000051333336", input_cache_read: "0.000000256669", input_cache_write: "0.000012833334", input_cache_write_1h: "0.000020533336" },
};

const kimi = { id: "kimi-k3", context_length: 1_048_576, top_provider: { max_completion_tokens: null }, pricing: { prompt: "0.000003850001", completion: "0.000019250003" } };

const deepseek = { id: "deepseek-flash", context_length: 1_048_576, top_provider: { max_completion_tokens: 393_216 }, pricing: { prompt: "0.000000385001", completion: "0.000001540002" } };

const listings = (openai: unknown[], anthropic: unknown[]) => ({ openai: { data: openai }, anthropic: { data: anthropic } });

const entry = (id: string, raw = listings([gpt, kimi, deepseek], [claude, deepseek])) => parseDotHooshListings(raw).find((item) => item.id === id)!;

afterEach(() => {
  globalThis.fetch = originalFetch;
});
const originalFetch = globalThis.fetch;

test("per-token decimals become exact per-million prices", () => {
  expect(perMillion("0.000012833334")).toBe(12.833334);
  expect(perMillion("0.000000128336")).toBe(0.128336);
  expect(perMillion("0.00000006417")).toBe(0.06417);
  expect(perMillion(undefined)).toBeUndefined();
});

test("both listings merge into one entry per model, with exclusive long-context tiers and both cache TTLs", () => {
  const entries = parseDotHooshListings(listings([gpt, kimi, deepseek], [claude, deepseek]));
  expect(entries.map((item) => item.id).sort()).toEqual(["claude-fable-5-2", "deepseek-flash", "gpt-6.2-sol", "kimi-k3"]);
  expect(entry("gpt-6.2-sol").tiers).toEqual([{ above: 272_000, input: 5.133335, output: 19.250003, cacheRead: 0.256669, cacheWrite: 6.416669 }]);
  expect(entry("claude-fable-5-2").price).toEqual({ input: 10.26667, output: 51.333336, cacheRead: 0.256669, cacheWrite: 12.833334, cacheWrite1h: 20.533336 });
  expect(entry("kimi-k3").output).toBeUndefined();
});

test("an empty, malformed or failed listing throws instead of reading as every model removed", () => {
  expect(() => parseDotHooshListings(listings([], [claude]))).toThrow(/OpenAI listing/);
  expect(() => parseDotHooshListings(listings([gpt], []))).toThrow(/Anthropic listing/);
  expect(() => parseDotHooshListings({ openai: null, anthropic: { data: [claude] } })).toThrow();
  expect(() => parseDotHooshListings(listings([{ ...gpt, pricing: { prompt: "abc", completion: "1" } }], [claude]))).toThrow();
  expect(() => parseDotHooshListings(listings([{ ...gpt, context_length: 0 }], [claude]))).toThrow();
});

test("a model on both routes with different prices fails the sync", () => {
  const other = { ...deepseek, pricing: { prompt: "0.000000385002", completion: "0.000001540002" } };
  expect(() => parseDotHooshListings(listings([gpt, deepseek], [claude, other]))).toThrow(/both routes/);
});

test("the fetch rejects on a bad status or a network error, so nothing is written", async () => {
  globalThis.fetch = (async () => new Response("down", { status: 503, statusText: "Service Unavailable" })) as unknown as typeof fetch;
  await expect(dothoosh.fetchModels()).rejects.toThrow(/503/);
  globalThis.fetch = (async () => { throw new Error("network"); }) as unknown as typeof fetch;
  await expect(dothoosh.fetchModels()).rejects.toThrow(/network/);
});

test("v2 costs carry the cache TTLs and exclusive tiers", () => {
  expect(dothooshV2Cost(entry("gpt-6.2-sol"))).toEqual({
    "cost.text.input": {
      price: 2.566667,
      cache: { read: 0.128336, write: 3.208334 },
      overrides: [{ when: { context: { gt: 272_000 } }, price: 5.133335, cache: { read: 0.256669, write: 6.416669 } }],
    },
    "cost.text.output": { price: 12.833334, overrides: [{ when: { context: { gt: 272_000 } }, price: 19.250003 }] },
  });
  expect(dothooshV2Cost(entry("claude-fable-5-2"))["cost.text.input"].cache).toEqual({ read: 0.256669, write: { "5m": 12.833334, "1h": 20.533336 } });
  expect(dothooshV2Cost(entry("kimi-k3"))["cost.text.output"]).toEqual({ price: 19.250003 });
});

const authored = (extra: Record<string, unknown> = {}) =>
  ({
    base_model: "openai/gpt-6.2-sol",
    reasoning_options: [{ type: "effort", values: ["low", "high"] }],
    provider: { api: "https://gateway.dothoosh.com/v1" },
    cost: { input: 1, output: 1 },
    ...extra,
  }) as unknown as ExistingModel;

test("only prices and limits change; reasoning controls and API settings are kept", () => {
  const built = buildDotHooshModel(entry("gpt-6.2-sol"), authored(), { limit: { context: 1_050_000, output: 128_000 } } as ExistingModel) as unknown as ExistingModel;
  expect(built.reasoning_options).toEqual([{ type: "effort", values: ["low", "high"] }]);
  expect(built.provider).toEqual({ api: "https://gateway.dothoosh.com/v1" });
  expect(built.cost).toMatchObject({ input: 2.566667, output: 12.833334, cache_read: 0.128336, cache_write: 3.208334 });
  expect(built.cost?.tiers).toEqual([{ input: 5.133335, output: 19.250003, cache_read: 0.256669, cache_write: 6.416669, tier: { type: "context", size: 272_000 } }]);
  expect(built.limit).toBeUndefined();
});

test("a limit is written only when the lab's value disagrees, and a null output cap keeps the file's", () => {
  const drift = buildDotHooshModel(entry("gpt-6.2-sol"), authored(), { limit: { context: 1_000_000, output: 128_000 } } as ExistingModel) as unknown as ExistingModel;
  expect(drift.limit).toEqual({ context: 1_050_000, output: 128_000 });
  const kept = buildDotHooshModel(entry("kimi-k3"), authored({ limit: { context: 1, output: 262_144 } }), undefined) as unknown as ExistingModel;
  expect(kept.limit).toEqual({ context: 1_048_576, output: 262_144 });
});

test("the sync never creates files for new models, and the listing's tool claims never reach a file", () => {
  expect(dothoosh.skipCreates).toBe(true);
  const context = { existing: () => undefined, authored: () => undefined };
  expect(dothoosh.translateModel(entry("gpt-6.2-sol"), context)).toBeUndefined();
  const result = dothoosh.translateModel(entry("gpt-6.2-sol"), { ...context, authored: () => authored() }) as { v2Set: Record<string, unknown> };
  expect(Object.keys(result.v2Set).sort()).toEqual(["cost.text.input", "cost.text.output"]);
});
