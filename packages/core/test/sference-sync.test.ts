import { expect, test } from "bun:test";

import type { ExistingModel } from "../src/sync/index.js";
import { buildSferenceDecisionModel, buildSferenceModel, isRetired, reasoningOptionsFromCatalog, retirementStatus, sference, type SferenceModel } from "../src/sync/providers/sference.js";

// Mirrors the public https://api.sference.com/v1/models shape. Effort lists
// arrive highest first, like OpenRouter's `reasoning.supported_efforts`.
const catalogModel = (overrides: Partial<SferenceModel> = {}): SferenceModel => ({
  id: "deepseek-ai/DeepSeek-V4.1-Flash",
  object: "model",
  created: 1_712_345_678,
  owned_by: "sference",
  display_name: "DeepSeek V4.1 Flash",
  provider: "DeepSeek",
  modality: "text_generation",
  context_tokens: 1_048_576,
  capabilities: {
    thinking: {
      supported: true,
      mandatory: false,
      supported_efforts: ["max", "xhigh", "high", "medium", "low", "minimal", "none"],
      types: { enabled: { supported: true } },
    },
    tools: { supported: true },
    image_input: { supported: true },
    pdf_input: { supported: false },
  },
  pricing: {
    input_per_million_usd: 0.35,
    output_per_million_usd: 1.32,
    cached_input_per_million_usd: 0.03,
  },
  ...overrides,
});

const glm = (overrides: Partial<SferenceModel> = {}) =>
  catalogModel({
    id: "zai-org/GLM-5.3",
    display_name: "GLM 5.3",
    provider: "Zhipu",
    capabilities: {
      // The GLM-5.3 family always reasons: thinking-off is rejected with a 400.
      thinking: {
        supported: true,
        mandatory: true,
        supported_efforts: ["max", "xhigh", "high", "medium", "low", "minimal"],
        types: { enabled: { supported: true } },
      },
      tools: { supported: true },
      image_input: { supported: false },
      pdf_input: { supported: false },
    },
    pricing: { input_per_million_usd: 1.2, output_per_million_usd: 4.2, cached_input_per_million_usd: 0.26 },
    ...overrides,
  });

test("reasoningOptionsFromCatalog: `none` in the effort list is the off switch, so no toggle", () => {
  expect(
    reasoningOptionsFromCatalog({
      mandatory: false,
      supported_efforts: ["max", "xhigh", "high", "medium", "low", "minimal", "none"],
    }),
  ).toEqual([{ type: "effort", values: ["none", "minimal", "low", "medium", "high", "xhigh", "max"] }]);
});

test("reasoningOptionsFromCatalog: mandatory models get effort only, without `none`", () => {
  expect(
    reasoningOptionsFromCatalog({
      mandatory: true,
      supported_efforts: ["max", "xhigh", "high", "medium", "low", "minimal"],
    }),
  ).toEqual([{ type: "effort", values: ["minimal", "low", "medium", "high", "xhigh", "max"] }]);
});

test("reasoningOptionsFromCatalog: a non-mandatory list without `none` keeps the enable_thinking toggle", () => {
  expect(
    reasoningOptionsFromCatalog({ mandatory: false, supported_efforts: ["max", "high", "low"] }),
  ).toEqual([
    { type: "toggle" },
    { type: "effort", values: ["low", "high", "max"] },
  ]);
});

test("reasoningOptionsFromCatalog: a null list falls back to every level, `none` included", () => {
  // No allowlist means every level is accepted. The fallback list carries `none`,
  // which is the off switch, so no separate toggle is published.
  expect(reasoningOptionsFromCatalog({ mandatory: false, supported_efforts: null })).toEqual([
    { type: "effort", values: ["none", "minimal", "low", "medium", "high", "xhigh", "max"] },
  ]);
});

test("buildSferenceModel factors a catalog model onto its base_model", () => {
  const model = buildSferenceModel(catalogModel(), undefined, "deepseek/deepseek-v4.1-flash") as Record<string, unknown>;
  expect(model.base_model).toBe("deepseek/deepseek-v4.1-flash");
  // `name` and `reasoning` equal the lab entry and are stripped from the override.
  expect(model.name).toBeUndefined();
  expect(model.reasoning).toBeUndefined();
  // Pricing comes straight from the nested pricing object (already per-1M USD).
  expect(model.cost).toEqual({ input: 0.35, output: 1.32, cache_read: 0.03 });
  // Reasoning controls follow the catalog (`none` present => effort is the off switch).
  expect(model.reasoning_options).toEqual([
    { type: "effort", values: ["none", "minimal", "low", "medium", "high", "xhigh", "max"] },
  ]);
  // Reasoning arrives via the OpenAI-style reasoning_content field on chat.
  expect(model.interleaved).toEqual({ field: "reasoning_content" });
});

