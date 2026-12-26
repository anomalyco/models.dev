import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { groups, syncProvider, syncProviderMatrix } from "../src/sync/index.js";
import { MissingReasoningOptionsError } from "../src/sync/missing-reasoning-options.js";
import {
  FluenceResponse,
  fetchFluenceModels,
  fluence,
  fluenceBaseModel,
  fluenceContextTiers,
  isEligibleChatModel,
  parseBandRates,
  type FluenceModel,
} from "../src/sync/providers/fluence.js";

function model(overrides: Partial<FluenceModel> = {}): FluenceModel {
  return {
    id: "openai/gpt-5.4",
    object: "model",
    context_length: 1_050_000,
    max_output_tokens: 128_000,
    protocol_limits: {
      "chat/completions": { context_length: 1_050_000, max_output_tokens: 128_000 },
    },
    pricing: {
      input: "1.389000000",
      output: "8.334000000",
      cache_read: "0.138900000",
      cache_write: "1.389000000",
      cache_write_1h: "1.389000000",
    },
    pricing_tiers: [],
    pricing_status: "fresh",
    protocols: ["chat/completions", "responses"],
    tools: true,
    reasoning: true,
    structured_output: true,
    ...overrides,
  };
}

test("Fluence is registered in aggregators and scheduled sync matrix without credentials", async () => {
  expect(groups.aggregators).toContain("fluence");
  expect(syncProviderMatrix().include.some((entry) => entry.provider === fluence.id)).toBe(true);

  const requests: Request[] = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    requests.push(new Request(input.toString(), init));
    return Response.json({ object: "list", data: [] });
  }) as unknown as typeof fetch;

  await fetchFluenceModels(fetcher);
  expect(requests).toHaveLength(1);
  expect(requests[0]!.url).toBe("https://api.fluence.cloud/v1/models");
  expect(requests[0]!.headers.get("authorization")).toBeNull();

  const unavailable = (async () => new Response("Unavailable", { status: 503 })) as unknown as typeof fetch;
  await expect(fetchFluenceModels(unavailable)).rejects.toThrow("503");
});

test("truncated, duplicate, and malformed payloads fail before any writes", () => {
  const many = Array.from({ length: 20 }, (_, index) => model({ id: `openai/model-${index}` }));
  expect(() => FluenceResponse.parse({ object: "list", data: many.slice(0, 5) })).toThrow("truncated catalog");
  expect(() => FluenceResponse.parse({ object: "list", data: [...many, many[0]] })).toThrow("duplicate model IDs");
  expect(() =>
    FluenceResponse.parse({
      object: "list",
      data: [...many.slice(1), model({ pricing: { input: "1e-5", output: "2" } })],
    }),
  ).toThrow();
  expect(FluenceResponse.parse({ object: "list", data: many }).data).toHaveLength(20);
});

test("only Chat Completions text models are eligible; rolling aliases and System One routes are excluded", () => {
  expect(isEligibleChatModel(model())).toBe(true);
  expect(isEligibleChatModel(model({ id: "~anthropic/claude-opus-latest" }))).toBe(false);
  expect(isEligibleChatModel(model({ id: "fluence/coder" }))).toBe(false);
  expect(isEligibleChatModel(model({ id: "typesafe/jev", protocols: ["systemone"] }))).toBe(false);
  expect(fluence.sourceID!(model({ id: "typesafe/jev", protocols: ["systemone"] }))).toBeUndefined();
});

test("base_model resolution handles Fluence aliases and canonical IDs", () => {
  expect(fluenceBaseModel("meta-llama/llama-4-maverick")).toBe("meta/llama-4-maverick-17b-instruct");
  expect(fluenceBaseModel("qwen/qwen3-coder")).toBe("alibaba/qwen3-coder-480b-a35b-instruct");
  expect(fluenceBaseModel("anthropic/claude-opus-5.5")).toBe("anthropic/claude-opus-5-5");
  expect(fluenceBaseModel("z-ai/glm-5.3-flash")).toBe("zhipuai/glm-5.3-flash");
  expect(fluenceBaseModel("~anthropic/claude-opus-latest")).toBeUndefined();
});

