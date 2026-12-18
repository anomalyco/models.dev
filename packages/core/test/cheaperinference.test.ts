import { expect, test } from "bun:test";

import { formatModelV2 } from "../src/model-file-v2.js";
import { modelV2ToV1 } from "../src/translate.js";
import { cheaperinference as provider, fetchCheaperInferenceModels } from "../src/sync/providers/cheaperinference.js";

const glm = {
  id: "glm-5.3-flash",
  model_type: "text",
  provider_name: "Z.ai",
  is_visible: true,
  supported_endpoints: ["/v1/chat/completions"],
  features: ["implicit-caching", "reasoning", "structured-output"],
  supports_reasoning: true,
  zero_data_retention: false,
  context_length: 1_048_576,
  max_output_tokens: 1_048_576,
  input_per_million: "0.060000",
  output_per_million: "0.200000",
  cache_read_per_million: "0.012000000000000000000000",
  cache_write_per_million: "0.070785",
  reference_input_per_million: "0.150000",
  input_token_price_threshold: null,
  input_per_million_above_threshold: null,
  output_per_million_above_threshold: null,
};

function translate(values: Record<string, unknown> = {}, old?: Record<string, unknown>) {
  const [model] = provider.parseModels({ models: [{ ...glm, ...values }] });
  return provider.translateModel(model!, {
    existing: () => undefined, authored: () => undefined, v2: () => old,
  });
}

test("fetches the anonymous standard quote, never an account or ZDR view", async () => {
  const fetcher = async (...args: unknown[]) => {
    expect(args).toEqual(["https://api.cheaperinference.com/public/models"]);
    return Response.json({ models: [glm] });
  };
  const result = await fetchCheaperInferenceModels(fetcher);
  expect(provider.parseModels(result)).toHaveLength(1);
  const unavailable = async () => new Response(null, { status: 503 });
  await expect(fetchCheaperInferenceModels(unavailable)).rejects.toThrow("503");
});

test("rejects malformed or empty snapshots before any writes", () => {
  for (const models of [
    [], [glm, glm], [{ ...glm, zero_data_retention: true }], [{ ...glm, model_type: "video" }],
    ...["", "NaN", "-1", " ", "1x", null].map(input_per_million => [{ ...glm, input_per_million }]),
  ]) {
    expect(() => provider.parseModels({ models })).toThrow();
  }
  expect(provider.deleteMissing).toBe(false);
});

test("a row restricted to zero data retention cannot suppress standard prices", () => {
  const restricted = { ...glm, zero_data_retention: true, input_per_million: "0.90" };
  const rows = provider.parseModels({ models: [restricted, glm] });
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ id: glm.id, input_per_million: 0.06 });
});

test("only emits verified chat IDs and never reuses a cheaper alias price", () => {
  expect(() => translate({ id: "glm-5.3-flash-batch" })).toThrow("no chat");
  const models = [
    glm, { ...glm, model_type: "image" }, { ...glm, is_visible: false },
    { ...glm, supported_endpoints: ["/v1/messages"] },
  ];
  expect(provider.parseModels({ models })).toHaveLength(1);
  for (const id of ["../glm-5.3-flash", "glm-5.3-flash-fast", "unknown-9999"]) {
    expect(translate({ id })).toBeUndefined();
  }
});

test("GLM inherits the lower lab context and output caps, with its chat controls and advertised prices", () => {
  const { v2, id } = translate()!;
  expect(v2.base_model).toBe("zhipuai/glm-5.3-flash");
  expect(v2.limit).toBeUndefined();
  expect(v2.cost).toEqual({ text: { input: { price: 0.06, cache: { read: 0.012 } }, output: { price: 0.2 } } });
  const doc = Bun.TOML.parse(formatModelV2(v2)) as Record<string, unknown>;
  const resolved = modelV2ToV1({ ...doc, id }, { provider: provider.id });
  expect(resolved.limit).toBeUndefined();
  expect(resolved.interleaved).toEqual({ field: "reasoning_content" });
  expect(resolved.reasoning_options).toContainEqual({ type: "effort", values: ["low", "high", "max"] });
  expect(formatModelV2(translate({}, doc)!.v2)).toEqual(formatModelV2(v2));
});

test("removes oversized windows and unreachable pricing bands while respecting smaller host windows", () => {
  const old = { ...translate()!.v2, limit: { context: 1_048_576 } };
  const refreshed = translate({ input_token_price_threshold: 1_000_000, input_per_million_above_threshold: "0.30" }, old)!.v2;
  expect(refreshed.limit).toBeUndefined();
  expect(refreshed.cost).toEqual(translate()!.v2.cost);
  expect(translate({ context_length: 64_000 })!.v2.limit).toEqual({ context: 64_000, output: 64_000 });
});

test("refreshes rates and limits while preserving authored controls and unrelated pricing", () => {
  const { v2 } = translate()!;
  const old = { ...v2, capabilities: { reasoning: { supported: true, effort: ["high"] } },
    cost: { text: { input: { price: 1, cache: { write: { "5m": 1, "1h": 2 } } } }, web_search: { price: 5 } } };
  const updated = translate({
    features: ["explicit-caching"], max_output_tokens: 8_192,
    input_per_million: "0.05", cache_write_per_million: "0.000000000000000000000000",
  }, old)!.v2;
  expect(updated.capabilities).toEqual(old.capabilities);
  expect(updated.limit).toEqual({ output: 8_192 });
  expect(updated.cost).toMatchObject({
    text: { input: { price: 0.05, cache: { write: { "5m": 0, "1h": 2 } } } }, web_search: { price: 5 },
  });
});

