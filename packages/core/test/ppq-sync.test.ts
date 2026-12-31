import { expect, test } from "bun:test";

import type { ExistingModel } from "../src/sync/index.js";
import { ppq, ppqCacheV2Set, resolvePpqBaseModel } from "../src/sync/providers/ppq.js";
import { MissingReasoningOptionsError } from "../src/sync/missing-reasoning-options.js";

function row(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    name: id,
    context_length: 1_000_000,
    architecture: { input_modalities: ["text", "image", "file"], output_modalities: ["text"] },
    supported_parameters: ["tools", "structured_outputs", "reasoning_effort"],
    pricing: { input_per_1M_tokens: 2.11, output_per_1M_tokens: 10.55, cache_read_per_1M_tokens: 0.211, cache_write_per_1M_tokens: 2.11, reasoning_per_1M_tokens: 10.55 },
    ...overrides,
  };
}

test("PPQ parses the gpt-6-sol fixture", () => {
  const models = ppq.parseModels({ data: [row("openai/gpt-6-sol", { context_length: 1_050_000 })] });
  expect(models[0]!.context_length).toBe(1_050_000);
  expect(models[0]!.pricing?.input_per_1M_tokens).toBe(2.11);
});

test("PPQ resolves base models by slug and dot-to-dash", () => {
  expect(resolvePpqBaseModel("openai/gpt-6-sol")).toBe("openai/gpt-6-sol");
  expect(resolvePpqBaseModel("anthropic/claude-opus-5.6")).toBe("anthropic/claude-opus-5-6");
  expect(resolvePpqBaseModel("z-ai/glm-5.4")).toBe("zhipuai/glm-5.4");
  expect(resolvePpqBaseModel("newlab/unknown-chat")).toBeUndefined();
});

test("PPQ sampling flags come from supported_parameters", () => {
  const model = ppq.parseModels({ data: [row("openai/gpt-6-sol", { supported_parameters: ["tools", "structured_outputs"] })] })[0]!;
  const translated = ppq.translateModel(model, { existing: () => undefined, authored: () => undefined })!;
  if ("v2" in translated) throw new Error("expected a v1-shaped model");
  expect(translated.model).toMatchObject({ base_model: "openai/gpt-6-sol", temperature: false, structured_output: true });
  expect(translated.v2Set).toMatchObject({
    "capabilities.top_p": false,
    "capabilities.top_k": undefined,
    "capabilities.cache": { implicit: true },
  });
  expect(translated.model.cost).toMatchObject({
    input: 2.11,
    output: 10.55,
    cache_read: 0.211,
    cache_write: 2.11,
  });
});

test("PPQ builds standalone models when no lab file resolves", () => {
  const model = ppq.parseModels({ data: [row("~anthropic/claude-fable-latest", { created_at: 1781029944000, supported_parameters: ["tools", "structured_outputs"] })] })[0]!;
  const context = { existing: () => undefined, authored: () => undefined };
  const translated = ppq.translateModel(model, context)!;
  expect(translated).toMatchObject({
    model: {
      name: "~anthropic/claude-fable-latest",
      release_date: "2026-06-09",
      open_weights: false,
      limit: { context: 1_000_000, input: 1_000_000, output: 1_000_000 },
    },
  });
  expect(translated.model).not.toHaveProperty("base_model");
  expect(translated.v2Set).toMatchObject({
    "capabilities.top_p": false,
    "capabilities.top_k": false,
    "capabilities.cache": { implicit: true },
  });
});

test("PPQ skips unmapped IDs without a created_at", () => {
  const model = ppq.parseModels({ data: [row("newlab/unknown-chat")] })[0]!;
  const context = { existing: () => undefined, authored: () => undefined };
  expect(ppq.translateModel(model, context)).toBeUndefined();
});

test("PPQ fetches PPQ_MODELS_URL when set", async () => {
  const originalFetch = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    urls.push(String(input));
    return new Response(JSON.stringify({ data: [] }), { status: 200 });
  }) as typeof fetch;
  const previous = process.env.PPQ_MODELS_URL;
  process.env.PPQ_MODELS_URL = "https://example.test/ppq-models.json";
  try {
    await ppq.fetchModels();
    expect(urls).toEqual(["https://example.test/ppq-models.json"]);
  } finally {
    globalThis.fetch = originalFetch;
    if (previous === undefined) delete process.env.PPQ_MODELS_URL; else process.env.PPQ_MODELS_URL = previous;
  }
});

