import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { MissingReasoningOptionsError } from "../src/sync/missing-reasoning-options.js";
import { munito, munitoEu } from "../src/sync/providers/munito.js";

function row(id: string, serviceTier?: "flex" | "priority") {
  return {
    id,
    name: id,
    ...(serviceTier === undefined ? {} : { service_tier: serviceTier }),
    input_modalities: [{
      type: "text",
      supported_inputs: { max_context_length: { value: 32_768 } },
      pricing: [
        { type: "prompt", unit: "token", cost_usd: "0.0000001" },
        { type: "cached_prompt", unit: "token", cost_usd: "0.00000005" },
      ],
    }, {
      type: "audio",
      supported_inputs: { formats: { values: ["audio/wav"] } },
    }],
    output_modalities: [{
      type: "text",
      supported_inputs: { max_length: { value: 29_491 } },
      supported_parameters: {
        reasoning: { type: "boolean" },
        tools: { type: "boolean" },
        structured_outputs: { type: "boolean" },
        max_tokens: { max: 29_491 },
      },
      pricing: [{ type: "completion", unit: "token", cost_usd: "0.0000003" }],
    }],
    passthrough_parameters: { chat_template_kwargs: { properties: { enable_thinking: { type: "boolean" } } } },
  };
}

function decision(id: string) {
  return {
    ...row(id),
    input_modalities: [{
      type: "text",
      supported_inputs: { max_context_length: { value: 262_144 } },
      pricing: [{ type: "prompt", unit: "token", cost_usd: "0.000000018" }],
    }],
    output_modalities: [{
      type: "text",
      supported_inputs: { max_length: { value: 1 } },
      supported_parameters: { structured_outputs: { type: "boolean" }, max_tokens: { max: 1 } },
      pricing: [{ type: "completion", unit: "token", cost_usd: "0" }],
    }],
  };
}

test("Munito groups service tiers and skips regional aliases", () => {
  const models = munito.parseModels({
    data: [row("google/gemma-4-12b"), row("google/gemma-4-12b", "flex"), decision("perplexity-ai/pplx-decider-v1.3"), row("google/gemma-4-12b@eu")],
  });
  expect(models.map((model) => model.id)).toEqual(["google/gemma-4-12b", "perplexity-ai/pplx-decider-v1.3"]);
  expect(models[0]!.prices).toEqual({ input: 0.1, cached: 0.05, output: 0.3 });
  expect(models[0]!.tiers.flex).toBeDefined();
});

test("Munito Gemma 4 uses the documented thinking toggle and exact audio formats", () => {
  const model = munito.parseModels({ data: [row("google/gemma-4-12b")] })[0]!;
  const translated = munito.translateModel(model, { existing: () => undefined, authored: () => undefined })!;
  if ("v2" in translated) throw new Error("expected a v1-shaped model");
  expect(translated.model).toMatchObject({ reasoning_options: [{ type: "toggle" }] });
  expect(translated.v2Set).toMatchObject({
    modalities: { input: ["text", "audio/wav"], output: ["text"] },
    "api.chat-completions.compatibility.reasoning_field": "reasoning_content",
  });
  const setCache = translated.v2Set["capabilities.cache"] as (current: unknown) => unknown;
  expect(setCache(undefined)).toEqual({ implicit: true });
});

function effortRow(id: string, values: string[], thinkingKeys?: string[]) {
  const base = row(id);
  const { passthrough_parameters: _unused, ...rest } = base;
  const output = base.output_modalities[0]!;
  return {
    ...rest,
    output_modalities: [{
      ...output,
      supported_parameters: {
        ...output.supported_parameters,
        reasoning_effort: { type: "enum", values },
      },
    }],
    ...(thinkingKeys === undefined ? {} : {
      passthrough_parameters: {
        chat_template_kwargs: {
          properties: Object.fromEntries(thinkingKeys.map((key) => [key, { type: "boolean" }])),
        },
      },
    }),
  };
}

