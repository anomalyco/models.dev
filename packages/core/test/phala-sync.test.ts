import { expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { generate } from "../src/generate.js";
import { syncProvider, syncProviderMatrix } from "../src/sync/index.js";
import {
  fetchPhalaModels,
  phala,
  phalaBaseModel,
  phalaLimit,
  phalaReasoningControls,
  PhalaResponse,
  type PhalaModel,
} from "../src/sync/providers/phala.js";

function model(overrides: Partial<PhalaModel> = {}): PhalaModel {
  return {
    id: "qwen/qwen4-35b-a3b",
    name: "Qwen: Qwen4 35B A3B",
    input_modalities: ["text", "image", "video"],
    output_modalities: ["text"],
    context_length: 1_048_576,
    max_output_length: 131_072,
    pricing: { prompt: "0.00000006", completion: "0.00000036", input_cache_read: "0.000000003" },
    supported_features: ["json_mode", "reasoning", "structured_outputs", "tools"],
    supported_endpoints: ["/v1/chat/completions", "/v1/completions"],
    reasoning: { mandatory: false, supported_efforts: ["xhigh", "high", "low"], default_effort: "high", default_enabled: true },
    ...overrides,
  } as PhalaModel;
}

function transcription(overrides: Partial<PhalaModel> = {}): PhalaModel {
  return model({
    id: "openai/whisper-large-v3",
    name: "OpenAI: Whisper Large v3",
    input_modalities: ["audio"],
    output_modalities: ["transcription"],
    context_length: undefined,
    max_output_length: undefined,
    pricing: { prompt: "0", completion: "0", audio_transcription: "0.0001" },
    supported_features: [],
    supported_endpoints: ["/v1/audio/transcriptions"],
    reasoning: null,
    ...overrides,
  });
}

const context = { existing: () => undefined, authored: () => undefined };

// What translateModel returns for a patched (non-v2-body) model.
type Synced = { model: Record<string, unknown>; v2Set?: Record<string, unknown>; notices?: string[] };
const translate = (row: PhalaModel, ctx: Parameters<typeof phala.translateModel>[1] = context) =>
  phala.translateModel(row, ctx) as unknown as Synced;

test("Phala is registered for scheduled sync and fetches its public catalog without credentials", async () => {
  expect(syncProviderMatrix().include.some((entry) => entry.provider === phala.id)).toBe(true);
  let request: Request | undefined;
  const rows = Array.from({ length: 20 }, (_, index) => model({ id: `example/model-${index}` }));
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    request = input instanceof Request ? new Request(input, init) : new Request(input.toString(), init);
    return Response.json({ data: rows });
  }) as unknown as typeof fetch;
  await fetchPhalaModels(fetcher);
  expect(request!.url).toBe("https://inference.phala.com/v1/models");
  expect(request!.headers.get("authorization")).toBeNull();

  const unavailable = (async () => new Response("Unavailable", { status: 503 })) as unknown as typeof fetch;
  expect(fetchPhalaModels(unavailable)).rejects.toThrow("503");
  const truncated = (async () => Response.json({ data: rows.slice(0, 5) })) as unknown as typeof fetch;
  expect(fetchPhalaModels(truncated)).rejects.toThrow("truncated");
});

test("duplicate and malformed inventories fail before any catalog writes", () => {
  expect(() => PhalaResponse.parse({ data: [model(), model()] })).toThrow("duplicate model IDs");
  expect(() => PhalaResponse.parse({ data: [model({ context_length: -1 })] })).toThrow();
  expect(() => PhalaResponse.parse({ data: [model({ pricing: { prompt: "1e-7", completion: "0" } })] })).toThrow();
  expect(() => PhalaResponse.parse({ data: [model({ supported_endpoints: [] })] })).toThrow();
});