test("PPQ throws MissingReasoningOptionsError for a reasoning model without authored controls", () => {
  const model = ppq.parseModels({ data: [row("openai/gpt-6-sol")] })[0]!;
  expect(() => ppq.translateModel(model, { existing: () => undefined, authored: () => undefined })).toThrow(MissingReasoningOptionsError);
});

test("PPQ preserves authored reasoning controls", () => {
  const model = ppq.parseModels({ data: [row("openai/gpt-6-sol")] })[0]!;
  const options: ExistingModel["reasoning_options"] = [{ type: "effort", values: ["low", "high"] }];
  const existing: ExistingModel = { base_model: "openai/gpt-6-sol", reasoning: true, reasoning_options: options };
  const translated = ppq.translateModel(model, { existing: () => existing, authored: () => existing })!;
  if ("v2" in translated) throw new Error("expected a v1-shaped model");
  // `reasoning: true` matches the base and may be factored away; the controls must survive.
  expect(translated.model).toMatchObject({ reasoning_options: options });
});

test("PPQ keeps an explicit bare no-control statement", () => {
  const model = ppq.parseModels({ data: [row("openai/gpt-6-sol")] })[0]!;
  const existing = { base_model: "openai/gpt-6-sol", reasoning: true, reasoning_options: [] };
  const translated = ppq.translateModel(model, { existing: () => existing, authored: () => existing })!;
  if ("v2" in translated) throw new Error("expected a v1-shaped model");
  expect(translated.model).toMatchObject({ reasoning_options: [] });
});

test("PPQ does not throw for a non-reasoning model", () => {
  const model = ppq.parseModels({ data: [row("openai/gpt-6-sol", { supported_parameters: ["tools"] })] })[0]!;
  const translated = ppq.translateModel(model, { existing: () => undefined, authored: () => undefined })!;
  if ("v2" in translated) throw new Error("expected a v1-shaped model");
  expect(translated.model).toMatchObject({ reasoning: false });
});

test("PPQ sets implicit cache when either cache price is published", () => {
  const model = ppq.parseModels({
    data: [
      row("openai/gpt-6-sol", {
        supported_parameters: ["tools", "structured_outputs"],
        pricing: {
          input_per_1M_tokens: 2.11,
          output_per_1M_tokens: 10.55,
          cache_read_per_1M_tokens: null,
          cache_write_per_1M_tokens: 2.11,
          reasoning_per_1M_tokens: 10.55,
        },
      }),
    ],
  })[0]!;
  const translated = ppq.translateModel(model, {
    existing: () => undefined,
    authored: () => undefined,
  })!;
  expect(translated.v2Set).toMatchObject({
    "capabilities.cache": { implicit: true },
  });
});

test("PPQ leaves cache unset when no cache price is published", () => {
  const model = ppq.parseModels({
    data: [
      row("openai/gpt-6-sol", {
        supported_parameters: ["tools", "structured_outputs"],
        pricing: {
          input_per_1M_tokens: 2.11,
          output_per_1M_tokens: 10.55,
          cache_read_per_1M_tokens: null,
          cache_write_per_1M_tokens: -1,
          reasoning_per_1M_tokens: 10.55,
        },
      }),
    ],
  })[0]!;
  const translated = ppq.translateModel(model, {
    existing: () => undefined,
    authored: () => undefined,
  })!;
  expect(translated.v2Set).not.toHaveProperty("capabilities.cache");
});

test("PPQ preserves an authored cache declaration", () => {
  const model = ppq.parseModels({
    data: [
      row("openai/gpt-6-sol", { supported_parameters: ["tools", "structured_outputs"] }),
    ],
  })[0]!;
  const translated = ppq.translateModel(model, {
    existing: () => undefined,
    authored: () => undefined,
    v2: () => ({ capabilities: { cache: { explicit: { ttl: ["5m"] } } } }),
  })!;
  expect(translated.v2Set).not.toHaveProperty("capabilities.cache");
});

test("ppqCacheV2Set preserves an authored cache declaration", () => {
  expect(
    ppqCacheV2Set(
      { cost: { cache_read: 0.211, cache_write: 2.11 } },
      { capabilities: { cache: { explicit: { ttl: ["5m"] } } } },
    ),
  ).toBeUndefined();
  expect(
    ppqCacheV2Set({ cost: { cache_read: 0.211 } }, undefined),
  ).toEqual({ "capabilities.cache": { implicit: true } });
  expect(ppqCacheV2Set({ cost: {} }, undefined)).toBeUndefined();
});
