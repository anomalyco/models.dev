import { expect, test } from "bun:test";

import { buildEmpiriolabsModel, empiriolabs, resolveEmpiriolabsBaseModel } from "../src/sync/providers/empiriolabs.js";

test.each([
  {
    name: "toggle-only",
    parameters: [{ name: "enable_thinking" }],
    expected: [{ type: "toggle" }],
  },
  {
    name: "toggle and effort without none",
    parameters: [
      { name: "enable_thinking" },
      { name: "reasoning_effort", options: ["low", "high"] },
    ],
    expected: [{ type: "toggle" }, { type: "effort", values: ["low", "high"] }],
  },
  {
    name: "effort with none instead of a redundant toggle",
    parameters: [
      { name: "enable_thinking" },
      { name: "reasoning_effort", options: ["none", "low", "high"] },
    ],
    expected: [{ type: "effort", values: ["none", "low", "high"] }],
  },
  {
    name: "effort with none preserves the reasoning budget",
    parameters: [
      { name: "enable_thinking" },
      { name: "reasoning_effort", options: ["none", "low", "high"] },
      { name: "thinking_budget", min: 1_024, max: 32_768 },
    ],
    expected: [
      { type: "effort", values: ["none", "low", "high"] },
      { type: "budget_tokens", min: 1_024, max: 32_768 },
    ],
  },
])("syncs EmpirioLabs reasoning controls: $name", ({ parameters, expected }) => {
  const model = buildEmpiriolabsModel({
    id: "qwen3-5-9b",
    context_length: 262_144,
    capabilities: { reasoning: true },
    supported_parameters: parameters,
  }, undefined);

  expect(model).toMatchObject({ reasoning_options: expected });
});

test("resolves existing lab metadata without a hardcoded map", () => {
  expect(resolveEmpiriolabsBaseModel("muse-glimmer-30b")).toBe("meta/muse-glimmer-30b");
  expect(resolveEmpiriolabsBaseModel("muse-spark-1-2")).toBe("meta/muse-spark-1.2");
  expect(resolveEmpiriolabsBaseModel("muse-spark-1-1")).toBe("meta/muse-spark-1.1");
  expect(resolveEmpiriolabsBaseModel("seed-2-1-turbo")).toBe("bytedance-seed/seed-2.1-turbo");
  expect(resolveEmpiriolabsBaseModel("seed-2-0-code")).toBe("bytedance-seed/seed-2.0-code");
  expect(resolveEmpiriolabsBaseModel("seed-2-0-lite")).toBe("bytedance-seed/seed-2.0-lite");
  expect(resolveEmpiriolabsBaseModel("seed-2-0-mini")).toBe("bytedance-seed/seed-2.0-mini");
  expect(resolveEmpiriolabsBaseModel("seed-2-0-pro")).toBe("bytedance-seed/seed-2.0-pro");
  expect(resolveEmpiriolabsBaseModel("qwen3-8-max")).toBe("alibaba/qwen3.8-max");
});

test("maps versioned slugs onto the undated canonical when needed", () => {
  expect(resolveEmpiriolabsBaseModel("fugu-ultra-v1-1")).toBe("sakana/fugu-ultra");
  expect(resolveEmpiriolabsBaseModel("fugu-ultra-v1-0")).toBe("sakana/fugu-ultra");
});

test("keeps true filename aliases", () => {
  expect(resolveEmpiriolabsBaseModel("mistral-medium-3")).toBe("mistral/mistral-medium-2505");
  expect(resolveEmpiriolabsBaseModel("mistral-small-4")).toBe("mistral/mistral-small-2603");
});

test("resolves a non-alias Mistral id through the mistralai prefix", () => {
  expect(resolveEmpiriolabsBaseModel("mistral-small-2603")).toBe("mistral/mistral-small-2603");
});

test("does not invent lab metadata when none exists", () => {
  expect(resolveEmpiriolabsBaseModel("deepreasoning")).toBeUndefined();
  expect(resolveEmpiriolabsBaseModel("nova-pro-9-0")).toBeUndefined();
  expect(resolveEmpiriolabsBaseModel("muse-glimmer-9-9-30b", "unknown/weights")).toBeUndefined();
});

test.each([
  ["nova-lite-1-0", "amazon/nova-lite-v1"],
  ["nova-micro-1-0", "amazon/nova-micro-v1"],
  ["nova-pro-1-0", "amazon/nova-pro-v1"],
  ["nova-lite-2", "amazon/nova-2-lite-v1"],
  ["glm-4-6v-flashx", "zhipuai/glm-4.6v-flash"],
  ["stepaudio-2-5-chat", "stepfun/stepaudio-2.5-chat"],
  ["stepaudio-3-chat", "stepfun/stepaudio-3-chat"],
  ["qwen-audio-3-1-understanding", "alibaba/qwen-audio-3.1-understanding"],
  ["ernie-5-5-flash-preview", "baidu/ernie-5.5-flash-preview"],
  ["ernie-light-dt-1-0", "baidu/ernie-light-dt-1.0"],
  ["unlimited-svg", "baidu/unlimited-svg"],
] as const)("resolves %s to %s", (id, lab) => {
  expect(resolveEmpiriolabsBaseModel(id)).toBe(lab);
});

