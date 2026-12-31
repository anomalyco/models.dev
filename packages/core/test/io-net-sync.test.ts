import { expect, test } from "bun:test";

import { syncProviderMatrix } from "../src/sync/index.js";
import { MissingReasoningOptionsError } from "../src/sync/missing-reasoning-options.js";
import {
  fetchIoNetModels,
  ioNet,
  ioNetBaseModel,
  IoNetResponse,
  isChatModel,
  perMillion,
  type IoNetModel,
} from "../src/sync/providers/io-net.js";

function model(overrides: Partial<IoNetModel> = {}): IoNetModel {
  return {
    id: "meta-llama/Llama-3.3-70B-Instruct",
    context_window: 128_000,
    max_tokens: null,
    supports_reasoning: false,
    supports_tools: true,
    supports_prompt_cache: true,
    input_modalities: ["text"],
    output_modalities: ["text"],
    input_token_price: 4.786e-7,
    output_token_price: 1.0946e-6,
    cache_read_token_price: 2.393e-7,
    ...overrides,
  };
}

const none = { existing: () => undefined, authored: () => undefined };

function synced(translated: ReturnType<typeof ioNet.translateModel>) {
  if (translated === undefined || !("model" in translated)) throw new Error("expected a synced model");
  return translated;
}

test("IO.NET is registered for scheduled sync and reads the public catalog without credentials", async () => {
  expect(syncProviderMatrix().include.some((entry) => entry.provider === ioNet.id)).toBe(true);
  const requests: Request[] = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    requests.push(new Request(input.toString(), init));
    return Response.json({ data: [] });
  }) as unknown as typeof fetch;
  await fetchIoNetModels(fetcher);
  expect(requests.map((request) => request.url)).toEqual(["https://api.intelligence.io.solutions/api/v1/models"]);
  expect(requests[0]!.headers.get("authorization")).toBeNull();

  const unavailable = (async () => new Response("Unavailable", { status: 503 })) as unknown as typeof fetch;
  expect(fetchIoNetModels(unavailable)).rejects.toThrow("503");
});

test("truncated, duplicate and malformed catalogs fail before any writes", () => {
  const many = Array.from({ length: 20 }, (_, index) => model({ id: `org/model-${index}` }));
  expect(() => IoNetResponse.parse({ data: many.slice(0, 5) })).toThrow("truncated catalog");
  expect(() => IoNetResponse.parse({ data: [...many, many[0]] })).toThrow("duplicate model IDs");
  expect(() => IoNetResponse.parse({ data: [...many.slice(1), model({ input_token_price: -1 })] })).toThrow();
  expect(() => IoNetResponse.parse({ data: [...many.slice(1), { ...model(), output_token_price: "0.000001" }] }))
    .toThrow();
  // The API reference's formats: per-million prices and a paginated list.
  expect(() => IoNetResponse.parse({ data: [...many.slice(1), model({ input_token_price: 0.4786 })] }))
    .toThrow("not per token");
  expect(() => IoNetResponse.parse({ data: many, pagination: { has_next: true, total: 60 } }))
    .toThrow("one page of a paginated catalog");
  expect(IoNetResponse.parse({ data: many, pagination: { has_next: false } }).data).toHaveLength(20);
  expect(IoNetResponse.parse({ data: many }).data).toHaveLength(20);
});

test("only text-to-text rows sync", () => {
  expect(isChatModel(model())).toBe(true);
  expect(isChatModel(model({ input_modalities: ["text", "image"] }))).toBe(true);
  expect(isChatModel(model({ output_modalities: ["embedding"] }))).toBe(false);
  expect(isChatModel(model({ output_modalities: ["text", "image"] }))).toBe(false);
  expect(isChatModel(model({ input_modalities: ["audio"] }))).toBe(false);
  const many = Array.from({ length: 20 }, (_, index) => model({ id: `org/model-${index}` }));
  const parsed = ioNet.parseModels({ data: [...many.slice(1), model({ id: "org/embed", output_modalities: ["embedding"] })] });
  expect(parsed.map((row) => row.id)).not.toContain("org/embed");
});

test("Hugging Face repo IDs resolve to lab files", () => {
  expect(ioNetBaseModel("zai-org/GLM-5.3")).toBe("zhipuai/glm-5.3");
  expect(ioNetBaseModel("deepseek-ai/DeepSeek-V4-Flash-0731")).toBe("deepseek/deepseek-v4-flash-0731");
  expect(ioNetBaseModel("XiaomiMiMo/MiMo-V2.5")).toBe("xiaomi/mimo-v2.5");
  expect(ioNetBaseModel("Intel/Qwen3-Coder-480B-A35B-Instruct-int4-mixed-ar")).toBeUndefined();
});

test("per-token prices become per-million prices without float noise", () => {
  expect(perMillion(3.99e-7)).toBe(0.399);
  expect(perMillion(1.4288e-6)).toBe(1.4288);
  expect(perMillion(2.025e-7)).toBe(0.2025);
  expect(perMillion(0)).toBe(0);
});

