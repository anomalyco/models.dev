import { expect, test } from "bun:test";

import { buildIranRouterModel, IranRouterModel, parseIranRouterModels } from "../src/sync/providers/iranrouter.js";
import { modelMetadata } from "../src/sync/providers/openrouter.js";

const BASE = "zhipuai/glm-5";
const lab = modelMetadata(BASE).limit as { context: number; output: number };
const CHAT = ["/v1/chat/completions", "/v1/messages", "/v1/responses"];

const row = (id: string, endpoints: string[], limits: Record<string, number | null> = {}) =>
  ({ id, endpoints, context_length: 128_000, max_output_tokens: 16_000, ...limits });
const chatRows = (count: number) => Array.from({ length: count }, (_, i) => row(`lab/chat-${i}`, CHAT));

test("keeps only the models served on chat completions", () => {
  const models = parseIranRouterModels({
    data: [...chatRows(100), row("lab/stt", ["/v1/audio/transcriptions"]), row("lab/guard", ["/v1/moderations"])],
  });
  expect(models).toHaveLength(100);
  expect(models.map((model) => model.id)).not.toContain("lab/stt");
});

test("reads a zero limit as not stated", () => {
  const models = parseIranRouterModels({
    data: [...chatRows(100), row("lab/image", ["/v1/images/generations"], { context_length: 0, max_output_tokens: 0 })],
  });
  expect(models).toHaveLength(100);
  const synced = buildIranRouterModel(
    IranRouterModel.parse(row("z-ai/glm-5", CHAT, { context_length: 0, max_output_tokens: 0 })),
    { base_model: BASE, limit: lab },
  );
  expect("limit" in synced ? synced.limit : undefined).toBeUndefined();
});

test("refuses a partial list instead of reading it as retirements", () => {
  expect(() => parseIranRouterModels({ data: chatRows(3) })).toThrow();
});

test("writes the context and output IranRouter serves below the lab", () => {
  const context = Math.floor(lab.context / 2);
  const output = Math.floor(lab.output / 4);
  const synced = buildIranRouterModel(
    IranRouterModel.parse(row("z-ai/glm-5", CHAT, { context_length: context, max_output_tokens: output })),
    { base_model: BASE, limit: lab },
  );
  expect(synced).toMatchObject({ base_model: BASE, limit: { context, output } });
});

test("caps the output at the context IranRouter serves", () => {
  const context = Math.floor(lab.output / 2);
  const synced = buildIranRouterModel(
    IranRouterModel.parse(row("z-ai/glm-5", CHAT, { context_length: context, max_output_tokens: null })),
    { base_model: BASE, limit: lab },
  );
  expect(synced).toMatchObject({ limit: { context, output: context } });
});

test("inherits the lab's limits where IranRouter serves at least as much", () => {
  const synced = buildIranRouterModel(
    IranRouterModel.parse(row("z-ai/glm-5", CHAT, { context_length: lab.context, max_output_tokens: lab.output * 2 })),
    { base_model: BASE, limit: lab },
  );
  expect(synced).toMatchObject({ base_model: BASE });
  expect("limit" in synced ? synced.limit : undefined).toBeUndefined();
});

test("drops the lab's input limit below it and restores it once the context fits again", () => {
  const base = "openai/gpt-5";
  const full = modelMetadata(base).limit as { context: number; input: number; output: number };
  const context = Math.floor(full.input / 2);
  const sync = (served: number, existing: Parameters<typeof buildIranRouterModel>[1]) => buildIranRouterModel(
    IranRouterModel.parse(row("openai/gpt-5", CHAT, { context_length: served, max_output_tokens: full.output })),
    existing,
  );

  const reduced = sync(context, { base_model: base, limit: full });
  expect(reduced).toMatchObject({ base_model_omit: ["limit.input"], limit: { context } });

  const restored = sync(full.context, { base_model: base, base_model_omit: ["limit.input"], limit: { context, output: context } });
  expect(restored).toMatchObject({ base_model_omit: [] });
  expect("limit" in restored ? restored.limit : undefined).toBeUndefined();
});
