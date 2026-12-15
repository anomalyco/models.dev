import { expect, test } from "bun:test";

import type { ExistingModel } from "../src/sync/index.js";
import { freeLaneFamily, freeLaneName, isRetired, kenari, resolveReasoningOptions, unitCosts, type KenariCatalogModel, type KenariPricingLine } from "../src/sync/providers/kenari.js";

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

test("reads sunset_at as an ISO date or Unix seconds", () => {
  expect(isRetired(null)).toBe(false);
  expect(isRetired("2020-01-01T00:00:00Z")).toBe(true);
  expect(isRetired(1_577_836_800)).toBe(true);
  expect(isRetired(4_102_444_800)).toBe(false);
});

test("a reasoner with no effort levels but reasoning_toggle on gets a toggle", () => {
  // No lab entry states controls and the feed lists no levels, only reasoning_toggle.
  expect(resolveReasoningOptions("example-model", "example/none", null, true, true)).toEqual([{ type: "toggle" }]);
  expect(() => resolveReasoningOptions("example-model", "example/none", null, true, false)).toThrow();
});

test("an explicit empty reasoning_options from kenari means no caller control", () => {
  // kenari publishes [] only for a reasoner it knows takes no control on any lane, and omits the list when unknown.
  expect(resolveReasoningOptions("example-model", "example/none", [], true, false)).toEqual([]);
  expect(resolveReasoningOptions("example-model", "example/none", [], true, true)).toEqual([{ type: "toggle" }]);
  // Unknown (null or absent) still refuses to guess.
  expect(() => resolveReasoningOptions("example-model", "example/none", null, true, false)).toThrow();
  expect(() => resolveReasoningOptions("example-model", "example/none", undefined, true, false)).toThrow();
  // A model that does not reason publishes nothing, [] included.
  expect(resolveReasoningOptions("example-model", "example/none", [], false, false)).toBeUndefined();
});

test("reasoning_toggle joins effort levels unless they already include none", () => {
  const levels = (values: string[]) => resolveReasoningOptions("example-model", "example/none", values, true, true);
  expect(levels(["low", "medium", "high"])).toEqual([{ type: "toggle" }, { type: "effort", values: ["low", "medium", "high"] }]);
  expect(levels(["none", "low", "high"])).toEqual([{ type: "effort", values: ["none", "low", "high"] }]);
});

test("a lab's schema 2 entry narrows kenari's levels", () => {
  // providers/moonshotai/models/kimi-k2.6.toml documents an on/off switch and no effort levels.
  expect(resolveReasoningOptions("kimi-k2-6", "moonshotai/kimi-k2.6", ["none", "low", "medium", "high"], true, true))
    .toEqual([{ type: "toggle" }]);
  // providers/alibaba/models/qwen3.8-flash.toml: toggle, effort low|medium|xhigh and a budget.
  expect(resolveReasoningOptions("qwen3-8-flash", "alibaba/qwen3.8-flash", ["none", "low", "medium", "high"], true, true))
    .toEqual([{ type: "toggle" }, { type: "effort", values: ["low", "medium"] }, { type: "budget_tokens", max: 262_144 }]);
});

test("a base model with no lab entry takes OpenRouter's controls over other relays'", () => {
  // nvidia/nemotron-3.5-lightning has no first-party entry under that id. OpenRouter documents a
  // toggle, while relays earlier in path order (aihubmix) list only a budget.
  expect(resolveReasoningOptions("nemotron-3-5-lightning:free", "nvidia/nemotron-3.5-lightning", ["none", "low", "medium", "high"], true, false))
    .toEqual([{ type: "toggle" }]);
});

// Muse Ember 1.1 as kenari's feed lists it: a paid lane and a free one on the same lab entry.
const museEmber = (id: string, free: boolean) =>
  catalog({
    id,
    owned_by: "meta",
    endpoints: ["chat"],
    context_length: 1_048_576,
    reasoning: true,
    reasoning_options: ["minimal", "low", "medium", "high", "xhigh", "max"],
    reasoning_toggle: false,
    pricing: free
      ? { currency: "IDR", unit: "micro_idr_per_1m_tokens", free: true, input: null, output: null }
      : { currency: "IDR", unit: "micro_idr_per_1m_tokens", free: false, input: 750_000_000, output: 2_750_000_000 },
  });

test("a free lane is named and grouped apart from its paid sibling", () => {
  const free = translate(museEmber("muse-ember-1-1:free", true), undefined);
  expect(free?.model).toMatchObject({
    base_model: "meta/muse-ember-1.1",
    name: "Muse Ember 1.1 (Free)",
    family: "muse-ember-free",
  });
  const paid = translate(museEmber("muse-ember-1-1", false), undefined);
  expect(paid?.model).toMatchObject({ base_model: "meta/muse-ember-1.1" });
  expect(paid?.model).not.toHaveProperty("name");
  expect(paid?.model).not.toHaveProperty("family");
});

test("an authored name and free family on a free lane are kept", () => {
  const authored = {
    base_model: "meta/muse-ember-1.1",
    name: "Muse Ember 1.1 Free Tier",
    family: "muse-ember-free",
  } as ExistingModel;
  expect(translate(museEmber("muse-ember-1-1:free", true), undefined, authored)?.model)
    .toMatchObject({ name: "Muse Ember 1.1 Free Tier", family: "muse-ember-free" });
});

test("free-lane naming only applies to :free ids", () => {
  expect(freeLaneName("muse-ember-1-1", "meta/muse-ember-1.1", undefined)).toBeUndefined();
  expect(freeLaneName("muse-ember-1-1", "meta/muse-ember-1.1", "Custom")).toBe("Custom");
  expect(freeLaneFamily("muse-ember-1-1", "meta/muse-ember-1.1", undefined)).toBeUndefined();
  expect(freeLaneFamily("muse-ember-1-1:free", "meta/muse-ember-1.1", undefined)).toBe("muse-ember-free");
});
