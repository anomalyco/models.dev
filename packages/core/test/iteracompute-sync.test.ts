import { expect, test } from "bun:test";

import { syncProviderMatrix } from "../src/sync/index.js";
import {
  applyIteraComputeSync,
  fetchIteraComputeModels,
  iteracompute,
  IteraComputeResponse,
  type IteraComputeModel,
} from "../src/sync/providers/iteracompute.js";

function makeModel(overrides: Partial<IteraComputeModel> = {}): IteraComputeModel {
  return {
    id: "deepseek/deepseek-v4.1-flash",
    context_window: 1_048_576,
    max_output_tokens: 390_000,
    rate_card: {
      currency: "USD",
      unit: "per_1m_tokens",
      retail: {
        rates: [
          { type: "prompt", price: 0.14 },
          { type: "cached_prompt", price: 0.006 },
          { type: "completion", price: 0.55 },
        ],
        context_tiers: [],
      },
    },
    ...overrides,
  };
}

test("IteraCompute is registered for scheduled sync and fetches its public catalog", async () => {
  expect(syncProviderMatrix().include.some((entry) => entry.provider === iteracompute.id)).toBe(true);
  let requestedUrl = "";
  const fetcher = (async (input: string | URL | Request) => {
    requestedUrl = input.toString();
    return Response.json({ object: "list", data: Array.from({ length: 20 }, (_, i) => makeModel({ id: `m/${i}` })) });
  }) as unknown as typeof fetch;
  await fetchIteraComputeModels(fetcher);
  expect(requestedUrl).toBe("https://api.iteracompute.com/v1/models");

  const failFetcher = (async () => new Response("Unavailable", { status: 503 })) as unknown as typeof fetch;
  await expect(fetchIteraComputeModels(failFetcher)).rejects.toThrow("503");
});

test("rejects truncated, duplicate, or invalid catalog payloads", () => {
  expect(() => IteraComputeResponse.parse({ object: "list", data: [makeModel()] })).toThrow("truncated");
  const dup = Array.from({ length: 20 }, () => makeModel());
  expect(() => IteraComputeResponse.parse({ object: "list", data: dup })).toThrow("duplicate model IDs");
  expect(() => IteraComputeResponse.parse({
    object: "list",
    data: Array.from({ length: 20 }, (_, i) => makeModel({ id: `m/${i}`, rate_card: { retail: { rates: [{ type: "prompt", price: -1 }], context_tiers: [] } } })),
  })).toThrow();
});

test("updates flat text rates and limits while preserving v2 fields", () => {
  const existing = {
    schema: 2,
    base_model: "deepseek/deepseek-v4.1-flash",
    limit: { context: 1_000_000, output: 100_000 },
    cost: {
      text: {
        input: { price: 0.2, cache: { read: 0.01 } },
        output: { price: 0.8 },
      },
    },
  };
  const updated = applyIteraComputeSync(makeModel(), existing);
  expect(updated.limit).toEqual({ context: 1_048_576, output: 390_000 });
  expect(updated.cost.text).toEqual({
    input: { price: 0.14, cache: { read: 0.006 } },
    output: { price: 0.55 },
  });
});

test("updates context tiers and TTL cache writes cleanly", () => {
  const model = makeModel({
    id: "anthropic/claude-haiku-5-5",
    rate_card: {
      retail: {
        rates: [
          { type: "prompt", price: 0.1 },
          { type: "cached_prompt", price: 0.01 },
          { type: "cache_write", price: 0.125, ttl_seconds: 300 },
          { type: "cache_write", price: 0.2, ttl_seconds: 3600 },
          { type: "completion", price: 0.5 },
        ],
        context_tiers: [
          {
            range: [0, 100_000],
            rates: [
              { type: "prompt", price: 0.1 },
              { type: "cached_prompt", price: 0.01 },
              { type: "cache_write", price: 0.125, ttl_seconds: 300 },
              { type: "cache_write", price: 0.2, ttl_seconds: 3600 },
              { type: "completion", price: 0.5 },
            ],
          },
          {
            range: [100_000, 1_000_000],
            rates: [
              { type: "prompt", price: 0.5 },
              { type: "cached_prompt", price: 0.05 },
              { type: "cache_write", price: 0.625, ttl_seconds: 300 },
              { type: "cache_write", price: 1, ttl_seconds: 3600 },
              { type: "completion", price: 2.5 },
            ],
          },
        ],
      },
    },
  });
  const existing = {
    schema: 2,
    base_model: "anthropic/claude-haiku-5-5",
    cost: {
      text: {
        input: { price: 0.2, cache: { read: 0.02, write: { "5m": 0.25, "1h": 0.4 } } },
        output: { price: 1 },
      },
    },
  };
  const updated = applyIteraComputeSync(model, existing);
  expect(updated.cost.text).toEqual({
    input: {
      price: 0.1,
      cache: { read: 0.01, write: { "5m": 0.125, "1h": 0.2 } },
      overrides: [
        {
          when: { context: { gt: 100_000 } },
          price: 0.5,
          cache: { read: 0.05, write: { "5m": 0.625, "1h": 1 } },
        },
      ],
    },
    output: {
      price: 0.5,
      overrides: [{ when: { context: { gt: 100_000 } }, price: 2.5 }],
    },
  });
});