test("new files resolve to lab models; phala/ variants are authored by hand", () => {
  expect(phalaBaseModel("qwen/qwen4-35b-a3b")).toBe("alibaba/qwen4-35b-a3b");
  expect(phalaBaseModel("meta-llama/llama-3.3-70b-instruct")).toBe("meta/llama-3.3-70b-instruct");
  expect(phalaBaseModel("phala/qwen4-35b-a3b-uncensored")).toBeUndefined();
  expect(phala.translateModel(model({ id: "phala/qwen4-35b-a3b-uncensored" }), context)).toBeUndefined();
  expect(phala.translateModel(model({ id: "example/unknown-chat" }), context)).toBeUndefined();
});

test("reasoning controls follow the published effort levels and are never invented", () => {
  // switchable, levels without "none": a toggle plus the levels, low to high, and the default
  const switchable = phalaReasoningControls(model().reasoning)!;
  expect(switchable.options).toEqual([{ type: "toggle" }, { type: "effort", values: ["low", "high", "xhigh"] }]);
  expect(switchable.default).toEqual({ type: "effort", value: "high" });
  expect(switchable.header).toContain("reasoning.enabled = true|false");
  // always on: levels only; a published budget adds budget_tokens
  const mandatory = phalaReasoningControls({ mandatory: true, supported_efforts: ["max", "high", "low"], supports_max_tokens: true })!;
  expect(mandatory.options).toEqual([{ type: "effort", values: ["low", "high", "max"] }, { type: "budget_tokens" }]);
  expect(mandatory.default).toBeUndefined();
  expect(mandatory.header).toContain("reasoning.max_tokens");
  // no levels listed, or an unknown level: nothing is published
  expect(phalaReasoningControls({ mandatory: false, default_enabled: true })).toBeUndefined();
  expect(phalaReasoningControls({ mandatory: true, supported_efforts: ["turbo"] })).toBeUndefined();
  expect(phalaReasoningControls(null)).toBeUndefined();
  // a new reasoning model without published levels waits for hand-authored controls
  expect(() => phala.translateModel(model({ reasoning: { mandatory: false } }), context)).toThrow("supported_efforts");
});

test("limits are copied as stated, and a field the catalog leaves out keeps the file's value", () => {
  // Input and output share the context, so an output equal to it is a real cap.
  const shared = model({ context_length: 262_144, max_output_length: 262_144 });
  expect(phalaLimit(shared, { limit: { context: 128_000, output: 8_192 } } as never)).toEqual({ context: 262_144, output: 262_144 });
  expect(phalaLimit(model(), undefined)).toEqual({ context: 1_048_576, output: 131_072 });
  const unstated = model({ context_length: undefined, max_output_length: undefined });
  expect(phalaLimit(unstated, { limit: { context: 448, output: 448 } } as never)).toEqual({ context: 448, output: 448 });
  expect(phalaLimit(unstated, undefined)).toEqual({ context: undefined, output: undefined });
});

test("chat rows convert prices exactly and take the lab's MIME types for each listed kind", () => {
  const translated = translate(model());
  expect(translated.model).toMatchObject({
    base_model: "alibaba/qwen4-35b-a3b",
    structured_output: true,
    cost: { input: 0.06, output: 0.36, cache_read: 0.003 },
    limit: { output: 131_072 },
    reasoning_options: [{ type: "toggle" }, { type: "effort", values: ["low", "high", "xhigh"] }],
  });
  expect(translated.v2Set?.["capabilities.reasoning.default"]).toEqual({ type: "effort", value: "high" });

  // Gemma 4 31B's lab lists no video type, so the catalog's video is left out and reported.
  const gemma = translate(model({
    id: "google/gemma-4-31b-it",
    input_modalities: ["image", "text", "video"],
    reasoning: { mandatory: false, supported_efforts: ["high"] },
  }));
  expect(gemma.model.modalities).toBeUndefined();
  expect(gemma.notices?.[0]).toContain("video left out");

  // GLM-OCR's lab takes PDF and images through its own API; the chat route takes text and images.
  const ocr = translate(model({
    id: "z-ai/glm-ocr",
    input_modalities: ["text", "image"],
    context_length: 8_192,
    max_output_length: 8_192,
    supported_features: ["json_mode", "structured_outputs"],
    reasoning: null,
  }));
  expect(ocr.v2Set?.["modalities.input"]).toEqual(["text", "image/jpeg", "image/png"]);
});

