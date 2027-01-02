import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { ExistingModel } from "../src/sync/index.js";
import { buildControlIndex, isRetired, kenari, resolveBaseModel, resolveReasoningOptions, unitCosts, type KenariCatalogModel, type KenariPricingLine } from "../src/sync/providers/kenari.js";

const RATE = 17_500;

const line = (overrides: Partial<KenariPricingLine>): KenariPricingLine => ({
  billable: "input_audio",
  endpoint: "audio_transcription",
  micro_idr: 175_000,
  unit: "second",
  variant: null,
  ...overrides,
});

const catalog = (overrides: Partial<KenariCatalogModel> = {}): KenariCatalogModel => ({
  id: "whisper-large-v3-turbo",
  owned_by: "openai",
  endpoints: ["audio_transcription"],
  pricing: { currency: "IDR", unit: "micro_idr_per_1m_tokens", free: false, input: 0, output: 0 },
  ...overrides,
});

const translate = (model: KenariCatalogModel, lines: KenariPricingLine[] | undefined, authored?: ExistingModel) =>
  kenari.translateModel({ model, rate: RATE, lines }, {
    existing: () => authored,
    authored: () => authored,
  } as never);

test("maps per-unit pricing lines to USD", () => {
  expect(unitCosts([line({})], RATE)).toEqual({ "cost.audio.input": { unit: "second", price: 0.00001 } });
  expect(unitCosts([line({ billable: "output_image", endpoint: "images", micro_idr: 125_000_000, unit: "image" })], RATE))
    .toEqual({ "cost.image.output": { unit: "image", price: 0.00714286 } });
  expect(unitCosts([line({ billable: "output_video", endpoint: "videos", micro_idr: 300_000_000, unit: "second" })], RATE))
    .toEqual({ "cost.video.output": { unit: "second", price: 0.01714286 } });
  expect(unitCosts([line({ billable: "output_audio", endpoint: "audio_speech", micro_idr: 75_000_000, unit: "1k_chars" })], RATE))
    .toEqual({ "cost.text.input": { unit: "character", price: 4.28571429 } });
});

test("leaves out lines with no CostV2 unit or several variants", () => {
  expect(unitCosts([line({ billable: "output_audio", endpoint: "music", micro_idr: 1_500_000_000, unit: "song" })], RATE)).toEqual({});
  expect(unitCosts([
    line({ billable: "output_video", endpoint: "videos", unit: "second", variant: "360p" }),
    line({ billable: "output_video", endpoint: "videos", unit: "second", variant: "720p" }),
  ], RATE)).toEqual({});
  expect(unitCosts([line({ billable: "input", endpoint: "chat", unit: "token_1m" })], RATE)).toEqual({});
});

test("does not write $0 token prices for a model billed per unit", () => {
  const result = translate(catalog(), [line({})]);
  expect(result?.model).not.toHaveProperty("cost");
  const set = result?.v2Set?.["cost.audio.input"] as (current: unknown) => unknown;
  expect(set({ unit: "second", price: 1 })).toEqual({ unit: "second", price: 0.00001 });
  expect(set(undefined)).toEqual({ unit: "second", price: 0.00001 });
});

test("a paid 0/0 model with no pricing lines in the feed gets no token cost either", () => {
  const result = translate(catalog(), undefined);
  expect(result?.model).not.toHaveProperty("cost");
  expect(result).not.toHaveProperty("v2Set");
});

test("keeps the authored API table", () => {
  const authored = {
    base_model: "openai/whisper-large-v3-turbo",
    provider: { npm: "@ai-sdk/openai" },
  } as ExistingModel;
  const result = translate(catalog(), [line({})], authored);
  expect(result?.model).toMatchObject({ provider: { npm: "@ai-sdk/openai" } });
});

test("still writes token prices for chat models as before", () => {
  const chat = translate(
    catalog({ id: "claude-sonnet-5", owned_by: "anthropic", endpoints: ["chat"], pricing: { currency: "IDR", unit: "micro_idr_per_1m_tokens", free: false, input: 17_500_000_000, output: 87_500_000_000 } }),
    [line({ billable: "input", endpoint: "chat", unit: "token_1m", micro_idr: 17_500_000_000 })],
  );
  expect(chat?.model).toMatchObject({ cost: { input: 1, output: 5 } });
});