test("band pricing rounds float noise, drops non-discount cache_read, and separates 5m/1h cache writes", () => {
  // Equal cache_read and cache_write mean no discount and no write surcharge.
  expect(
    parseBandRates({
      input: "2.222400000",
      output: "13.334400000",
      cache_read: "2.222400000",
      cache_write: "2.222400000",
      cache_write_1h: "2.222400000",
    }),
  ).toEqual({ input: 2.2224, output: 13.3344 });

  // Genuine cache_read discount with implicit writes (cache_write == input) keeps cache_read only.
  expect(
    parseBandRates({
      input: "0.090638362",
      output: "0.543829059",
      cache_read: "0.009063827",
      cache_write: "0.090638362",
      cache_write_1h: "0.090638362",
    }),
  ).toEqual({ input: 0.090638, output: 0.543829, cache_read: 0.009064 });

  // Multi-TTL cache write (5m > input and 1h > 5m) keeps both.
  expect(
    parseBandRates({
      input: "2.222400000",
      output: "11.112000000",
      cache_read: "0.111120000",
      cache_write: "2.778000000",
      cache_write_1h: "4.444800000",
    }),
  ).toEqual({
    input: 2.2224,
    output: 11.112,
    cache_read: 0.11112,
    cache_write: 2.778,
    cache_write_1h: 4.4448,
  });
});

test("context tiers sort ascending, skip unreachable bands, and drop no-op duplicate bands", () => {
  const base = parseBandRates({
    input: "0.450000000",
    output: "1.350000000",
    cache_read: "0.112500000",
    cache_write: "0.450000000",
    cache_write_1h: "0.450000000",
  })!;
  const tiers = fluenceContextTiers(
    base,
    [
      {
        above_input_tokens: 200_000,
        pricing: {
          input: "0.900000000",
          output: "2.700000000",
          cache_read: "0.225000000",
          cache_write: "0.900000000",
          cache_write_1h: "0.900000000",
        },
      },
      // Same prices as base -> no-op, skipped.
      {
        above_input_tokens: 199_999,
        pricing: {
          input: "0.450000000",
          output: "1.350000000",
          cache_read: "0.112500000",
          cache_write: "0.450000000",
          cache_write_1h: "0.450000000",
        },
      },
      // Unreachable (>= context 500_000) -> skipped.
      {
        above_input_tokens: 500_000,
        pricing: {
          input: "5.000000000",
          output: "10.000000000",
        },
      },
    ],
    500_000,
  );
  expect(tiers).toEqual([
    {
      tier: { type: "context", size: 200_000 },
      input: 0.9,
      output: 2.7,
      cache_read: 0.225,
    },
  ]);
});

