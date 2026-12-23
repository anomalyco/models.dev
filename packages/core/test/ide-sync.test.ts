import { expect, test } from "bun:test";

import { syncProviderMatrix } from "../src/sync/index.js";
import { buildIdeModel, fetchIdeModels, ide, IdeResponse, type IdeModel } from "../src/sync/providers/ide.js";

function model(overrides: Partial<IdeModel> = {}): IdeModel {
  return {
    id: "qwen4-35b-a3b",
    is_ready: true,
    input_modalities: [
      {
        type: "text",
        supported_inputs: { max_context_length: { value: 65_536, unit: "token" }, max_prompt_length: { value: 63_488, unit: "token" } },
        pricing: [{ type: "prompt", unit: "token", cost_usd: "0.000000132" }, { type: "cached_prompt", unit: "token", cost_usd: "0.000000007" }],
      },
      { type: "image" },
    ],
    output_modalities: [
      {
        type: "text",
        max_length: { value: 8_192, unit: "token" },
        supported_parameters: { tools: { type: "boolean" }, reasoning: { type: "boolean" } },
        pricing: [{ type: "completion", unit: "token", cost_usd: "0.000000792" }],
      },
    ],
    ...overrides,
  } as IdeModel;
}

const asr = model({
  id: "qwen3-asr-1.7b",
  input_modalities: [{ type: "audio", pricing: [{ type: "prompt", cost_usd: "0.0" }] }],
  output_modalities: [{ type: "transcription", pricing: [{ type: "completion", cost_usd: "0.0" }] }],
});

const existing = {
  base_model: "alibaba/qwen4-35b-a3b",
  reasoning: true,
  reasoning_options: [{ type: "toggle" as const }, { type: "effort" as const, values: ["low", "high", "xhigh"] }],
  cost: { input: 0.1, output: 0.5, cache_read: 0.01 },
  limit: { context: 32_768, output: 4_096 },
};

test("Industrial Data Inference is registered and fetches its public catalog without credentials", async () => {
  expect(syncProviderMatrix().include.some((entry) => entry.provider === ide.id)).toBe(true);
  let request: Request | undefined;
  const fetcher = (async (input: string | URL | Request) => {
    request = new Request(input.toString());
    return Response.json({ data: [model()] });
  }) as unknown as typeof fetch;
  await fetchIdeModels(fetcher);
  expect(request!.url).toBe("https://infer.industrialdata.ca/v1/models");
  expect(request!.headers.get("authorization")).toBeNull();

  const unavailable = (async () => new Response("Unavailable", { status: 503 })) as unknown as typeof fetch;
  expect(fetchIdeModels(unavailable)).rejects.toThrow("503");
});

test("empty, duplicate and malformed catalogs fail before any writes", () => {
  expect(() => IdeResponse.parse({ data: [] })).toThrow("empty catalog");
  expect(() => IdeResponse.parse({ data: [model(), model()] })).toThrow("duplicate model IDs");
  expect(() => IdeResponse.parse({ data: [{ id: "x" }] })).toThrow();
});

test("prices, limits and cache price come from the catalog; reasoning controls stay authored", () => {
  const built = buildIdeModel(model(), existing) as Record<string, any>;
  expect(built.cost).toMatchObject({ input: 0.132, output: 0.792, cache_read: 0.007 });
  expect(built.limit).toMatchObject({ context: 65_536, input: 63_488, output: 8_192 });
  expect(built.reasoning_options).toEqual(existing.reasoning_options);
});

test("a reasoning model without authored controls fails for manual review", () => {
  expect(() => buildIdeModel(model(), { ...existing, reasoning_options: undefined })).toThrow("hand-authored reasoning_options");
});

test("speech-to-text models are skipped silently and new chat models are left to an issue", () => {
  const context = { existing: (id: string) => (id === "qwen4-35b-a3b" ? existing : undefined), authored: () => undefined };
  expect(ide.sourceID(asr)).toBeUndefined();
  expect(ide.translateModel(asr, context)).toBeUndefined();
  expect(ide.sourceID(model({ id: "new-model" }))).toBe("new-model");
  expect(ide.translateModel(model({ id: "new-model" }), context)).toBeUndefined();
  expect(ide.translateModel(model(), context)?.id).toBe("qwen4-35b-a3b");
});

test("an authored input list is kept when its kinds match the lab's", () => {
  const modalities = { input: ["text", "image", "video"] as ("text" | "image" | "video")[] };
  const context = {
    existing: () => ({ ...existing, modalities: { ...modalities, output: ["text" as const] } }),
    authored: () => ({ ...existing, modalities }),
  };
  expect(ide.translateModel(model(), context)?.model.modalities).toEqual(modalities);
});