test("the header documents authored controls the feed leaves to the runner", () => {
  // Kimi K3.1 Pro Abliterated: the feed row has no reasoning or levels, only reasoning_toggle, so the
  // runner keeps the authored controls and the header must carry their wire paths.
  const authored = {
    base_model: "moonshotai/kimi-k3.1-pro",
    reasoning_options: [{ type: "toggle" }, { type: "effort", values: ["low", "high", "max"] }],
  } as ExistingModel;
  const result = translate(
    catalog({ id: "kimi-k3-1-pro-abliterated", owned_by: "moonshotai", endpoints: ["chat"], reasoning_toggle: true, pricing: { currency: "IDR", unit: "micro_idr_per_1m_tokens", free: false, input: 30_000_000_000, output: 100_000_000_000 } }),
    undefined,
    authored,
  );
  expect(result?.header).toContain("# Toggle: reasoning.enabled = true|false");
  expect(result?.header).toContain("# Effort: reasoning_effort = low|high|max");
  const bare = translate(
    catalog({ id: "whisper-large-v3-turbo", owned_by: "openai", endpoints: ["audio_transcription"] }),
    undefined,
    { base_model: "openai/whisper-large-v3-turbo" } as ExistingModel,
  );
  expect(bare?.header).not.toContain("# Docs:");
});

test("reads sunset_at as an ISO date or Unix seconds", () => {
  expect(isRetired(null)).toBe(false);
  expect(isRetired("2020-01-01T00:00:00Z")).toBe(true);
  expect(isRetired(1_577_836_800)).toBe(true);
  expect(isRetired(4_102_444_800)).toBe(false);
});

test("a reasoner with no effort levels but reasoning_toggle on gets a toggle", () => {
  // When neither the lab entry nor the feed lists effort levels, reasoning_toggle alone yields a toggle.
  expect(resolveReasoningOptions("example-toggle-only", "example/no-controls", null, true, true)).toEqual([{ type: "toggle" }]);
  expect(() => resolveReasoningOptions("example-toggle-only", "example/no-controls", null, true, false)).toThrow();
});

test("reasoning_toggle joins effort levels unless they already include none", () => {
  const levels = (values: string[]) => resolveReasoningOptions("example-model", "example/none", values, true, true);
  expect(levels(["low", "medium", "high"])).toEqual([{ type: "toggle" }, { type: "effort", values: ["low", "medium", "high"] }]);
  expect(levels(["none", "low", "high"])).toEqual([{ type: "effort", values: ["none", "low", "high"] }]);
});

test("maps mistralai owned_by to the mistral lab directory", () => {
  expect(resolveBaseModel("mistral-5-nano", "mistralai")?.stem).toBe("mistral-5-nano");
});

test("reads v2 capabilities.reasoning controls from first-party lab entries", () => {
  expect(resolveReasoningOptions("kimi-k3-1-pro", "moonshotai/kimi-k3.1-pro", ["low", "medium", "high", "max"], true, false))
    .toEqual([{ type: "effort", values: ["low", "high", "max"] }]);
  expect(resolveReasoningOptions("grok-4-20-0309-reasoning", "xai/grok-4.20-0309-reasoning", [], true, false)).toEqual([]);
  // Retired from providers/moonshotai/ on 2026-12-31; keeps always-on [] via REASONING_SOURCE.
  expect(resolveReasoningOptions("kimi-k2-7-code", "moonshotai/kimi-k2.7-code", [], true, false)).toEqual([]);
});

test("maps amazon to amazon-bedrock and preserves always-on no-control for Ergo 1.0", () => {
  expect(resolveReasoningOptions("ergo-1-0", "amazon/ergo-1.0", ["low", "medium", "high"], true, false)).toEqual([]);
  const result = kenari.translateModel(
    {
      model: catalog({
        id: "ergo-1-0",
        owned_by: "amazon",
        endpoints: ["chat"],
        context_length: 1_048_576,
        modalities: { input: ["text", "file"], output: ["text"] },
        reasoning: true,
        reasoning_options: ["low", "medium", "high"],
        reasoning_toggle: false,
        pricing: {
          currency: "IDR",
          unit: "micro_idr_per_1m_tokens",
          free: false,
          input: 15_000_000_000,
          output: 45_000_000_000,
          cache_read: 500_000_000,
          cache_write: null,
        },
      }),
      rate: 18_000,
    },
    { existing: () => undefined, authored: () => undefined } as never,
  );
  expect(result?.model).toEqual({
    base_model: "amazon/ergo-1.0",
    reasoning_options: [],
    cost: { input: 0.8333, output: 2.5, cache_read: 0.0278 },
  });
  expect(result?.header).not.toContain("# Docs:");
  expect(result?.header).not.toContain("# Effort:");
});

test("preserves existing authored reasoning controls without churning curated files", () => {
  const authored = {
    base_model: "anthropic/claude-sonnet-5",
    reasoning_options: [{ type: "effort", values: ["low", "medium", "high", "xhigh", "max"] }],
  } as ExistingModel;
  const result = translate(
    catalog({
      id: "claude-sonnet-5",
      owned_by: "anthropic",
      endpoints: ["chat"],
      reasoning: true,
      reasoning_options: ["low", "medium", "high", "xhigh", "max"],
      reasoning_toggle: false,
      pricing: { currency: "IDR", unit: "micro_idr_per_1m_tokens", free: false, input: 17_500_000_000, output: 87_500_000_000 },
    }),
    undefined,
    authored,
  );
  expect(result?.model).toMatchObject({
    reasoning_options: [{ type: "effort", values: ["low", "medium", "high", "xhigh", "max"] }],
  });
});