test("Munito effort levels are the only control for inkling and GLM", () => {
  const inkling = effortRow("thinkingmachines/inkling-2-mini", ["max", "minimal", "low", "medium", "high", "xhigh"]);
  const glm = effortRow("zai-org/glm-5.3-flash", ["low", "high", "max"], ["clear_thinking"]);
  const models = munito.parseModels({ data: [inkling, glm] });
  const context = { existing: () => undefined, authored: () => undefined };
  const expectations: ("minimal" | "low" | "medium" | "high" | "xhigh" | "max")[][] = [
    ["minimal", "low", "medium", "high", "xhigh", "max"],
    ["low", "high", "max"],
  ];
  for (const [index, expected] of expectations.entries()) {
    const translated = munito.translateModel(models[index]!, context)!;
    if ("v2" in translated) throw new Error("expected a v1-shaped model");
    expect(translated.model.reasoning_options).toEqual([{ type: "effort", values: expected }]);
    expect(translated.header).not.toContain("# Toggle:");
  }
});

test("Munito fails closed when no effort levels and no thinking toggle are declared", () => {
  const model = munito.parseModels({ data: [effortRow("zai-org/glm-5.3-flash", [], ["clear_thinking"])] })[0]!;
  expect(() => munito.translateModel(model, { existing: () => undefined, authored: () => undefined }))
    .toThrow(MissingReasoningOptionsError);
});

test("Munito inventory only reports IDs absent from this host", () => {
  const models = munito.parseModels({
    data: [],
    inventory: [{
      data: [
        { id: "lightonai/lightonocr-3-4b", object: "model" },
        { id: "newlab/future-model", object: "model" },
      ],
    }],
  });
  expect(models.map((model) => model.id)).toEqual(["lightonai/lightonocr-3-4b", "newlab/future-model"]);
  const context = { existing: () => undefined, authored: () => undefined };
  expect(munito.translateModel(models[0]!, context)).toBeUndefined();
  expect(munito.missingModelID?.(models[0]!)).toBeUndefined();
  expect(munito.missingModelID?.(models[1]!)).toBe("newlab/future-model");
});