test("links weights without stripping a size from unrelated model IDs", () => {
  const [source] = empiriolabs.parseModels({ data: [{
    id: "muse-glimmer-1-5-30b",
    category: "text",
    features: ["cache"],
    hugging_face_id: "meta-models/Muse-Glimmer-1.5-30B-NVFP4",
    context_length: 1_048_576,
    max_output_tokens: 32_768,
    pricing: { prompt: "0.00000015", completion: "0.0000006", input_cache_read: "0.000000012" },
  }] });
  const context = { existing: () => undefined, authored: () => undefined };
  expect(empiriolabs.translateModel(source!, context)?.model).toMatchObject({
    base_model: "meta/muse-glimmer-1.5",
    limit: { output: 32_768 },
    cost: { input: 0.15, output: 0.6, cache_read: 0.012 },
  });
});

test("a new unmapped chat goes to missing-model review, variants and other categories stay out", () => {
  const models = empiriolabs.parseModels({ data: [
    { id: "new-chat", category: "text", hugging_face_id: null, context_length: 4096 },
    { id: "new-chat:fast", category: "text" },
    { id: "new-video", category: "video" },
  ] });
  const context = { existing: () => undefined, authored: () => undefined };
  expect(models).toHaveLength(1);
  expect(empiriolabs.translateModel(models[0]!, context)).toBeUndefined();
  expect(empiriolabs.missingModelID(models[0]!)).toBe("new-chat");
});

test("skips per-request-only models without reporting them as missing", () => {
  const context = { existing: () => undefined, authored: () => undefined };
  const fee = { prompt: "0", completion: "0", request: "0.0019" };
  const row = { id: "mistral-small-3-1", context_length: 89_587, pricing: fee };
  for (const model of [row, { ...row, id: "unknown", pricing: [fee] }]) {
    expect(empiriolabs.translateModel(model, context)).toBeUndefined();
    expect(empiriolabs.sourceID(model)).toBeUndefined();
    expect(empiriolabs.missingModelID(model)).toBeUndefined();
  }
  const free = empiriolabs.translateModel({ ...row, pricing: { ...fee, request: "0" } }, context);
  expect(free?.model.cost).toMatchObject({ input: 0, output: 0 });
  const priced = { ...row, pricing: { ...fee, prompt: "0.000001" } };
  expect(empiriolabs.translateModel(priced, context)?.model.cost?.input).toBe(1);
});

test("defaults only new preview IDs to beta and respects deprecation", () => {
  const preview = { id: "ernie-5-5-flash-preview", context_length: 1_048_576 };
  expect(buildEmpiriolabsModel(preview, undefined)?.status).toBe("beta");
  expect(buildEmpiriolabsModel(preview, { status: "alpha" })?.status).toBe("alpha");
  expect(buildEmpiriolabsModel(preview, {})?.status).toBeUndefined();
  expect(buildEmpiriolabsModel({ ...preview, deprecated: true }, undefined)?.status).toBe("deprecated");
  expect(buildEmpiriolabsModel({ ...preview, id: "nova-lite-2" }, undefined)?.status).toBeUndefined();
});

test("only publishes cache prices with a feature or cache pricing row, across all tiers", () => {
  const tier = { prompt: "0.000001", completion: "0.000002", input_cache_read: "0.000001" };
  const row = { id: "qwen3-6-flash", context_length: 262_144, pricing: [tier, { ...tier, min_context: 32_768 }] };
  const cost = buildEmpiriolabsModel(row, undefined)?.cost;
  expect(cost?.input).toBe(1);
  expect(cost?.cache_read).toBeUndefined();
  expect(cost?.tiers?.[0]?.cache_read).toBeUndefined();
  for (const signal of [
    { features: ["cache"] }, { features: ["prompt_cache"] },
    { pricing_rows: [{ label: "Implicit cache read" }] }, { pricing_rows: [{ label: "Cached input" }] },
  ]) {
    const cached = buildEmpiriolabsModel({ ...row, ...signal }, undefined)?.cost;
    expect(cached?.cache_read).toBe(1);
    expect(cached?.tiers?.[0]?.cache_read).toBe(1);
  }
});

test("represents file and document inputs as a single PDF modality", () => {
  const model = buildEmpiriolabsModel({
    id: "qwen3-5-9b",
    context_length: 262_144,
    input_modalities: ["text", "document", "file"],
  }, undefined);
  expect(model?.modalities?.input).toEqual(["text", "pdf"]);
});

test("keeps model facts off base_model files", () => {
  const model = buildEmpiriolabsModel({
    id: "kimi-k2-6",
    context_length: 256_000,
    model_released_at: "2026-06-12",
    capabilities: { reasoning: true },
  }, {
    base_model: "moonshotai/kimi-k2.6",
    last_updated: "2026-06-12",
    family: "kimi",
    knowledge: "2020-01",
    open_weights: false,
  });

  expect(model).toMatchObject({ base_model: "moonshotai/kimi-k2.6" });
  for (const key of ["release_date", "last_updated", "family", "knowledge", "open_weights"]) {
    expect(model).not.toHaveProperty(key);
  }
});