test("prefers first-party lab entry by base_model and folds toggle into effort none when host lists none", () => {
  // providers/deepseek/models/deepseek-v4-pro.toml serves deepseek/deepseek-v4-pro-0813 and must
  // beat alphabetically earlier third-party relays with narrower controls (e.g. above's [high, max]).
  expect(
    resolveReasoningOptions("deepseek-v4-pro-0813", "deepseek/deepseek-v4-pro-0813", ["low", "high", "max"], true, false),
  ).toEqual([{ type: "toggle" }, { type: "effort", values: ["low", "high", "max"] }]);
  expect(
    resolveReasoningOptions("deepseek-v4-pro-0813", "deepseek/deepseek-v4-pro-0813", ["none", "low", "high", "max"], true, false),
  ).toEqual([{ type: "effort", values: ["none", "low", "high", "max"] }]);
  // Still narrows out levels the lab does not declare.
  expect(
    resolveReasoningOptions("deepseek-v4-pro-0813", "deepseek/deepseek-v4-pro-0813", ["none", "low", "medium", "high", "max"], true, false),
  ).toEqual([{ type: "effort", values: ["none", "low", "high", "max"] }]);
  // Does not add `none` when the lab entry has no toggle.
  expect(
    resolveReasoningOptions("kimi-k3-1-pro", "moonshotai/kimi-k3.1-pro", ["none", "low", "medium", "high", "max"], true, false),
  ).toEqual([{ type: "effort", values: ["low", "high", "max"] }]);
});

test("indexes first-party base_model separately and picks relay consensus over alphabetical outliers", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "kenari-controls-"));
  const write = (rel: string, content: string) => {
    const full = path.join(dir, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content);
  };
  try {
    // First-party alias (different filename, matching base_model) beats earlier relay `aaa`.
    write("aaa/models/m.toml", `schema = 2\nbase_model = "lab/m-0813"\n[capabilities]\nreasoning = { supported = true, toggle = true, effort = ["high", "max"] }\n`);
    write("lab/models/m.toml", `schema = 2\nbase_model = "lab/m-0813"\n[capabilities]\nreasoning = { supported = true, toggle = true, effort = ["low", "high", "max"] }\n`);
    // Direct filename match stays in byKey and is not shadowed by a first-party alias.
    write("lab/models/direct.toml", `schema = 2\nbase_model = "lab/direct"\n[capabilities]\nreasoning = { supported = true, effort = ["low", "high"] }\n`);
    write("lab/models/global.direct.toml", `schema = 2\nbase_model = "lab/direct"\n[capabilities]\nreasoning = { supported = true, effort = ["high"] }\n`);
    // Relay-only model: two distinct relays agreeing beat a single alphabetically earlier outlier
    // even when that outlier carries multiple alias files for the same base_model; kenari is excluded.
    write("aaa/models/r.toml", `schema = 2\nbase_model = "other/r"\n[capabilities]\nreasoning = { supported = true, effort = ["high"] }\n`);
    write("aaa/models/r-alias.toml", `schema = 2\nbase_model = "other/r"\n[capabilities]\nreasoning = { supported = true, effort = ["high"] }\n`);
    write("aaa/models/r-fast.toml", `schema = 2\nbase_model = "other/r"\n[capabilities]\nreasoning = { supported = true, effort = ["high"] }\n`);
    write("bbb/models/r.toml", `schema = 2\nbase_model = "other/r"\n[capabilities]\nreasoning = { supported = true, effort = ["none", "low", "high"] }\n`);
    write("ccc/models/r.toml", `schema = 2\nbase_model = "other/r"\n[capabilities]\nreasoning = { supported = true, effort = ["none", "low", "high"] }\n`);
    write("kenari/models/r.toml", `schema = 2\nbase_model = "other/r"\n[capabilities]\nreasoning = { supported = true, effort = ["high"] }\n`);

    const index = buildControlIndex(dir);
    expect(index.byKey.get("lab/m-0813")).toBeUndefined();
    expect(index.byLabBaseModel.get("lab/m-0813")?.options).toEqual([
      { type: "toggle" },
      { type: "effort", values: ["low", "high", "max"] },
    ]);
    expect(index.byKey.get("lab/direct")?.options).toEqual([{ type: "effort", values: ["low", "high"] }]);
    expect(index.byBaseModel.get("other/r")?.options).toEqual([
      { type: "effort", values: ["none", "low", "high"] },
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