test("buildSferenceModel publishes effort-only controls for the always-reasoning GLM family", () => {
  const model = buildSferenceModel(glm(), undefined, "zhipuai/glm-5.3") as Record<string, unknown>;
  // `reasoning` equals the lab entry (supported = true) and is stripped.
  expect(model.reasoning).toBeUndefined();
  expect(model.reasoning_options).toEqual([
    { type: "effort", values: ["minimal", "low", "medium", "high", "xhigh", "max"] },
  ]);
});

test("buildSferenceModel does not publish a token budget for DeepSeek-V4.1's 1-100 effort scale", () => {
  // The integer reasoning_effort on V4.1 is an effort scale rendered into the
  // prompt, not a reasoning-token budget, so it stays out of reasoning_options.
  const model = buildSferenceModel(catalogModel(), undefined, "deepseek/deepseek-v4.1-flash") as Record<
    string,
    unknown
  >;
  const options = model.reasoning_options as Array<{ type: string }>;
  expect(options.some((option) => option.type === "budget_tokens")).toBe(false);
});

test("buildSferenceModel overrides modalities when the catalog is narrower than base", () => {
  // GLM-5.3 metadata is text-only too, so nothing is written; a model whose
  // base declares images but whose catalog flags say text-only must override.
  const model = buildSferenceModel(glm(), undefined, "zhipuai/glm-5.3") as Record<string, unknown>;
  expect(model.modalities).toBeUndefined();
  expect(model.attachment).toBeUndefined();

  const narrower = buildSferenceModel(
    catalogModel({
      capabilities: { ...catalogModel().capabilities, image_input: { supported: false } },
    }),
    undefined,
    "deepseek/deepseek-v4.1-flash",
  ) as Record<string, unknown>;
  expect(narrower.modalities).toEqual({ input: ["text"] });
  expect(narrower.attachment).toBe(false);
});

test("buildSferenceModel writes a full inline model when no base_model matches", () => {
  const model = buildSferenceModel(
    catalogModel({ id: "custom-org/Custom-Model", display_name: "Custom Model", provider: null }),
    undefined,
    undefined,
  ) as Record<string, unknown>;
  expect(model.base_model).toBeUndefined();
  expect(model.name).toBe("Custom Model");
  expect((model.cost as Record<string, unknown>).input).toBe(0.35);
  expect(model.reasoning).toBe(true);
  expect(model.release_date).toBe(new Date().toISOString().slice(0, 10));
});

test("buildSferenceModel skips reasoning controls for non-reasoning models", () => {
  const model = buildSferenceModel(
    catalogModel({
      capabilities: {
        thinking: { supported: false, mandatory: false, supported_efforts: null },
        tools: { supported: true },
        image_input: { supported: false },
        pdf_input: { supported: false },
      },
    }),
    undefined,
    "deepseek/deepseek-v4.1-flash",
  ) as Record<string, unknown>;
  expect(model.reasoning_options).toBeUndefined();
  expect(model.reasoning).toBe(false);
  expect(model.interleaved).toBeUndefined();
});

test("buildSferenceModel falls back to existing cost when pricing is absent", () => {
  const model = buildSferenceModel(
    { ...catalogModel(), pricing: null },
    { cost: { input: 0.14, output: 1 } },
    "deepseek/deepseek-v4.1-flash",
  ) as Record<string, unknown>;
  expect(model.cost).toEqual({ input: 0.14, output: 1 });
});

test("buildSferenceModel writes context but lets output inherit from base", () => {
  // The platform publishes no per-model output cap (workers clamp max_tokens to
  // context - prompt), so output is left unset and inherits from the base.
  const model = buildSferenceModel(glm(), undefined, "zhipuai/glm-5.3") as Record<string, unknown>;
  expect(model.limit).toEqual({ context: 1_048_576 });
});

test("buildSferenceModel leaves limit unset when the catalog omits context", () => {
  const model = buildSferenceModel(
    { ...catalogModel(), context_tokens: null },
    undefined,
    "deepseek/deepseek-v4.1-flash",
  ) as Record<string, unknown>;
  expect(model.limit).toBeUndefined();
});

test("buildSferenceModel writes sference's context when it exceeds the lab's", () => {
  // The lab file says 1_000_000; sference serves the full 1 MiB window
  // (context_tokens = 1_048_576), which is a real override and must be written.
  const model = buildSferenceModel(
    catalogModel(),
    { limit: { context: 1_048_576, output: 32_768 } },
    "deepseek/deepseek-v4.1-flash",
  ) as Record<string, unknown>;
  // Output is never written (no per-model cap): it inherits from base.
  expect(model.limit).toEqual({ context: 1_048_576 });
});