test("long-context prices use the exact exclusive threshold and customer cache rates", () => {
  const above = {
    input_token_price_threshold: 272_000, applies_when: "prompt_tokens_above_threshold",
    input_per_million: "0.15", output_per_million: "0.43",
    cache_read_input_per_million: "0.025", cache_write_input_per_million: "0.15",
  };
  const { v2 } = translate({ input_token_price_threshold: 272_000, above_threshold: above })!;
  const when = { context: { gt: 272_000 } };
  expect(v2.cost).toMatchObject({ text: {
    input: { overrides: [{ when, price: 0.15, cache: { read: 0.025 } }] },
    output: { overrides: [{ when, price: 0.43 }] },
  } });
  expect(translate({}, v2)!.v2.cost).toEqual(translate()!.v2.cost);
  expect(() => translate({ input_token_price_threshold: 272_001, above_threshold: above })).toThrow("threshold");
});

test("resolves Claude punctuation and the dated DeepSeek 1214 lab without guessing fast variants", () => {
  expect(translate({ id: "claude-fable-5.2", provider_name: "Anthropic" })?.v2.base_model)
    .toBe("anthropic/claude-fable-5-2");
  expect(translate({ id: "deepseek-v4.1-flash-1214", provider_name: "DeepSeek" })?.v2.base_model)
    .toBe("deepseek/deepseek-v4.1-flash-1214");
});

test("only the default chat scope contributes prices, including later bands and one-hour writes", () => {
  const scope = { protocol: "chat_completions", serviceTier: "standard", pricingVariant: "default", zdr: false };
  const batch = { ...scope, serviceTier: "batch" };
  const tier = (minContext: number, input_tokens: string) => ({
    minContext, rates: { input_tokens, output_tokens: "0.0000004", cache_write_1h_tokens: "0.0000005" },
  });
  const quote = {
    features: ["explicit-caching"],
    default_pricing_scope: scope,
    pricing_scopes: [
      { scope: batch, tiers: [tier(0, "0")] },
      { scope, tiers: [tier(256000, "0.00000015"), tier(0, "0.00000006"), tier(32000, "0.00000009")] },
    ],
  };
  expect(translate(quote)!.v2.cost).toMatchObject({ text: { input: {
    price: 0.06, cache: { write: { "5m": 0.070785, "1h": 0.5 } },
    overrides: [
      { when: { context: { gt: 31999 } }, price: 0.09 },
      { when: { context: { gt: 255999 } }, price: 0.15 },
    ],
  } } });
  expect(() => translate({ ...quote, pricing_scopes: [] })).toThrow("default quote");
  expect(() => translate({ ...quote, default_pricing_scope: batch })).toThrow("no chat");
  expect(() => translate({ ...quote, default_pricing_scope: { ...scope, zdr: true } })).toThrow("no chat");
});

test("a verified speed alias keeps its separate quote, name and request ID", () => {
  const fast = translate({ id: "gpt-5.4-mini-fast", provider_name: "OpenAI", input_per_million: "0.42" })!;
  expect(fast.id).toBe("gpt-5.4-mini-fast");
  expect(fast.v2.base_model).toBe("openai/gpt-5.4-mini");
  expect(fast.v2.name).toContain("Fast");
  expect(fast.v2.cost).toMatchObject({ text: { input: { price: 0.42 } } });
});

test("Responses-only routes never default to Chat Completions", () => {
  const pro = translate({ id: "gpt-5.4-pro", provider_name: "OpenAI", supported_endpoints: ["/v1/responses"],
    default_pricing_scope: { protocol: "responses", serviceTier: "standard", pricingVariant: "default", zdr: false },
  })!;
  expect(Object.keys(pro.v2.api as object)).toEqual(["responses"]);
  expect(pro.v2.base_model).toBe("openai/gpt-5.4-pro");
});

test("batch prices stay on their own conditions and never change the interactive price", () => {
  const batch = { ...glm, id: glm.id + "-batch", input_per_million: "0.035", output_per_million: "0.11",
    input_token_price_threshold: 999, input_per_million_above_threshold: "0.055",
    default_pricing_scope: { protocol: "chat_completions", serviceTier: "batch", pricingVariant: "default", zdr: false },
  };
  const rows = provider.parseModels({ models: [batch, glm] });
  expect(rows).toHaveLength(1);
  const out = provider.translateModel(rows[0]!, { existing: () => undefined, authored: () => undefined })!;
  expect(out.id).toBe(glm.id);
  expect(out.v2.capabilities).toMatchObject({ batch: true });
  const when = { batch: { equals: true } };
  expect(out.v2.cost).toMatchObject({ text: {
    input: { price: 0.06, overrides: [{ when, price: 0.035 }, { when: { ...when, context: { gt: 999 } }, price: 0.055 }] },
    output: { price: 0.2, overrides: [{ when, price: 0.11 }] },
  } });
  const refreshed = translate({}, out.v2)!;
  expect(refreshed.v2.capabilities).not.toHaveProperty("batch");
  expect(refreshed.v2.cost).toEqual(translate()!.v2.cost);
});