test("sync updates curated files, preserves reasoning controls and headers, and fails closed without controls", () => {
  const existingMissingControls = {
    base_model: "openai/gpt-5.4",
    reasoning: true,
  };
  expect(() =>
    fluence.translateModel(model({ id: "openai/gpt-5.4" }), {
      existing: () => existingMissingControls as never,
      authored: () => existingMissingControls as never,
    }),
  ).toThrow(MissingReasoningOptionsError);

  // Stale pricing preserves the existing authored file with a notice.
  const authored = {
    base_model: "openai/gpt-5.4",
    reasoning_options: [{ type: "effort" as const, values: ["none", "low", "medium", "high", "xhigh"] }],
    cost: { input: 2, output: 10 },
  };
  const stale = fluence.translateModel(model({ id: "openai/gpt-5.4", pricing_status: "stale" }), {
    existing: () => ({ ...authored, reasoning: true }) as never,
    authored: () => authored as never,
  });
  expect(stale && "model" in stale ? stale.model : undefined).toEqual(authored as never);
  expect(stale && "notices" in stale ? stale.notices?.[0] : "").toContain('pricing_status="stale"');

  // Inverted output-below-input quotes (base or tier) preserve the existing authored file with a notice.
  const invertedBase = fluence.translateModel(
    model({
      id: "openai/gpt-5.4",
      pricing: { input: "0.069514", output: "0.018958", cache_read: "0.007583" },
    }),
    {
      existing: () => ({ ...authored, reasoning: true }) as never,
      authored: () => authored as never,
    },
  );
  expect(invertedBase && "model" in invertedBase ? invertedBase.model : undefined).toEqual(authored as never);
  expect(invertedBase && "notices" in invertedBase ? invertedBase.notices?.[0] : "").toContain("inverted output-below-input");

  // Fresh update caps host limits at lab limits and syncs structured_output and tiers.
  const updated = fluence.translateModel(
    model({
      id: "deepseek/deepseek-v4-pro-0813",
      context_length: 1_048_576,
      max_output_tokens: 393_216,
      protocol_limits: { "chat/completions": { context_length: 1_048_576, max_output_tokens: 393_216 } },
      pricing: {
        input: "0.305091072",
        output: "0.915273216",
        cache_read: "0.009707444",
        cache_write: "0.305091072",
        cache_write_1h: "0.305091072",
      },
      structured_output: true,
      tools: true,
    }),
    {
      existing: () => ({
        base_model: "deepseek/deepseek-v4-pro-0813",
        reasoning: true,
        reasoning_options: [{ type: "effort", values: ["none", "low", "high", "max"] }],
      }) as never,
      authored: () => ({
        base_model: "deepseek/deepseek-v4-pro-0813",
        reasoning_options: [{ type: "effort", values: ["none", "low", "high", "max"] }],
      }) as never,
    },
  );
  if (updated === undefined || !("model" in updated)) throw new Error("expected synced model");
  expect(updated.model).toMatchObject({
    base_model: "deepseek/deepseek-v4-pro-0813",
    structured_output: true,
    cost: { input: 0.305091, output: 0.915273, cache_read: 0.009707 },
  });
  // Capped at lab's 1,000,000 / 384,000 so no over-lab limit override is written.
  expect((updated.model as { limit?: unknown }).limit).toBeUndefined();

  // Non-Anthropic model with distinct cache_write_1h keeps scalar cache_write (5m/1h TTLs are documented for Claude only).
  const openaiWrite = fluence.translateModel(
    model({
      id: "openai/gpt-6-astra",
      pricing: {
        input: "2.490000000",
        output: "12.450000000",
        cache_read: "0.249000000",
        cache_write: "3.112500000",
        cache_write_1h: "4.980000000",
      },
    }),
    {
      existing: () => ({
        base_model: "openai/gpt-6-astra",
        reasoning: true,
        reasoning_options: [{ type: "effort", values: ["low", "medium", "high", "xhigh", "max"] }],
      }) as never,
      authored: () => ({
        base_model: "openai/gpt-6-astra",
        reasoning_options: [{ type: "effort", values: ["low", "medium", "high", "xhigh", "max"] }],
      }) as never,
    },
  );
  if (openaiWrite === undefined || !("model" in openaiWrite)) throw new Error("expected synced openai model");
  expect(openaiWrite.v2Set?.["cost.text.input.cache.write"]).toBe(3.1125);
});