test("transcription rows sync the per-second price and keep limits the catalog leaves out", () => {
  const created = phala.translateModel(transcription(), context) as unknown as { v2: Record<string, unknown> };
  expect(created.v2).toEqual({
    schema: 2,
    v2_only: true,
    base_model: "openai/whisper-large-v3",
    api: { transcriptions: { sdk: { aisdk: "@ai-sdk/openai", opencodeai: "@opencode/ai/providers/openai-compatible/transcriptions" } } },
    cost: { audio: { input: { unit: "second", price: 0.0001 } } },
  });
  const authored = { base_model: "mistral/voxtral-small-24b-2507", limit: { context: 0, output: 0 } };
  const existing = translate(
    transcription({ id: "mistralai/voxtral-small-24b-2507", pricing: { prompt: "0", completion: "0", audio_transcription: "0.00005" } }),
    { existing: () => authored as never, authored: () => authored as never },
  );
  expect(existing.model).toMatchObject({ base_model: "mistral/voxtral-small-24b-2507", limit: { context: 0, output: 0 } });
  expect(existing.v2Set).toEqual({ "cost.audio.input": { unit: "second", price: 0.00005 } });
  // Stated limits are synced like any other model's; these equal the lab's, so they are inherited.
  const stated = translate(
    transcription({ id: "mistralai/voxtral-small-24b-2507", context_length: 32_768, max_output_length: 32_768 }),
    { existing: () => authored as never, authored: () => authored as never },
  );
  expect(stated.model.limit).toBeUndefined();
  // a chat lab model on the transcription endpoint needs hand-authored overrides
  expect(phala.translateModel(transcription({ id: "mistralai/voxtral-small-24b-2507" }), context)).toBeUndefined();
});

test("sync creates, updates, keeps authored controls and removes models the catalog drops", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "models-dev-phala-sync-"));
  const modelsDir = path.join(root, "providers/phala/models");
  await mkdir(modelsDir, { recursive: true });
  await copyFile(path.join(import.meta.dirname, "../../../providers/phala/provider.toml"), path.join(root, "providers/phala/provider.toml"));
  for (const lab of ["alibaba/qwen4-35b-a3b", "openai/whisper-large-v3"]) {
    await mkdir(path.join(root, "models", path.dirname(lab)), { recursive: true });
    await copyFile(path.join(import.meta.dirname, `../../../models/${lab}.toml`), path.join(root, `models/${lab}.toml`));
  }
  let data = [model(), transcription()];
  const provider = { ...phala, modelsDir, fetchModels: async () => ({ data }) };
  const chat = Bun.file(path.join(modelsDir, "qwen/qwen4-35b-a3b.toml"));
  try {
    expect((await syncProvider(provider, { openIssues: false })).created).toBe(2);
    const generated = (await generate(path.join(root, "providers"))).phala!.models["qwen/qwen4-35b-a3b"]!;
    expect(generated.cost).toEqual({ input: 0.06, output: 0.36, cache_read: 0.003 });
    expect(generated.limit.output).toBe(131_072);
    expect(await chat.text()).toContain("cache = { implicit = true }");
    expect(await chat.text()).toContain('default = { type = "effort", value = "high" }');
    expect(await syncProvider(provider, { openIssues: false })).toMatchObject({ created: 0, updated: 0, deleted: 0, unchanged: 2 });

    // A price change updates the file; dropped levels keep the authored controls.
    data = [model({ pricing: { prompt: "0.00000008", completion: "0.00000036" }, reasoning: { mandatory: false } }), transcription()];
    expect((await syncProvider(provider, { openIssues: false })).updated).toBe(1);
    const updated = await chat.text();
    expect(updated).toContain("price = 0.08");
    expect(updated).not.toContain("read = 0.003");
    expect(updated).toContain('effort = ["low", "high", "xhigh"]');

    data = [model()];
    expect((await syncProvider(provider, { openIssues: false })).deleted).toBe(1);
    expect(await Bun.file(path.join(modelsDir, "openai/whisper-large-v3.toml")).exists()).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
