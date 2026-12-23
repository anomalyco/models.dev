import { expect, test } from "bun:test";

import { syncProviderMatrix } from "../src/sync/index.js";
import { MissingReasoningOptionsError } from "../src/sync/missing-reasoning-options.js";
import {
  CatalogResponse,
  contextTiers,
  fetchOrcaRouterModels,
  isChatModel,
  orcaRouterBaseModel,
  orcarouter,
  orcaRouterReasoning,
  peakMultipliers,
  PricingResponse,
  type OrcaRouterModel,
} from "../src/sync/providers/orcarouter.js";

function model(overrides: Partial<OrcaRouterModel> = {}): OrcaRouterModel {
  return {
    id: "qwen/qwen3-max-preview",
    context_length: 262_144,
    architecture: { input_modalities: ["text"], output_modalities: ["text"] },
    pricing: { prompt: "0.0000008610", completion: "0.0000034410" },
    top_provider: { max_completion_tokens: 65_536 },
    ...overrides,
  } as OrcaRouterModel;
}

const none = { existing: () => undefined, authored: () => undefined };

test("OrcaRouter is registered for scheduled sync and reads both public endpoints without credentials", async () => {
  expect(syncProviderMatrix().include.some((entry) => entry.provider === orcarouter.id)).toBe(true);
  const requests: Request[] = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    requests.push(new Request(input.toString(), init));
    return Response.json({ data: [] });
  }) as unknown as typeof fetch;
  await fetchOrcaRouterModels(fetcher);
  expect(requests.map((request) => request.url).sort()).toEqual([
    "https://api.orcarouter.ai/api/pricing",
    "https://api.orcarouter.ai/api/v1/models",
  ]);
  expect(requests.every((request) => request.headers.get("authorization") === null)).toBe(true);

  const unavailable = (async () => new Response("Unavailable", { status: 503 })) as unknown as typeof fetch;
  expect(fetchOrcaRouterModels(unavailable)).rejects.toThrow("503");
});

test("truncated, duplicate and malformed catalogs fail before any writes", () => {
  const many = Array.from({ length: 20 }, (_, index) => model({ id: `qwen/model-${index}` }));
  expect(() => CatalogResponse.parse({ data: many.slice(0, 5) })).toThrow("truncated catalog");
  expect(() => CatalogResponse.parse({ data: [...many, many[0]] })).toThrow("duplicate model IDs");
  expect(() => CatalogResponse.parse({ data: [...many.slice(1), model({ pricing: { prompt: "1e-7", completion: "0" } })] }))
    .toThrow();
  expect(CatalogResponse.parse({ data: many }).data).toHaveLength(20);
});

test("only priced text-output rows sync; routers and media generators are left alone", () => {
  expect(isChatModel(model())).toBe(true);
  expect(isChatModel(model({ id: "orcarouter/auto", pricing: { prompt: "-1", completion: "-1" } }))).toBe(false);
  expect(isChatModel(model({ architecture: { input_modalities: ["text", "image"], output_modalities: ["image", "text"] } })))
    .toBe(false);
  expect(orcarouter.sourceID!(model({ id: "orcarouter/fusion" }))).toBeUndefined();
});

test("host namespaces resolve to lab files", () => {
  expect(orcaRouterBaseModel("grok/grok-4.7")).toBe("xai/grok-4.7");
  expect(orcaRouterBaseModel("kimi/kimi-k3.1-pro")).toBe("moonshotai/kimi-k3.1-pro");
  expect(orcaRouterBaseModel("anthropic/claude-opus-5.5")).toBe("anthropic/claude-opus-5-5");
  expect(orcaRouterBaseModel("orcarouter/auto")).toBeUndefined();
});

test("context tiers start above min_prompt_tokens and skip bands priced like the one before", () => {
  const tiered = model({
    pricing: {
      prompt: "0.0000008610",
      completion: "0.0000034410",
      overrides: [
        { min_prompt_tokens: 128_000, prompt: "0.0000021510", completion: "0.0000086020" },
        { min_prompt_tokens: 32_000, prompt: "0.0000014340", completion: "0.0000057350" },
        { min_prompt_tokens: 256_000, prompt: "0.0000021510", completion: "0.0000086020" },
      ],
    },
  });
  expect(contextTiers(tiered)).toEqual([
    { tier: { type: "context", size: 32_000 }, input: 1.434, output: 5.735 },
    { tier: { type: "context", size: 128_000 }, input: 2.151, output: 8.602 },
  ]);
  expect(contextTiers(model())).toBeUndefined();
});