test("buildSferenceModel preserves existing hand-authored metadata", () => {
  const existing: Partial<ExistingModel> = {
    knowledge: "2025-05",
    limit: { context: 1_048_576, input: 900_000, output: 384_000 },
    interleaved: { field: "reasoning_content" },
    base_model_omit: ["limit.input"],
  };
  const model = buildSferenceModel(catalogModel(), existing, "deepseek/deepseek-v4.1-flash");
  expect("base_model_omit" in model && model.base_model_omit).toEqual(["limit.input"]);
  expect("interleaved" in model && model.interleaved).toEqual({ field: "reasoning_content" });
});

test("buildSferenceModel does not treat `created` as a release date", () => {
  // `created` is int(time.time()) at request time. For a factored model the
  // release date inherits from base metadata; for an inline model it is the
  // catalog's `released`, else today.
  const factored = buildSferenceModel(
    { ...catalogModel(), created: 1_712_345_678, released: "2026-09-10" },
    undefined,
    "deepseek/deepseek-v4.1-flash",
    "2026-12-27",
  ) as Record<string, unknown>;
  expect(factored.release_date).toBeUndefined();

  const inline = buildSferenceModel(
    { ...catalogModel(), id: "custom-org/Custom", released: null },
    undefined,
    undefined,
    "2026-12-27",
  ) as Record<string, unknown>;
  expect(inline.release_date).toBe("2026-12-27");
});

test("translateModel skips rows that are neither chat nor decision models", () => {
  const context = { existing: () => undefined, authored: () => undefined, v2: () => undefined };
  expect(sference.translateModel({ ...catalogModel(), modality: "text_embedding" }, context)).toBeUndefined();
  // Reasoning models translate without ceremony now that controls are catalog-owned.
  expect(sference.translateModel(glm(), context)?.id).toBe("zai-org/GLM-5.3");
});

test("buildSferenceDecisionModel writes a v2-only System One document from the catalog", () => {
  const doc = buildSferenceDecisionModel(
    { ...catalogModel(), id: "Cloudflare/clef", display_name: "Clef 27B", modality: "decisions", pricing: { input_per_million_usd: 0.24, output_per_million_usd: 0, cached_input_per_million_usd: null } },
    undefined,
    "cloudflare/clef",
  )!;
  expect(doc).toMatchObject({
    schema: 2,
    v2_only: true,
    base_model: "cloudflare/clef",
    cost: { text: { input: { price: 0.24 }, output: { price: 0 } } },
    api: { systemone: { compatibility: { media_input: "root" } } },
  });
  // type, modalities, limits and the display name come from the lab entry, not
  // the host: every other host of these models keeps the lab name.
  expect(doc.name).toBeUndefined();
  expect(doc.type).toBeUndefined();
  expect(doc.modalities).toBeUndefined();
  expect(doc.limit).toBeUndefined();
});

test("buildSferenceDecisionModel keeps hand-authored status and multipliers", () => {
  const doc = buildSferenceDecisionModel(
    { ...catalogModel(), id: "Cloudflare/clef", display_name: "Clef 27B", modality: "decisions", pricing: { input_per_million_usd: 0.24, output_per_million_usd: 0 } },
    { status: "deprecated", cost: { multipliers: [{ when: { utc_hours: { gte: "21:00" } } }] } } as never,
    "cloudflare/clef",
  )!;
  expect(doc.status).toBe("deprecated");
  expect((doc.cost as { multipliers: unknown[] }).multipliers).toHaveLength(1);
});

test("retirement: a future retires_on deprecates, a past one retires", () => {
  expect(retirementStatus("2099-01-01", "2026-12-26")).toBe("deprecated");
  expect(retirementStatus("2026-12-25", "2026-12-26")).toBeUndefined();
  expect(retirementStatus(null, "2026-12-26")).toBeUndefined();
  expect(isRetired({ retires_on: "2026-12-25" }, "2026-12-26")).toBe(true);
  expect(isRetired({ retires_on: "2026-12-27" }, "2026-12-26")).toBe(false);
  expect(isRetired({ retires_on: null }, "2026-12-26")).toBe(false);
});

test("a retired row is not translated and is reported by retiredIDs", () => {
  const context = { existing: () => undefined, authored: () => undefined, v2: () => undefined };
  const retired = { ...glm(), retires_on: "2020-01-01" };
  expect(sference.translateModel(retired, context)).toBeUndefined();
  expect(sference.retiredIDs?.([retired, glm()])).toEqual([retired.id]);
});

test("buildSferenceDecisionModel refuses to guess a decision model with no lab entry", () => {
  expect(buildSferenceDecisionModel({ ...catalogModel(), modality: "decisions" }, undefined, undefined)).toBeUndefined();
});