test("syncs structured output, deprecation and effort order from the catalog", () => {
  const model = buildEmpiriolabsModel({
    id: "minimax-m3",
    context_length: 1_000_000,
    structured_output: "none",
    deprecated: true,
    capabilities: { reasoning: true },
    supported_parameters: [{ name: "reasoning_effort", options: ["high", "none", "low"] }],
  }, { base_model: "minimax/MiniMax-M3", structured_output: true });
  const jsonMode = buildEmpiriolabsModel({
    id: "glm-5-2",
    context_length: 1_000_000,
    structured_output: "json_object",
  }, { base_model: "zhipuai/glm-5.2" });

  expect(model).toMatchObject({
    structured_output: false,
    status: "deprecated",
    reasoning_options: [{ type: "effort", values: ["none", "low", "high"] }],
  });
  expect(jsonMode).toMatchObject({ structured_output: true });
});

test("syncs the catalog's cache feature into v2 files only", () => {
  const context = { existing: () => undefined, authored: () => undefined };
  const cached = empiriolabs.translateModel({
    id: "glm-5-1",
    context_length: 202_752,
    features: ["prompt_cache"],
  }, context);
  const uncached = empiriolabs.translateModel({ id: "glm-5-1", context_length: 202_752 }, context);

  const cache = (cached as { v2Set: Record<string, (current: unknown) => unknown> }).v2Set["capabilities.cache"]!;
  expect(cache(undefined)).toEqual({ implicit: true });
  expect(cache(false)).toEqual({ implicit: true });
  expect(cache({ explicit: { ttl: ["5m"] } })).toEqual({ explicit: { ttl: ["5m"] } });
  expect(uncached && "v2Set" in uncached ? uncached.v2Set : undefined).toBeUndefined();
});

test("uses the host's controls even when the lab or an older listing has more", () => {
  const context = { existing: () => ({ base_model: "minimax/MiniMax-M3", temperature: true }), authored: () => undefined };
  const row = empiriolabs.translateModel({
    id: "minimax-m3", context_length: 1_048_576, supported_parameters: [], features: [],
  }, context);
  expect(row?.model.temperature).toBe(false);
  expect(row?.v2Set?.["capabilities.top_p"]).toBe(false);
  expect(row?.unsupported).toContain("capabilities.cache");
});

test("preserves non-batch prices and distinguishes full-price batches from no batch", () => {
  const context = { existing: () => undefined, authored: () => undefined };
  const model = { id: "nova-lite-2", context_length: 1_000_000, batch_supported: "batch" };
  const batch = (pct: number, supported = true) =>
    empiriolabs.translateModel({ ...model, batch_supported: supported ? "batch" : null, batch_discount_pct: pct }, context)?.v2Set;
  const row = batch(35);
  const multipliers = row?.["cost.multipliers"] as (current: unknown) => unknown;
  const extra = { when: { region: { equals: "us" } }, factor: 2 };
  expect(multipliers([extra])).toEqual([extra, { when: { batch: { equals: true } }, factor: { text: 0.65 } }]);
  expect(batch(0)?.["capabilities.batch"]).toBe(true);
  expect(batch(0, false)?.["capabilities.batch"]).toBeUndefined();
});

test("adding PDF keeps the lab's exact image and video formats", () => {
  const context = { existing: () => undefined, authored: () => undefined };
  const row = empiriolabs.translateModel({
    id: "seed-2-0-code",
    context_length: 256_000,
    input_modalities: ["text", "image", "video", "document"],
  }, context);
  const resolve = row?.v2Set?.["modalities.input"] as (values: string[]) => string[];
  const exact = resolve(["text", "image", "video", "application/pdf"]);
  expect(exact).toContain("image/png");
  expect(exact).toContain("video/mp4");
  expect(exact).toContain("application/pdf");
  expect(exact).not.toContain("image");
  expect(exact).not.toContain("video");
  expect(resolve(exact)).toEqual(exact);
});

test("documents the actual reasoning controls and effort order in new headers", () => {
  const context = { existing: () => undefined, authored: () => undefined };
  const row = { id: "ernie-light-dt-1-0", context_length: 1_048_576, features: ["reasoning"] };
  const effort = { name: "reasoning_effort", options: ["max", "low", "high"] };
  const toggle = { name: "enable_thinking" };
  const budget = { name: "thinking_budget" };
  const model = empiriolabs.translateModel({ ...row, supported_parameters: [toggle, effort] }, context);
  expect(model?.header).toBe("# Toggle: enable_thinking = true|false\n# Effort: reasoning_effort = low|high|max\n");
  const withOff = { ...effort, options: ["high", "none"] };
  const off = empiriolabs.translateModel({ ...row, supported_parameters: [toggle, withOff, budget] }, context);
  expect(off?.header).toBe("# Effort: reasoning_effort = none|high\n# Budget: thinking_budget (integer reasoning tokens)\n");
  expect(empiriolabs.translateModel(row, context)?.header).toBeUndefined();
});