test("preserves media and character-billed models when retail.rates is empty", () => {
  const existing = {
    schema: 2,
    v2_only: true,
    base_model: "minimax/speech-02-hd",
    cost: { text: { input: { price: 100, unit: "character" } } },
  };
  const updated = applyIteraComputeSync(makeModel({ id: "minimax/speech-02-hd", rate_card: { retail: { rates: [], context_tiers: [] } } }), existing);
  expect(updated).toEqual(existing);
});

test("preserves existing local files and costs when rate cards are non-USD or non-per_1m_tokens", () => {
  const existing = {
    schema: 2,
    cost: { text: { input: { price: 100, unit: "character" }, output: { price: 5 } } },
  };
  const eurModel = makeModel({
    rate_card: {
      currency: "EUR",
      unit: "per_1m_tokens",
      retail: { rates: [{ type: "prompt", price: 0.9 }, { type: "completion", price: 2.0 }], context_tiers: [] },
    },
  });
  const charModel = makeModel({
    rate_card: {
      currency: "USD",
      unit: "per_10k_characters",
      retail: { rates: [{ type: "prompt", price: 0.09 }], context_tiers: [] },
    },
  });
  expect(applyIteraComputeSync(eurModel, existing)).toEqual(existing);
  expect(applyIteraComputeSync(charModel, existing)).toEqual(existing);
  // Existing files must still return a translation so deleteMissing: true never removes them.
  const ctx = { v2: () => existing } as any;
  expect(iteracompute.translateModel(eurModel, ctx)).toEqual({ id: eurModel.id, v2: existing });
  expect(iteracompute.translateModel(charModel, ctx)).toEqual({ id: charModel.id, v2: existing });
});

test("reports skipped remote-only IDs via sourceID for missing-model tracking", () => {
  const newRemote = makeModel({ id: "openai/gpt-new-untracked" });
  const emptyCtx = { v2: () => undefined } as any;
  expect(iteracompute.translateModel(newRemote, emptyCtx)).toBeUndefined();
  expect(iteracompute.sourceID(newRemote)).toBe("openai/gpt-new-untracked");
});

test("preserves authored cache.read and cache.write symmetrically when omitted by catalog", () => {
  const existing = {
    schema: 2,
    base_model: "openai/gpt-6.2-sol",
    cost: {
      text: {
        input: { price: 2.0, cache: { read: 0.2, write: { "5m": 2.5, "1h": 4.0 } } },
        output: { price: 8.0 },
      },
    },
  };
  // Catalog omits both cached_prompt and cache_write -> preserve both read and write symmetrically.
  const neitherCache = makeModel({
    id: "openai/gpt-6.2-sol",
    rate_card: {
      currency: "USD",
      unit: "per_1m_tokens",
      retail: {
        rates: [
          { type: "prompt", price: 1.5 },
          { type: "completion", price: 6.0 },
        ],
        context_tiers: [],
      },
    },
  });
  expect(applyIteraComputeSync(neitherCache, existing).cost.text).toEqual({
    input: { price: 1.5, cache: { read: 0.2, write: { "5m": 2.5, "1h": 4.0 } } },
    output: { price: 6.0 },
  });

  // Catalog publishes cached_prompt only -> update read, preserve authored write.
  const readOnlyCache = makeModel({
    id: "openai/gpt-6.2-sol",
    rate_card: {
      currency: "USD",
      unit: "per_1m_tokens",
      retail: {
        rates: [
          { type: "prompt", price: 1.5 },
          { type: "cached_prompt", price: 0.15 },
          { type: "completion", price: 6.0 },
        ],
        context_tiers: [],
      },
    },
  });
  expect(applyIteraComputeSync(readOnlyCache, existing).cost.text).toEqual({
    input: { price: 1.5, cache: { read: 0.15, write: { "5m": 2.5, "1h": 4.0 } } },
    output: { price: 6.0 },
  });
});