test("end-to-end syncProvider is idempotent and preserves headers, status, and multi-TTL cache writes", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "fluence-sync-"));
  const modelsDir = path.join(dir, "providers", "fluence", "models");
  await mkdir(path.join(modelsDir, "anthropic"), { recursive: true });
  await mkdir(path.join(dir, "models", "anthropic"), { recursive: true });
  await Bun.write(
    path.join(dir, "models", "anthropic", "claude-opus-5-5.toml"),
    await Bun.file(path.join(process.cwd(), "models", "anthropic", "claude-opus-5-5.toml")).text(),
  );
  await Bun.write(
    path.join(dir, "providers", "fluence", "provider.toml"),
    'name = "Fluence"\nenv = ["FLUENCE_API_KEY"]\nnpm = "@ai-sdk/openai-compatible"\nopencodeai = "@opencode/ai/providers/openai-compatible"\napi = "https://api.fluence.cloud/v1"\ndoc = "https://inference.fluence.cloud/docs"\n',
  );
  const filePath = path.join(modelsDir, "anthropic", "claude-opus-5.5.toml");
  await Bun.write(
    filePath,
    [
      "# Source: https://api.fluence.cloud/v1/models",
      "schema = 2",
      'base_model = "anthropic/claude-opus-5-5"',
      "",
      "[modalities]",
      'input = ["text", "image/jpeg", "image/png", "image/gif", "image/webp"]',
      'output = ["text"]',
      "",
      "[capabilities]",
      'tools = { supported = true, choice = ["auto", "none"] }',
      'reasoning = { supported = true, effort = ["low", "medium", "high", "xhigh", "max"] }',
      "structured_output = true",
      'cache = { implicit = true, explicit = { ttl = ["5m", "1h"] } }',
      "",
      "[cost.text.input]",
      "price = 99",
      "",
      "[cost.text.output]",
      "price = 99",
      "",
    ].join("\n"),
  );

  const claudeActivePricing = {
    input: "2.222400000",
    output: "11.112000000",
    cache_read: "0.111120000",
    cache_write: "2.778000000",
    cache_write_1h: "4.444800000",
  };
  const claudeNoCachePricing = {
    input: "2.222400000",
    output: "11.112000000",
    cache_read: "2.222400000",
    cache_write: "2.222400000",
    cache_write_1h: "2.222400000",
  };
  const makePayload = (pricing: typeof claudeActivePricing) => ({
    object: "list" as const,
    data: [
      model({
        id: "anthropic/claude-opus-5.5",
        context_length: 1_000_000,
        max_output_tokens: 128_000,
        protocol_limits: { "chat/completions": { context_length: 1_000_000, max_output_tokens: 128_000 } },
        pricing,
      }),
      ...Array.from({ length: 19 }, (_, index) => model({ id: `openai/extra-${index}` })),
    ],
  });

  let activePricing = claudeActivePricing;
  const testProvider = {
    ...fluence,
    modelsDir,
    fetchModels: async () => makePayload(activePricing),
  };

  try {
    // 1. Active cache read: updates prices while preserving header, [modalities], tools.choice, and Claude 5m/1h cache.
    const first = await syncProvider(testProvider, { dir: process.cwd() });
    expect(first.updated).toBe(1);
    expect(first.created).toBe(0);
    expect(first.deleted).toBe(0);

    const written = await Bun.file(filePath).text();
    expect(written).toContain("# Source: https://api.fluence.cloud/v1/models");
    expect(written).toContain('input = ["text", "image/jpeg", "image/png", "image/gif", "image/webp"]');
    expect(written).toContain('tools = { supported = true, choice = ["auto", "none"] }');
    expect(written).toContain('effort = ["low", "medium", "high", "xhigh", "max"]');
    expect(written).toContain('explicit = { ttl = ["5m", "1h"] }');
    expect(written).toContain("price = 2.2224");
    expect(written).toContain('write = { "5m" = 2.778, "1h" = 4.4448 }');
    expect(written).toContain("price = 11.112");

    // 2. Idempotence check.
    const second = await syncProvider(testProvider, { dir: process.cwd() });
    expect(second.status).toBe("unchanged");
    expect(second.updated).toBe(0);

    // 3. Transient loss of cache discount (true -> false): clears capabilities.cache & cache prices, keeps [modalities] & tools.choice.
    activePricing = claudeNoCachePricing;
    const withoutCache = await syncProvider(testProvider, { dir: process.cwd() });
    expect(withoutCache.updated).toBe(1);
    const noCacheText = await Bun.file(filePath).text();
    expect(noCacheText).not.toContain("cache =");
    expect(noCacheText).toContain('input = ["text", "image/jpeg", "image/png", "image/gif", "image/webp"]');
    expect(noCacheText).toContain('tools = { supported = true, choice = ["auto", "none"] }');

    // 4. Recovery when cache discount returns (false -> true): deterministically restores Claude explicit 5m/1h cache & writes.
    activePricing = claudeActivePricing;
    const recovered = await syncProvider(testProvider, { dir: process.cwd() });
    expect(recovered.updated).toBe(1);
    const recoveredText = await Bun.file(filePath).text();
    expect(recoveredText).toContain('cache = { implicit = true, explicit = { ttl = ["5m", "1h"] } }');
    expect(recoveredText).toContain('write = { "5m" = 2.778, "1h" = 4.4448 }');
    expect(recoveredText).toContain('input = ["text", "image/jpeg", "image/png", "image/gif", "image/webp"]');
    expect(recoveredText).toContain('tools = { supported = true, choice = ["auto", "none"] }');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