test("Munito fetches only its own region's inventory", async () => {
  const originalFetch = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    urls.push(String(input));
    return new Response(JSON.stringify({ data: [] }), { status: 200 });
  }) as typeof fetch;
  try {
    await munito.fetchModels();
    expect(urls).toEqual([
      "https://api.munito.ai/inference/v1/models/openrouter",
      "https://api.munito.ai/inference/v1/models?view=all",
    ]);
    urls.length = 0;
    await munitoEu.fetchModels();
    expect(urls).toEqual([
      "https://api.eu.munito.ai/inference/v1/models/openrouter",
      "https://api.eu.munito.ai/inference/v1/models?view=all",
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Munito publishes the decision model as v2-only on both decision protocols", () => {
  const model = munito.parseModels({ data: [decision("perplexity-ai/pplx-decider-v1.3")] })[0]!;
  const translated = munito.translateModel(model, { existing: () => undefined, authored: () => undefined })!;
  if (!("v2" in translated)) throw new Error("expected a v2-only model");
  expect(translated.v2).toMatchObject({
    v2_only: true,
    base_model: "perplexity/pplx-decider-v1.3",
    api: {
      systemone: { base_url: "https://api.munito.ai/inference", compatibility: { media_input: "root" } },
      decisions: {
        base_url: "https://api.munito.ai/inference/v1",
        sdk: { aisdk: "@ai-sdk/openai", opencodeai: "none" },
      },
    },
    cost: { text: { input: { price: 0.018, cache: { read: 0.018 } }, output: { price: 0 } } },
  });
  // The lab already has context 262,144 and no output, so there is no delta to publish.
  expect(translated.v2.limit).toBeUndefined();
  // The answer shape lives in each question's criteria, and the fixture has no tier rows,
  // so there is no structured_output flag, service tiers or multipliers to publish.
  expect(translated.v2.capabilities).toEqual({ cache: { implicit: true } });
  expect(translated.v2.cost).toEqual({
    text: { input: { price: 0.018, cache: { read: 0.018 } }, output: { price: 0 } },
  });
});

test("Munito decision model derives service tiers and multipliers from the feed", () => {
  const standard = decision("perplexity-ai/pplx-decider-v1.3");
  const flex = {
    ...standard,
    service_tier: "flex",
    input_modalities: [{
      ...standard.input_modalities[0],
      pricing: [{ type: "prompt", unit: "token", cost_usd: "0.000000009" }],
    }],
  };
  const model = munito.parseModels({ data: [standard, flex] })[0]!;
  const translated = munito.translateModel(model, { existing: () => undefined, authored: () => undefined })!;
  if (!("v2" in translated)) throw new Error("expected a v2-only model");
  expect(translated.v2.capabilities).toEqual({ cache: { implicit: true }, service_tier: ["flex"] });
  expect(translated.v2.cost).toEqual({
    text: { input: { price: 0.018, cache: { read: 0.018 } }, output: { price: 0 } },
    multipliers: [{ when: { service_tier: { equals: "flex" } }, factor: 0.5 }],
  });
});

test("Munito EU decision routes use the EU base URLs", () => {
  const model = munitoEu.parseModels({ data: [decision("perplexity-ai/pplx-decider-v1.3")] })[0]!;
  const translated = munitoEu.translateModel(model, { existing: () => undefined, authored: () => undefined })!;
  if (!("v2" in translated)) throw new Error("expected a v2-only model");
  expect(translated.v2.api).toMatchObject({
    systemone: { base_url: "https://api.eu.munito.ai/inference" },
    decisions: { base_url: "https://api.eu.munito.ai/inference/v1" },
  });
});

test("Munito decision sync keeps hand-authored fields and drops retired tiers", () => {
  const model = munito.parseModels({ data: [decision("perplexity-ai/pplx-decider-v1.3")] })[0]!;
  const existing = {
    schema: 2,
    v2_only: true,
    base_model: "perplexity/pplx-decider-v1.3",
    status: "deprecated",
    modalities: { input: ["text"], output: ["text"] },
    capabilities: {
      cache: { implicit: { ttl: ["5m"], min_tokens: 512 } },
      service_tier: ["flex", "priority"],
    },
    cost: {
      text: { input: { price: 0.018, cache: { read: 0.018 } }, output: { price: 0 } },
      multipliers: [
        { when: { service_tier: { equals: "flex" } }, factor: 0.5 },
        { when: { service_tier: { equals: "priority" } }, factor: 1.8 },
        { when: { batch: { equals: true } }, factor: 0.5 },
      ],
    },
    api: {
      systemone: { base_url: "https://api.munito.ai/inference", extra: true },
      decisions: { base_url: "https://api.munito.ai/inference/v1" },
    },
  };
  const translated = munito.translateModel(model, {
    existing: () => undefined,
    authored: () => undefined,
    v2: () => structuredClone(existing),
  })!;
  if (!("v2" in translated)) throw new Error("expected a v2-only model");
  expect(translated.v2.status).toBe("deprecated");
  expect(translated.v2.modalities).toEqual({ input: ["text"], output: ["text"] });
  expect(translated.v2.capabilities).toEqual({ cache: { implicit: { ttl: ["5m"], min_tokens: 512 } } });
  expect((translated.v2.api as Record<string, Record<string, unknown>>).systemone.extra).toBe(true);
  expect((translated.v2.cost as Record<string, unknown>).multipliers).toEqual([
    { when: { batch: { equals: true } }, factor: 0.5 },
  ]);
  expect(translated.v2.limit).toBeUndefined();
});

test("Munito chat sync removes a service tier the feed no longer publishes", () => {
  const model = munito.parseModels({ data: [row("google/gemma-4-12b")] })[0]!;
  const translated = munito.translateModel(model, { existing: () => undefined, authored: () => undefined })!;
  if ("v2" in translated) throw new Error("expected a v1-shaped model");
  const setTiers = translated.v2Set["capabilities.service_tier"] as (current: unknown) => unknown;
  const setMultipliers = translated.v2Set["cost.multipliers"] as (current: unknown) => unknown;
  expect(setTiers(["flex", "priority"])).toBeUndefined();
  expect(setMultipliers([
    { when: { service_tier: { equals: "flex" } }, factor: 0.5 },
    { when: { batch: { equals: true } }, factor: 0.5 },
  ])).toEqual([{ when: { batch: { equals: true } }, factor: 0.5 }]);
});

test("Munito resolves lab files from the provided catalog root", () => {
  const root = mkdtempSync(path.join(tmpdir(), "munito-sync-"));
  mkdirSync(path.join(root, "models", "alibaba"), { recursive: true });
  writeFileSync(
    path.join(root, "models", "alibaba", "qwen4-35b-a3b.toml"),
    'schema = 2\nname = "t"\ndescription = "t"\nopen_weights = true\nrelease_date = "2026-01-01"\n[modalities]\ninput = ["text", "image/png"]\noutput = ["text"]\n[capabilities]\ntools = { supported = true }\nreasoning = { supported = true }\ntemperature = true\ntop_p = true\ntop_k = true\n[limit]\ncontext = 1_000\noutput = 500\n',
  );
  const model = munito.parseModels({ data: [row("qwen/qwen4-35b-a3b")] })[0]!;
  const translated = munito.translateModel(model, {
    existing: () => undefined,
    authored: () => undefined,
    catalogRoot: root,
  })!;
  if ("v2" in translated) throw new Error("expected a v1-shaped model");
  // The temp lab differs from the feed row, so the file restates the feed
  // modalities (text and the audio the fixture row carries) over the lab's image.
  expect(translated.model.modalities).toEqual({ input: ["text", "audio"], output: ["text"] });
});
test("Munito re-emits documented APIs, page notes and host descriptions", () => {
  const qwen = munito.parseModels({ data: [effortRow("qwen/qwen4-35b-a3b", ["none", "low", "high", "xhigh"])] })[0]!;
  const translated = munito.translateModel(qwen, { existing: () => undefined, authored: () => undefined })!;
  if ("v2" in translated) throw new Error("expected a v1-shaped model");
  expect(translated.header).toBe([
    "# Synced from https://api.munito.ai/inference/v1/models/openrouter: prices (USD/MTok), limits, input formats and reasoning levels.",
    "# Sources: https://docs.munito.ai/models, https://docs.munito.ai/service-tiers, https://docs.munito.ai/features/reasoning",
    "# The model page (https://docs.munito.ai/models/qwen-qwen4-35b-a3b) documents Responses and",
    "# Anthropic Messages, text-only input (the lab is a VLM, but this route takes text), the",
    "# 943,718-token maximum output, and the preview status the feed does not carry.",
    "",
  ].join("\n"));
  expect(translated.v2Set).toMatchObject({
    "api.responses.sdk.aisdk": "@ai-sdk/openai",
    "api.responses.sdk.opencodeai": "@opencode/ai/providers/openai-compatible/responses",
    "api.messages.sdk.aisdk": "@ai-sdk/anthropic",
    "api.messages.sdk.opencodeai": "@opencode/ai/providers/anthropic-compatible",
  });
  expect(translated.model.description).toContain("text-only on this host");
  const deepseek = munito.parseModels({ data: [effortRow("deepseek-ai/deepseek-v4.1-flash-1214", ["none", "low", "high", "max"])] })[0]!;
  const deepseekTranslated = munito.translateModel(deepseek, { existing: () => undefined, authored: () => undefined })!;
  if ("v2" in deepseekTranslated) throw new Error("expected a v1-shaped model");
  expect(deepseekTranslated.header).toBe([
    "# Synced from https://api.munito.ai/inference/v1/models/openrouter: prices (USD/MTok), limits, input formats and reasoning levels.",
    "# Sources: https://docs.munito.ai/models, https://docs.munito.ai/service-tiers, https://docs.munito.ai/features/reasoning",
    "# Input formats: https://docs.munito.ai/features/vision",
    "# The model page (https://docs.munito.ai/models/deepseek-ai-deepseek-v4-1-flash-1214) documents Responses and",
    "# Anthropic Messages and the 943,718-token maximum output, which the feed does not carry.",
    "",
  ].join("\n"));
  expect(deepseekTranslated.model.status).toBeUndefined();
  expect(deepseekTranslated.v2Set).toMatchObject({
    "api.responses.sdk.opencodeai": "@opencode/ai/providers/openai-compatible/responses",
    "api.messages.sdk.opencodeai": "@opencode/ai/providers/anthropic-compatible",
  });
  expect(deepseekTranslated.model.description).toBeUndefined();
  for (const deprecatedId of [
    "deepseek-ai/deepseek-v4.1-flash-1017",
    "thinkingmachines/inkling-2-mini",
    "google/gemma-4-12b",
  ]) {
    const dep = munito.parseModels({ data: [effortRow(deprecatedId, ["low", "high", "max"])] })[0]!;
    const depTranslated = munito.translateModel(dep, { existing: () => undefined, authored: () => undefined })!;
    if ("v2" in depTranslated) throw new Error("expected a v1-shaped model");
    expect(depTranslated.model.status).toBe("deprecated");
    expect(depTranslated.header).toContain("Deprecated 2026-12-22");
  }
  const abliterated = munito.parseModels({ data: [effortRow("munito/deepseek-v4.1-flash-1017-abliterated", ["none", "low", "high", "max"])] })[0]!;
  const abliteratedTranslated = munito.translateModel(abliterated, { existing: () => undefined, authored: () => undefined })!;
  if ("v2" in abliteratedTranslated) throw new Error("expected a v1-shaped model");
  expect(abliteratedTranslated.model).toMatchObject({
    base_model: "deepseek/deepseek-v4.1-flash-1017",
    name: "DeepSeek V4.1 Flash 1017 Abliterated",
    description: expect.stringContaining("Abliterated variant"),
    reasoning_options: [{ type: "effort", values: ["none", "low", "high", "max"] }],
  });
  expect(abliteratedTranslated.v2Set).toMatchObject({
    modalities: { input: expect.arrayContaining(["image/bmp", "image/tiff", "image/avif"]) },
    "api.responses.sdk.opencodeai": "@opencode/ai/providers/openai-compatible/responses",
    "api.messages.sdk.opencodeai": "@opencode/ai/providers/anthropic-compatible",
  });
});

test("Munito does not restate modalities that only differ in order from the lab", () => {
  const models = munito.parseModels({
    data: [{
      ...row("google/gemma-4-12b"),
      input_modalities: [
        {
          type: "text",
          supported_inputs: { max_context_length: { value: 32_768 } },
          pricing: [{ type: "prompt", unit: "token", cost_usd: "0.0000001" }],
        },
        {
          type: "image",
          supported_inputs: { formats: { values: ["image/png", "image/jpeg"] } },
        },
      ],
    }],
  });
  const translated = munito.translateModel(models[0]!, { existing: () => undefined, authored: () => undefined })!;
  if ("v2" in translated) throw new Error("expected a v1-shaped model");
  expect(translated.model.modalities).toBeUndefined();
  expect(translated.v2Set.modalities).toBeUndefined();
});

test("Munito fails closed when reasoning has no derivable controls", () => {
  const base = row("google/gemma-4-12b");
  const models = munito.parseModels({
    data: [{
      ...base,
      output_modalities: [{
        ...base.output_modalities[0],
        supported_parameters: { reasoning: { type: "boolean" } },
      }],
      passthrough_parameters: { chat_template_kwargs: { properties: {} } },
    }],
  });
  expect(() => munito.translateModel(models[0]!, { existing: () => undefined, authored: () => undefined }))
    .toThrow(MissingReasoningOptionsError);
});

test("Munito preserves hand-authored cache details", () => {
  const model = munito.parseModels({ data: [row("google/gemma-4-12b")] })[0]!;
  const translated = munito.translateModel(model, { existing: () => undefined, authored: () => undefined })!;
  if ("v2" in translated) throw new Error("expected a v1-shaped model");
  const setCache = translated.v2Set["capabilities.cache"] as (current: unknown) => unknown;
  const authored = { implicit: { ttl: ["5m"], min_tokens: 512 } };
  expect(setCache(authored)).toEqual(authored);
  expect(setCache(undefined)).toEqual({ implicit: true });
});

test("Munito sorts effort values low to high", () => {
  const base = row("google/gemma-4-12b");
  const models = munito.parseModels({
    data: [{
      ...base,
      output_modalities: [{
        ...base.output_modalities[0],
        supported_parameters: {
          reasoning: { type: "boolean" },
          reasoning_effort: { values: ["max", "low", "none", "unknown"] },
        },
      }],
    }],
  });
  const translated = munito.translateModel(models[0]!, { existing: () => undefined, authored: () => undefined })!;
  if ("v2" in translated) throw new Error("expected a v1-shaped model");
  expect(translated.model.reasoning_options).toEqual([{ type: "effort", values: ["none", "low", "max"] }]);
  expect(translated.v2Set["api.chat-completions.compatibility.reasoning_field"]).toBe("reasoning_content");
});

test("Munito keeps documented input formats the feed omits", () => {
  for (const [id, formats] of [
    ["zai-org/glm-5.3-flash", ["image/bmp", "image/avif", "video/quicktime", "video/x-msvideo"]],
    ["deepseek-ai/deepseek-v4.1-flash-1017", ["image/bmp", "image/avif"]],
  ] as const) {
    const models = munito.parseModels({ data: [row(id)] });
    const translated = munito.translateModel(models[0]!, { existing: () => undefined, authored: () => undefined })!;
    if ("v2" in translated) throw new Error("expected a v1-shaped model");
    expect(translated.v2Set).toMatchObject({ modalities: { input: expect.arrayContaining(formats) } });
  }
});

test("Munito does not report a catalogued feed model as missing", () => {
  const models = munito.parseModels({ data: [row("qwen/qwen3.8-27b"), row("newlab/unknown-chat")] });
  expect(munito.missingModelID?.(models[0]!)).toBeUndefined();
  expect(munito.missingModelID?.(models[1]!)).toBe("newlab/unknown-chat");
});

test("Munito keeps a generic kind for a modality without MIME formats", () => {
  const models = munito.parseModels({
    data: [{
      ...row("google/gemma-4-12b"),
      input_modalities: [
        {
          type: "text",
          supported_inputs: { max_context_length: { value: 32_768 } },
          pricing: [{ type: "prompt", unit: "token", cost_usd: "0.0000001" }],
        },
        { type: "image" },
      ],
    }],
  });
  const translated = munito.translateModel(models[0]!, { existing: () => undefined, authored: () => undefined })!;
  if ("v2" in translated) throw new Error("expected a v1-shaped model");
  expect(translated.v2Set.modalities).toEqual({ input: ["text", "image"], output: ["text"] });
});

test("Munito records a tier listed before the standard row and reports unknown IDs", () => {
  const models = munito.parseModels({
    data: [row("newlab/future-chat", "flex"), row("newlab/future-chat"), row("google/gemma-4-12b", "flex"), row("google/gemma-4-12b")],
  });
  expect(models.map((model) => model.id)).toEqual(["newlab/future-chat", "google/gemma-4-12b"]);
  // Base prices come from the standard row even when its tier row came first.
  expect(models[1]!.prices).toEqual({ input: 0.1, cached: 0.05, output: 0.3 });
  expect(models[1]!.tiers.flex).toEqual({ input: 0.1, cached: 0.05, output: 0.3 });
  expect(munito.missingModelID?.(models[0]!)).toBe("newlab/future-chat");
});

test("Munito skips a feed row without prices instead of failing", () => {
  const models = munito.parseModels({
    data: [{ id: "broken/model", name: "broken", input_modalities: [], output_modalities: [] }, row("google/gemma-4-12b")],
  });
  expect(models.map((model) => model.id)).toEqual(["google/gemma-4-12b"]);
});

test("Munito skips a malformed inventory payload instead of failing", () => {
  const models = munito.parseModels({
    data: [],
    inventory: [{ data: [{ id: "lightonai/lightonocr-3-4b", object: "model" }] }, { data: "not-a-list" }],
  });
  expect(models.map((model) => model.id)).toEqual(["lightonai/lightonocr-3-4b"]);
});
