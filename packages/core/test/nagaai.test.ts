import { expect, test } from "bun:test";

import type { ExistingModel } from "../src/sync/index.js";
import { modelMetadata } from "../src/sync/providers/openrouter.js";
import {
  buildNagaModel,
  cacheWrite,
  fetchNagaModels,
  hostContext,
  nagaai,
  price,
  type NagaModel,
} from "../src/sync/providers/nagaai.js";

function row(meter: string, value: string, extra: Record<string, unknown> = {}) {
  return { meter, unit: "token", price: value, conditions: {}, ...extra };
}

function nagaModel(overrides: Partial<NagaModel> = {}): NagaModel {
  return {
    id: "anthropic/claude-opus-5.5",
    operations: [{ operation: "chat", endpoints: ["chat.completions", "messages", "responses"], limits: { context_window: 1_000_000 } }],
    pricing: [
      row("input_token", "0.000002"),
      row("cached_input_token", "0.0000001"),
      row("output_token", "0.00001"),
      row("cache_write_input_token", "0.0000025"),
      row("cache_write_1h_input_token", "0.000004"),
    ],
    ...overrides,
  };
}

function authored(overrides: Record<string, unknown> = {}): ExistingModel {
  return {
    name: "Claude Opus 5.5",
    reasoning: true,
    reasoning_options: [{ type: "effort", values: ["low", "medium", "high", "xhigh", "max"] }],
    tool_call: true,
    cost: { input: 1, output: 1, cache_read: 0.5 },
    limit: { context: 500_000, output: 128_000 },
    modalities: { input: ["text", "image", "pdf"], output: ["text"] },
    ...overrides,
  } as ExistingModel;
}

function context(entries: Record<string, ExistingModel>) {
  return { existing: (id: string) => entries[id], authored: (id: string) => entries[id] };
}

test("takes the token prices and the context window, keeping authored reasoning", () => {
  expect(buildNagaModel(nagaModel(), authored())).toMatchObject({
    reasoning_options: [{ type: "effort", values: ["low", "medium", "high", "xhigh", "max"] }],
    cost: { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 },
    limit: { context: 1_000_000, output: 128_000 },
  });
});

test("publishes `price`, never `max_price`, and keeps sub-cent prices exact", () => {
  const model = nagaModel({
    pricing: [
      row("input_token", "0.00000002505", { max_price: "0.0000001" }),
      row("cached_input_token", "0.000000000501", { max_price: "0.000000003" }),
      row("output_token", "0.0000001002", { max_price: "0.00000036" }),
    ],
  });
  expect(buildNagaModel(model, authored()).cost).toMatchObject({ input: 0.02505, cache_read: 0.000501, output: 0.1002 });
});

test("keeps the file's cache price when the list has none", () => {
  const model = nagaModel({ pricing: [row("input_token", "0.000001"), row("output_token", "0.000005")] });
  expect(buildNagaModel(model, authored()).cost).toMatchObject({ input: 1, output: 5, cache_read: 0.5 });
});

test("fails on a missing token price and on a conditional one", () => {
  expect(() => buildNagaModel(nagaModel({ pricing: [row("output_token", "0.00001")] }), authored())).toThrow("missing a token price");
  const conditional = nagaModel({ pricing: [...nagaModel().pricing, row("input_token", "0.000003", { conditions: { operation: "chat" } })] });
  expect(() => price(conditional, "input_token")).toThrow("conditional input_token price");
});

test("ignores price rows of other units and shapes", () => {
  const model = nagaModel({ pricing: [...nagaModel().pricing, { meter: "output_image_image", unit: "image", price: "0.04" }, { meter: "request", price: 1 }] });
  expect(price(model, "input_token")).toBe(2);
});

test("caps the output at a host window smaller than it", () => {
  const model = nagaModel({ operations: [{ operation: "chat", limits: { context_window: 64_000 } }] });
  expect(buildNagaModel(model, authored()).limit).toMatchObject({ context: 64_000, output: 64_000 });
});