test("peak windows become one UTC multiplier per factor", () => {
  const ratios = {
    model_name: "deepseek/deepseek-v4.1-flash",
    model_ratio: 0.075,
    timed_pricing: {
      timezone: "UTC" as const,
      windows: [{ start: "01:00", end: "04:00", multiplier: 2 }, { start: "06:00", end: "10:00", multiplier: 2 }],
    },
  };
  expect(peakMultipliers(ratios)).toEqual([{
    when: {
      any: [
        { all: [{ utc_hours: { gte: "01:00" } }, { utc_hours: { lt: "04:00" } }] },
        { all: [{ utc_hours: { gte: "06:00" } }, { utc_hours: { lt: "10:00" } }] },
      ],
    },
    factor: 2,
  }]);
  expect(peakMultipliers(undefined)).toBeUndefined();
});

// The rows that broke the 2026-12-18 sync (https://api.orcarouter.ai/api/pricing): DeepSeek V4.1 Flash's
// peak windows apply Monday to Friday only.
const weekdayRows = [
  {
    model_name: "deepseek/deepseek-v4.1-flash",
    timed_pricing: { timezone: "UTC", windows: [{ start: "01:00", end: "04:00", multiplier: 2, days: ["mon", "tue", "wed", "thu", "fri"] }, { start: "06:00", end: "10:00", multiplier: 2, days: ["mon", "tue", "wed", "thu", "fri"] }] },
  },
  {
    model_name: "deepseek/deepseek-v4.1-flash-1017",
    timed_pricing: { timezone: "UTC", windows: [{ start: "01:00", end: "04:00", multiplier: 2, days: ["mon", "tue", "wed", "thu", "fri"] }, { start: "06:00", end: "10:00", multiplier: 2, days: ["mon", "tue", "wed", "thu", "fri"] }] },
  },
];

test("a peak window's days become a utc_days condition on the multiplier", () => {
  const pricing = PricingResponse.parse({
    data: [...weekdayRows, ...Array.from({ length: 20 }, (_, at) => ({ model_name: `filler/${at}`, model_ratio: 1 }))]
      .map((row) => ({ model_ratio: 0.075, ...row })),
  });
  for (const ratios of pricing.data.slice(0, 2)) {
    expect(peakMultipliers(ratios)).toEqual([{
      when: {
        utc_days: { in: ["mon", "tue", "wed", "thu", "fri"] },
        any: [
          { all: [{ utc_hours: { gte: "01:00" } }, { utc_hours: { lt: "04:00" } }] },
          { all: [{ utc_hours: { gte: "06:00" } }, { utc_hours: { lt: "10:00" } }] },
        ],
      },
      factor: 2,
    }]);
  }
});

test("windows of one factor with different days keep their own utc_days", () => {
  const ratios = {
    model_name: "example/mixed",
    model_ratio: 1,
    timed_pricing: {
      timezone: "UTC" as const,
      windows: [
        { start: "01:00", end: "04:00", multiplier: 2, days: ["fri", "mon"] as ("mon" | "fri")[] },
        { start: "06:00", end: "10:00", multiplier: 2 },
      ],
    },
  };
  expect(peakMultipliers(ratios)).toEqual([{
    when: {
      any: [
        { all: [{ utc_days: { in: ["mon", "fri"] } }, { all: [{ utc_hours: { gte: "01:00" } }, { utc_hours: { lt: "04:00" } }] }] },
        { all: [{ utc_hours: { gte: "06:00" } }, { utc_hours: { lt: "10:00" } }] },
      ],
    },
    factor: 2,
  }]);
});

test("peak window days that can't be represented exactly throw", () => {
  const row = (window: Record<string, unknown>) => ({ model_name: "example/x", model_ratio: 1, timed_pricing: { timezone: "UTC", windows: [window] } });
  const filler = Array.from({ length: 20 }, (_, at) => ({ model_name: `filler/${at}`, model_ratio: 1 }));
  expect(() => PricingResponse.parse({ data: [row({ start: "01:00", end: "04:00", multiplier: 2, days: ["monday"] }), ...filler] })).toThrow();
  expect(() => PricingResponse.parse({ data: [row({ start: "01:00", end: "04:00", multiplier: 2, days: [] }), ...filler] })).toThrow();
  expect(() => peakMultipliers(row({ start: "22:00", end: "02:00", multiplier: 2, days: ["mon"] }) as never)).toThrow("crosses midnight");
  expect(() => peakMultipliers(row({ start: "01:00", end: "04:00", multiplier: 2, days: ["mon", "mon"] }) as never)).toThrow("repeats a day");
});