test("a new non-reasoning model is created from the catalog as a base_model overlay", () => {
  const translated = synced(ioNet.translateModel(model({ context_window: 131_072 }), none));
  expect(translated.model).toMatchObject({
    base_model: "meta/llama-3.3-70b-instruct",
    cost: { input: 0.4786, output: 1.0946, cache_read: 0.2393 },
    limit: { context: 131_072 },
  });
  // max_tokens is null, so the lab's output limit is inherited rather than invented.
  expect((translated.model as { limit?: { output?: number } }).limit?.output).toBeUndefined();
  const cache = translated.v2Set?.["capabilities.cache"] as (current: unknown) => unknown;
  expect(cache(undefined)).toEqual({ implicit: true });
  expect(cache({ implicit: true, explicit: { min_tokens: 1024 } })).toEqual({ implicit: true, explicit: { min_tokens: 1024 } });
});

test("a deployment without prompt caching gets cache = false and no cache price", () => {
  const translated = synced(ioNet.translateModel(model({ supports_prompt_cache: false, supports_tools: false }), none));
  expect((translated.model as { cost?: { cache_read?: number } }).cost?.cache_read).toBeUndefined();
  expect(translated.model).toMatchObject({ tool_call: false });
  expect(translated.v2Set?.["capabilities.cache"]).toBe(false);
});

test("a row with no lab file is skipped and reported", () => {
  const row = model({ id: "Intel/Qwen3-Coder-480B-A35B-Instruct-int4-mixed-ar" });
  expect(ioNet.translateModel(row, none)).toBeUndefined();
  expect(ioNet.missingModelID!(row)).toBe(row.id);
  expect(ioNet.skippedNotice!([row.id])).toEqual([`IO.NET models with no lab file to base them on: ${row.id}`]);
});

test("a new reasoning model waits for researched controls", () => {
  expect(() => ioNet.translateModel(model({ id: "zai-org/GLM-5.3", supports_reasoning: true }), none))
    .toThrow(MissingReasoningOptionsError);
  // An existing file that did not reason before waits too: the catalog flag alone says nothing about controls.
  const existing = { base_model: "zhipuai/glm-5.3", reasoning: false };
  expect(() => ioNet.translateModel(
    model({ id: "zai-org/GLM-5.3", supports_reasoning: true }),
    { existing: () => existing as never, authored: () => existing as never },
  )).toThrow(MissingReasoningOptionsError);
});

test("an existing file keeps its curated fields; prices, limits and flags follow the catalog", () => {
  const existing = {
    base_model: "zhipuai/glm-4.6",
    name: "GLM 4.6",
    description: "Curated description",
    knowledge: "2024-10",
    reasoning: true,
    reasoning_options: [{ type: "toggle" }],
    cost: { input: 1, output: 2, cache_read: 0.5 },
    limit: { context: 200_000, output: 4_096 },
  };
  const translated = synced(ioNet.translateModel(
    model({
      id: "zai-org/GLM-4.6",
      context_window: 131_072,
      supports_reasoning: true,
      input_token_price: 4.96e-7,
      output_token_price: 1.95e-6,
      cache_read_token_price: 2.48e-7,
    }),
    { existing: () => existing as never, authored: () => existing as never },
  ));
  expect(translated.model).toMatchObject({
    base_model: "zhipuai/glm-4.6",
    name: "GLM 4.6",
    description: "Curated description",
    knowledge: "2024-10",
    reasoning_options: [{ type: "toggle" }],
    cost: { input: 0.496, output: 1.95, cache_read: 0.248 },
    // The catalog publishes no max_tokens here, so the file's output limit stays.
    limit: { context: 131_072, output: 4_096 },
  });
});

test("a published max_tokens is the output limit, and a measured context cap wins over the listed window", () => {
  const withOutput = synced(ioNet.translateModel(
    model({ id: "zai-org/GLM-5.3", context_window: 262_144, max_tokens: 65_536 }),
    none,
  ));
  expect(withOutput.model).toMatchObject({ limit: { context: 262_144, output: 65_536 } });

  const capped = synced(ioNet.translateModel(
    model({ id: "meta-llama/Llama-4-Maverick-17B-128E-Instruct-FP8", context_window: 430_000 }),
    none,
  ));
  expect(capped.model).toMatchObject({ limit: { context: 131_072 } });
});

test("a row that carries another model's name and limits leaves the limits alone until it is corrected", () => {
  const row = { id: "MiniMaxAI/MiniMax-M2.7", context_window: 262_100, max_tokens: 65_536 };
  const mislabeled = synced(ioNet.translateModel(model({ ...row, name: "DeepSeek: DeepSeek V4 Flash 0731" }), none));
  expect(mislabeled.model).toMatchObject({ base_model: "minimax/MiniMax-M2.7", cost: { input: 0.4786 } });
  expect((mislabeled.model as { limit?: unknown }).limit).toBeUndefined();

  const corrected = synced(ioNet.translateModel(model({ ...row, name: "MiniMax: MiniMax M2.7" }), none));
  expect(corrected.model).toMatchObject({ limit: { context: 262_100, output: 65_536 } });
});

test("an input narrower than the lab's takes the lab's MIME types for the kinds served", () => {
  const translated = synced(ioNet.translateModel(
    model({ id: "moonshotai/Kimi-K3", input_modalities: ["text", "image"], context_window: 1_048_576 }),
    none,
  ));
  const input = translated.v2Set?.["modalities.input"] as string[];
  expect(input[0]).toBe("text");
  expect(input.slice(1).length).toBeGreaterThan(0);
  expect(input.slice(1).every((value) => value.startsWith("image/"))).toBe(true);
});