test("keeps the lab's context unless the listed window is smaller", () => {
  const lab = (modelMetadata("deepseek/deepseek-v4.1-flash") as { limit: { context: number } }).limit.context;
  expect(hostContext(lab + 48_576, "deepseek/deepseek-v4.1-flash")).toBe(lab);
  expect(hostContext(lab - 1, "deepseek/deepseek-v4.1-flash")).toBe(lab - 1);
  expect(hostContext(1_048_576, undefined)).toBe(1_048_576);
});

test("a factored file carries only what differs from its lab file", () => {
  const lab = modelMetadata("deepseek/deepseek-v4.1-flash") as ExistingModel;
  const model = nagaModel({
    id: "deepseek/deepseek-v4.1-flash",
    operations: [{ operation: "chat", limits: { context_window: lab.limit!.context + 48_576 } }],
    pricing: [row("input_token", "0.00000002505"), row("output_token", "0.0000001002")],
  });
  const built = buildNagaModel(model, { ...lab, base_model: "deepseek/deepseek-v4.1-flash" } as ExistingModel) as Record<string, any>;
  expect(built.base_model).toBe("deepseek/deepseek-v4.1-flash");
  expect(built.limit).toBeUndefined();
  expect(built.cost).toMatchObject({ input: 0.02505, output: 0.1002 });
});

test("writes TTL cache prices into a file that declares them, keeping a TTL the list stops pricing", () => {
  const file = { cost: { text: { input: { price: 2, cache: { read: 0.1, write: { "5m": 1, "1h": 2 } } } } } };
  expect(cacheWrite(nagaModel(), file)).toEqual({ "5m": 2.5, "1h": 4 });
  const no1h = nagaModel({ pricing: nagaModel().pricing.filter((item: any) => item.meter !== "cache_write_1h_input_token") });
  expect(cacheWrite(no1h, file)).toEqual({ "5m": 2.5, "1h": 2 });
  expect(cacheWrite(nagaModel(), undefined)).toBe(2.5);
  expect(cacheWrite(nagaModel({ pricing: [row("input_token", "0.000002")] }), file)).toBeUndefined();
});

test("only syncs chat models that already have a file", () => {
  const existing = context({ "anthropic/claude-opus-5.5": authored() });
  expect(nagaai.translateModel(nagaModel(), existing)?.id).toBe("anthropic/claude-opus-5.5");
  expect(nagaai.translateModel(nagaModel({ id: "new/model" }), existing)).toBeUndefined();
  const image = nagaModel({ id: "new/image", operations: [{ operation: "image_generation", limits: null }] });
  expect(nagaai.translateModel(image, existing)).toBeUndefined();
  expect(nagaai.sourceID(image)).toBeUndefined();
});

test("fails rather than deleting a listed model's file when its chat window is missing", () => {
  const existing = context({ "anthropic/claude-opus-5.5": authored() });
  const noWindow = nagaModel({ operations: [{ operation: "chat", limits: null }] });
  expect(() => nagaai.translateModel(noWindow, existing)).toThrow("without a chat context window");
  expect(nagaai.sourceID(noWindow)).toBe("anthropic/claude-opus-5.5");
});

test("never creates files, removes unlisted ones, and refuses a truncated list", () => {
  expect(nagaai.skipCreates).toBe(true);
  expect(nagaai.trackMissingModels).toBe(false);
  expect(nagaai.deleteMissing).toBe(true);
  expect(() => nagaai.parseModels({ object: "list", data: [nagaModel()] })).toThrow("looks truncated");
  const full = Array.from({ length: 250 }, (_, i) => nagaModel({ id: `lab/model-${i}` }));
  expect(nagaai.parseModels({ object: "list", data: full })).toHaveLength(250);
});

test("fails on a non-OK catalog response", async () => {
  const fetcher = (async () => new Response("down", { status: 503, statusText: "Service Unavailable" })) as unknown as typeof fetch;
  await expect(fetchNagaModels(fetcher)).rejects.toThrow("503");
});