test("a new model is priced from the catalog, with cache write from the pricing ratio and float noise rounded", () => {
  const translated = orcarouter.translateModel(model({
    id: "qwen/qwen3-vl-8b-instruct",
    context_length: 131_072,
    architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
    pricing: { prompt: "0.00000018", completion: "0.0000006999999996", input_cache_read: "0.000000018" },
    ratios: { model_name: "qwen/qwen3-vl-8b-instruct", model_ratio: 0.09, create_cache_ratio: 1.25 },
  }), none);
  expect(translated && "model" in translated ? translated.model : undefined).toMatchObject({
    base_model: "alibaba/qwen3-vl-8b-instruct",
    cost: { input: 0.18, output: 0.7, cache_read: 0.018, cache_write: 0.225 },
    limit: { context: 131_072 },
  });
});

test("a new reasoning model without stated controls waits for researched ones", () => {
  expect(() => orcarouter.translateModel(model({ id: "openai/gpt-6.2-sol" }), none))
    .toThrow(MissingReasoningOptionsError);
  // A switchable model that names no way to switch it off isn't enough either.
  expect(() => orcarouter.translateModel(model({
    id: "openai/gpt-6.2-sol",
    reasoning: { mandatory: false, supported_efforts: ["low", "high"] },
  }), none)).toThrow(MissingReasoningOptionsError);
});

test("the host's reasoning object becomes the catalog's controls", () => {
  expect(orcaRouterReasoning({ mandatory: false, supported_efforts: ["high", "none", "low"] })?.options)
    .toEqual([{ type: "effort", values: ["none", "low", "high"] }]);
  const toggled = orcaRouterReasoning({ mandatory: false, supported_efforts: ["low", "high", "max"], toggle_field: "thinking.type" });
  expect(toggled?.options).toEqual([{ type: "toggle" }, { type: "effort", values: ["low", "high", "max"] }]);
  expect(toggled?.header).toContain("# Toggle: thinking.type");
  expect(orcaRouterReasoning({ mandatory: false, supported_efforts: [], toggle_field: "thinking.type" })?.options)
    .toEqual([{ type: "toggle" }]);
  expect(orcaRouterReasoning({ mandatory: true, supported_efforts: ["low", "high"] })?.options)
    .toEqual([{ type: "effort", values: ["low", "high"] }]);
  expect(orcaRouterReasoning({ mandatory: true })?.options).toEqual([]);
  expect(orcaRouterReasoning({ mandatory: true, supported_efforts: ["none", "high"] })).toBeUndefined();
  expect(orcaRouterReasoning(undefined)).toBeUndefined();
});

test("a new reasoning model with stated controls is created with them", () => {
  const created = orcarouter.translateModel(model({
    id: "openai/gpt-6.2-sol",
    pricing: { prompt: "0.000002", completion: "0.00001" },
    reasoning: { mandatory: false, supported_efforts: ["none", "low", "medium", "high"] },
  }), none);
  if (created === undefined || !("model" in created)) throw new Error("expected a created model");
  expect((created.model as { reasoning_options?: unknown }).reasoning_options)
    .toEqual([{ type: "effort", values: ["none", "low", "medium", "high"] }]);
  expect(created.header).toContain("reasoning_effort = none|low|medium|high");

  const withField = orcarouter.translateModel(model({
    id: "kimi/kimi-k3.1-pro",
    pricing: { prompt: "0.000002", completion: "0.00001" },
    reasoning: { mandatory: true, supported_efforts: ["low", "high", "max"], reasoning_field: "reasoning_content" },
  }), none);
  if (withField === undefined || !("model" in withField)) throw new Error("expected a created model");
  expect((withField.model as { interleaved?: unknown }).interleaved).toEqual({ field: "reasoning_content" });
});

test("an existing file keeps its curated fields and service-tier multipliers; its prices follow the host", () => {
  const existing = {
    base_model: "openai/gpt-6.2-sol",
    status: "deprecated" as const,
    experimental: { modes: { fast: { provider: { body: { service_tier: "priority" } } } } },
    cost: { input: 1, output: 2, cache_write: 2.5 },
  };
  const translated = orcarouter.translateModel(
    model({ id: "openai/gpt-6.2-sol", pricing: { prompt: "0.000002", completion: "0.00001" } }),
    { existing: () => existing as never, authored: () => existing as never },
  );
  if (translated === undefined || !("model" in translated)) throw new Error("expected a synced model");
  expect(translated.model).toMatchObject({
    status: "deprecated",
    experimental: existing.experimental,
    cost: { input: 2, output: 10 },
  });
  // The host lists no cache write ratio for this route, so the file's old write price goes.
  expect((translated.model as { cost?: { cache_write?: number } }).cost?.cache_write).toBeUndefined();
  const multipliers = translated.v2Set?.["cost.multipliers"] as (current: unknown) => unknown;
  const priority = { when: { service_tier: { equals: "priority" } }, factor: 2 };
  const stalePeak = { when: { all: [{ utc_hours: { gte: "01:00" } }, { utc_hours: { lt: "04:00" } }] }, factor: 2 };
  expect(multipliers([priority, stalePeak])).toEqual([priority]);
});

test("a listed context below the host's own price tiers is not written", () => {
  const translated = orcarouter.translateModel(model({
    id: "qwen/qwen3-max",
    context_length: 32_768,
    pricing: {
      prompt: "0.0000008610",
      completion: "0.0000034410",
      overrides: [{ min_prompt_tokens: 128_000, prompt: "0.0000021510", completion: "0.0000086020" }],
    },
  }), none);
  if (translated === undefined || !("model" in translated)) throw new Error("expected a synced model");
  expect((translated.model as { limit?: unknown }).limit).toBeUndefined();
  expect(translated.notices?.[0]).toContain("below its own price tiers");
});

test("a malformed reasoning object only sends that model to the missing-model path", () => {
  expect(orcaRouterReasoning({ supported_efforts: ["low", "high"] })).toBeUndefined();
  expect(orcaRouterReasoning({ mandatory: true, supported_efforts: ["turbo"] })).toBeUndefined();
  expect(orcaRouterReasoning("yes")).toBeUndefined();
  const many = Array.from({ length: 20 }, (_, index) => model({ id: `qwen/model-${index}` }));
  const parsed = CatalogResponse.parse({ data: [...many, model({ id: "qwen/odd", reasoning: { supported_efforts: ["turbo"] } })] });
  expect(parsed.data).toHaveLength(21);
  expect(() => orcarouter.translateModel(model({ id: "openai/gpt-6.2-sol", reasoning: { mandatory: "no" } }), none))
    .toThrow(MissingReasoningOptionsError);
});

test("a preview ID is never created; an existing preview file still syncs", () => {
  expect(orcarouter.translateModel(model({ id: "tencent/hy4-preview" }), none)).toBeUndefined();
  expect(orcarouter.translateModel(model({ id: "qwen/qwen3-max-preview" }), none)).toBeUndefined();
  const existing = { base_model: "google/gemini-3.1-pro-preview" };
  const translated = orcarouter.translateModel(model({
    id: "google/gemini-3.1-pro-preview",
    context_length: 1_048_576,
    pricing: { prompt: "0.000002", completion: "0.000012" },
  }), { existing: () => existing, authored: () => existing } as never);
  expect(translated && "model" in translated ? translated.model : undefined).toMatchObject({
    base_model: "google/gemini-3.1-pro-preview",
    cost: { input: 2, output: 12 },
  });
});

test("an existing file's modalities override is kept", () => {
  const existing = { base_model: "zhipuai/glm-5.4", modalities: { input: ["text", "image", "video"], output: ["text"] } };
  const modalities = { input: ["text", "image/jpeg", "image/png", "video/mp4"], output: ["text"] };
  const translated = orcarouter.translateModel(model({
    id: "z-ai/glm-5.4",
    context_length: 1_048_576,
    pricing: { prompt: "0.0000014", completion: "0.0000044" },
  }), { existing: () => existing, authored: () => existing, v2: () => ({ schema: 2, modalities }) } as never);
  if (translated === undefined || !("model" in translated)) throw new Error("expected a synced model");
  expect(translated.v2Set?.modalities).toEqual(modalities);
  expect((translated.model as { modalities?: unknown }).modalities).toEqual(existing.modalities);
});
