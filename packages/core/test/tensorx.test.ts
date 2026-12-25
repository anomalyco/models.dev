import { expect, test } from "bun:test";

import { patchModelV2 } from "../src/model-file-v2.js";
import { groups, providers, type ExistingModel } from "../src/sync/index.js";
import { MissingReasoningOptionsError } from "../src/sync/missing-reasoning-options.js";
import {
  buildTensorXModel,
  narrowLabModalities,
  tensorx,
  type TensorXModel,
  type TensorXModelInfo,
} from "../src/sync/providers/tensorx.js";

function info(overrides: Partial<TensorXModelInfo> = {}): TensorXModelInfo {
  return {
    mode: "chat",
    max_input_tokens: 262_144,
    max_output_tokens: 64_000,
    max_tokens: 262_144,
    input_cost_per_token: 1.5e-6,
    output_cost_per_token: 4.5e-6,
    cache_read_input_token_cost: 3.75e-7,
    cache_creation_input_token_cost: null,
    supports_vision: true,
    supports_video_input: null,
    supports_pdf_input: null,
    supports_audio_input: null,
    supports_audio_output: null,
    supports_reasoning: true,
    supports_function_calling: true,
    supports_response_schema: null,
    supported_openai_params: ["temperature", "tools"],
    ...overrides,
  };
}

function model(id: string, overrides: Partial<TensorXModelInfo> = {}): TensorXModel {
  return { model_name: id, model_info: info(overrides) };
}

const existingGlm: ExistingModel = {
  base_model: "zhipuai/glm-5.3",
  reasoning: true,
  reasoning_options: [{ type: "toggle" }],
  temperature: false,
  structured_output: true,
  cost: { input: 1.75, output: 4.5, cache_read: 0.44 },
  limit: { context: 1_048_576, output: 64_000 },
};

const context = (
  models: Record<string, ExistingModel>,
  v2Docs: Record<string, Record<string, unknown>> = {},
) => ({
  existing: (id: string) => models[id],
  authored: (id: string) => models[id],
  v2: (id: string) => v2Docs[id],
});

test("TensorX sync is registered for direct and hourly runs", () => {
  expect(providers.tensorx).toBe(tensorx);
  expect(groups.direct).toContain("tensorx");
});

test("null capability flags keep the authored values", () => {
  const synced = buildTensorXModel(
    model("z-ai/glm-5.3", { supports_reasoning: null, supports_function_calling: null, supports_vision: null }),
    { ...existingGlm, tool_call: true },
    undefined,
  );
  // Reasoning and tool calling equal the lab card, so nothing is restated;
  // authored host values that differ from the lab survive.
  expect(synced).toMatchObject({
    reasoning_options: existingGlm.reasoning_options,
    structured_output: true,
    temperature: false,
  });
  expect("reasoning" in synced).toBe(false); // lab owns it; never restated as false
  expect("tool_call" in synced).toBe(false);
});

test("a null reasoning flag on a new model is withheld like a true one", () => {
  expect(() =>
    buildTensorXModel(model("deepseek/deepseek-v7", { supports_reasoning: null }), undefined, undefined),
  ).toThrow(MissingReasoningOptionsError);
});

test("embeddings sync with the embeddings wire API and match lab/peer visibility", () => {
  const result = tensorx.translateModel(
    model("qwen/qwen3-embedding-8b", {
      mode: "embedding",
      supports_reasoning: null,
      output_cost_per_token: null,
    }),
    context({}),
  );
  const v2 = result && "v2" in result ? result.v2 : undefined;
  expect(v2).toMatchObject({
    schema: 2,
    base_model: "alibaba/qwen3-embedding-8b",
    limit: { context: 262_144 },
    api: {
      embeddings: {
        sdk: { opencodeai: "@opencode/ai/providers/openai-compatible/embeddings" },
      },
    },
    cost: { text: { input: { price: 1.5 }, output: { price: 0 } } },
  });
  expect(v2 && "v2_only" in v2).toBe(false);
});

test("an embedding without a canonical base model or token price is left to hand authoring", () => {
  expect(
    tensorx.translateModel(
      model("qwen/qwen3-embedding-8b", { mode: "embedding", input_cost_per_token: null }),
      context({}),
    ),
  ).toBeUndefined();
  expect(
    tensorx.translateModel(
      model("acme/unknown-embedding-v1", { mode: "embedding" }),
      context({}),
    ),
  ).toBeUndefined();
});

test("embeddings preserve authored status", () => {
  const result = tensorx.translateModel(
    model("qwen/qwen3-embedding-8b", { mode: "embedding", output_cost_per_token: null }),
    context({
      "qwen/qwen3-embedding-8b": {
        base_model: "alibaba/qwen3-embedding-8b",
        status: "deprecated",
      },
    }),
  );
  expect(result && "v2" in result ? result.v2 : undefined).toMatchObject({
    status: "deprecated",
  });
});

test("authored cache prices survive gateway-null cache flags", () => {
  const synced = buildTensorXModel(
    model("z-ai/glm-5.3", { cache_creation_input_token_cost: null, cache_read_input_token_cost: null }),
    { ...existingGlm, cost: { input: 1.75, output: 4.5, cache_read: 0.44, cache_write: 1.1 } },
    undefined,
  );
  expect(synced).toMatchObject({ cost: { cache_read: 0.44, cache_write: 1.1 } });
});

test("parseModels merges per-deployment rows deterministically", () => {
  const merged = tensorx.parseModels({
    data: [
      { model_name: "z-ai/glm-5.3", model_info: info({ max_output_tokens: 64_000, input_cost_per_token: 1e-6 }) },
      { model_name: "z-ai/glm-5.3", model_info: info({ max_output_tokens: 32_768, supports_vision: false, input_cost_per_token: 2e-6 }) },
      { model_name: "z-ai/glm-5.3", model_info: info({ max_output_tokens: 64_000, input_cost_per_token: 1.5e-6 }) },
    ],
  });
  expect(merged).toHaveLength(1);
  expect(merged[0]!.model_info.max_output_tokens).toBe(32_768);
  // Priced at the highest charging deployment: the catalog must not
  // under-report what a request can cost.
  expect(merged[0]!.model_info.input_cost_per_token).toBe(2e-6);
  // Deployments disagree on vision: the sync stays conservative (no image
  // support advertised) and reports the conflict via sourceNotices.
  expect(merged[0]!.model_info.supports_vision).toBe(false);
  expect(tensorx.sourceNotices!()).toEqual(
    expect.arrayContaining([expect.stringMatching(/z-ai\/glm-5\.3.*supports_vision/)]),
  );
});

test("reasoning-control conflicts keep authored controls and keep the notice", () => {
  const merged = tensorx.parseModels({
    data: [
      { model_name: "z-ai/glm-5.3", model_info: info({ supports_reasoning: true }) },
      { model_name: "z-ai/glm-5.3", model_info: info({ supports_reasoning: false }) },
    ],
  })[0]!;
  const synced = buildTensorXModel(merged, existingGlm, undefined);
  expect(synced).toMatchObject({ reasoning_options: existingGlm.reasoning_options });
  if ("reasoning" in synced) expect(synced.reasoning).not.toBe(false);
  expect(tensorx.sourceNotices!()).toEqual(
    expect.arrayContaining([expect.stringMatching(/supports_reasoning/)]),
  );
});

test("mode conflicts resolve by majority with a deterministic tie-break", () => {
  const merged = tensorx.parseModels({
    data: [
      { model_name: "moonshotai/kimi-k3", model_info: info({ mode: "chat" }) },
      { model_name: "moonshotai/kimi-k3", model_info: info({ mode: "completion" }) },
      { model_name: "moonshotai/kimi-k3", model_info: info({ mode: "chat" }) },
    ],
  });
  expect(merged[0]!.model_info.mode).toBe("chat");
});

test("parseModels resets conflict notices between calls", () => {
  tensorx.parseModels({
    data: [
      { model_name: "z-ai/glm-5.3", model_info: info({ max_output_tokens: 1 }) },
      { model_name: "z-ai/glm-5.3", model_info: info({ max_output_tokens: 2 }) },
    ],
  });
  expect(tensorx.sourceNotices!()).not.toHaveLength(0);
  tensorx.parseModels({ data: [{ model_name: "z-ai/glm-5.3", model_info: info() }] });
  expect(tensorx.sourceNotices!()).toHaveLength(0);
});

test("parseModels refuses to run on an empty or chat-less list", () => {
  expect(() => tensorx.parseModels({ data: [] })).toThrow("empty model list");
  expect(() =>
    tensorx.parseModels({ data: [{ model_name: "whisper", model_info: info({ mode: "audio_transcription" }) }] }),
  ).toThrow("none in a chat mode");
});

test("base-model sync does not restate lab modalities", () => {
  const synced = buildTensorXModel(model("z-ai/glm-5.3"), existingGlm, undefined);
  expect("modalities" in synced && synced.modalities !== undefined).toBe(false);
  expect(synced).toMatchObject({
    cost: { input: 1.5, output: 4.5, cache_read: 0.375 },
    limit: { context: 262_144, output: 64_000 },
  });
});

test("a new reasoning model without known controls raises MissingReasoningOptionsError", () => {
  expect(() =>
    buildTensorXModel(model("deepseek/deepseek-v7", { supports_reasoning: true }), undefined, undefined),
  ).toThrow(MissingReasoningOptionsError);
});

test("retained files and skipped modes surface in the sync report", () => {
  expect(tensorx.missingNotice!(["providers/tensorx/models/z-ai/glm-5.toml"])).toEqual([
    "1 local TensorX models are absent from /v1/model/info and were retained for manual lifecycle review.",
    "Retained local paths: `providers/tensorx/models/z-ai/glm-5.toml`",
  ]);
  expect(tensorx.missingNotice!([])).toEqual([]);
  expect(tensorx.skippedNotice!(["Systran/faster-whisper-large-v3"])).toHaveLength(2);
  expect(tensorx.skippedNotice!([])).toEqual([]);
});

test("non-chat modes keep authored entries or get skipped", () => {
  const whisper = model("Systran/faster-whisper-large-v3", { mode: "audio_transcription" });
  expect(tensorx.translateModel(whisper, context({}))).toBeUndefined();
  const authored: ExistingModel = { name: "Whisper" };
  expect(tensorx.translateModel(whisper, context({ [whisper.model_name]: authored }))).toMatchObject({
    model: authored,
  });
  // Unsyncable modes are reported (as skip notices) rather than silently dropped.
  expect(tensorx.sourceID!(model("some/rerank", { mode: "rerank" }))).toBe("some/rerank");
});

test("non-canonical models keep existing name and dates", () => {
  const existing: ExistingModel = {
    name: "Custom Name",
    release_date: "2026-01-15",
    last_updated: "2026-02-01",
    reasoning: false,
  };
  const synced = buildTensorXModel(
    model("chatterbox/custom-chat", { supports_reasoning: false, supports_vision: false }),
    existing,
    existing,
  ) as { name: string; release_date: string; last_updated: string };
  expect(synced.name).toBe("Custom Name");
  expect(synced.release_date).toBe("2026-01-15");
  expect(synced.last_updated).toBe("2026-02-01");
});

const existingGlmFlash: ExistingModel = {
  base_model: "zhipuai/glm-5.3-flash",
  reasoning: true,
  reasoning_options: [{ type: "toggle" }],
  structured_output: true,
  limit: { context: 1_048_576, output: 64_000 },
};

test("modality narrowing subtracts only the denied kind from the lab card", () => {
  // glm-5.3-flash lab card: [text, image, video, pdf].
  const narrowed = buildTensorXModel(
    model("z-ai/glm-5.3-flash", { supports_vision: true, supports_video_input: true, supports_pdf_input: false }),
    existingGlmFlash,
    existingGlmFlash,
  );
  expect(narrowed).toMatchObject({
    modalities: { input: ["text", "image", "video"] },
  });
  // The output denies nothing that would change the lab's `["text"]`, so the
  // override only carries the key that actually changed.
  expect(narrowed.modalities?.output).toBeUndefined();
});

test("audio_output:false alone must not drop image or video inputs", () => {
  // LiteLLM commonly sets supports_audio_output:false on text-only models;
  // with this subtraction logic an output-only denial leaves the input list
  // identical to the lab card, so factorBaseModel drops the override and the
  // provider file inherits all inputs — images and video included.
  const narrowed = buildTensorXModel(
    model("z-ai/glm-5.3-flash", {
      supports_vision: true,
      supports_video_input: true,
      supports_pdf_input: true,
      supports_audio_output: false,
    }),
    existingGlmFlash,
    existingGlmFlash,
  );
  expect(narrowed.modalities).toBeUndefined();
});

test("a model that takes every lab input keeps inherited modalities", () => {
  const kept = buildTensorXModel(
    model("z-ai/glm-5.3-flash", { supports_vision: true, supports_video_input: true, supports_pdf_input: true }),
    existingGlmFlash,
    existingGlmFlash,
  );
  expect(kept.modalities).toBeUndefined();
});

test("missing video and PDF flags drop those inputs", () => {
  // The gateway only reports these flags where the input works.
  const { supports_video_input: _video, supports_pdf_input: _pdf, ...withoutFlags } = info();
  for (const model_info of [withoutFlags, info()]) {
    const narrowed = buildTensorXModel(
      { model_name: "z-ai/glm-5.3-flash", model_info },
      existingGlmFlash,
      existingGlmFlash,
    );
    expect(narrowed.modalities).toMatchObject({ input: ["text", "image"] });
  }
});

test("a missing vision flag alone does not drop images", () => {
  const kept = buildTensorXModel(
    model("z-ai/glm-5.3-flash", { supports_vision: null, supports_video_input: true, supports_pdf_input: true }),
    existingGlmFlash,
    existingGlmFlash,
  );
  expect(kept.modalities).toBeUndefined();
});

test("video and PDF need every deployment to report true", () => {
  const merge = (...flags: Array<boolean | null | undefined>) =>
    tensorx.parseModels({
      data: flags.map((flag) => model("a/b", { supports_video_input: flag, supports_pdf_input: flag })),
    })[0]!.model_info;
  expect(merge(true, true)).toMatchObject({ supports_video_input: true, supports_pdf_input: true });
  expect(merge(true, undefined)).toMatchObject({ supports_video_input: false, supports_pdf_input: false });
  expect(tensorx.sourceNotices!()).toHaveLength(2);
  expect(merge(true, null)).toMatchObject({ supports_video_input: false, supports_pdf_input: false });
  merge(undefined, null);
  expect(tensorx.sourceNotices!()).toEqual([]);
});

test("a first narrowing takes exact MIME types from the lab file", () => {
  const id = "z-ai/glm-5.3-flash";
  // No [modalities] in the file, then a file already narrowed to text.
  for (const v2 of [{}, { modalities: { input: ["text"], output: ["text"] } }]) {
    const result = tensorx.translateModel(model(id), context({ [id]: existingGlmFlash }, { [id]: v2 }));
    expect(result && "v2Set" in result ? result.v2Set : undefined).toEqual({
      "modalities.input": ["text", "image/jpeg", "image/png"],
      "modalities.output": ["text"],
    });
  }
});

test("an authored display name on a base_model file survives", () => {
  const named = (name: string) =>
    buildTensorXModel(model("z-ai/glm-5.3-flash"), { ...existingGlmFlash, name }, undefined);
  expect(named("GLM Flash (latest)")).toMatchObject({ name: "GLM Flash (latest)" });
});

test("narrowing keeps the authored v2 exact MIME types via context.v2", () => {
  const result = tensorx.translateModel(
    model("z-ai/glm-5.3-flash", { supports_vision: true, supports_video_input: true, supports_pdf_input: false }),
    context(
      { ["z-ai/glm-5.3-flash"]: existingGlmFlash },
      {
        ["z-ai/glm-5.3-flash"]: {
          modalities: {
            input: ["text", "image/jpeg", "image/png", "video/mp4", "video/x-matroska", "video/quicktime"],
            output: ["text"],
          },
        },
      },
    ),
  );
  expect(result && "v2Set" in result ? result.v2Set : undefined).toMatchObject({
    "modalities.input": ["text", "image/jpeg", "image/png", "video/mp4", "video/x-matroska", "video/quicktime"],
    "modalities.output": ["text"],
  });
});

test("a vision denial also drops video, not only images", () => {
  const result = buildTensorXModel(
    model("z-ai/glm-5.3-flash", { supports_vision: false, supports_video_input: true, supports_pdf_input: true }),
    existingGlmFlash,
    existingGlmFlash,
  );
  expect(result.modalities).toMatchObject({ input: ["text", "pdf"] });
  expect(result.modalities?.output).toBeUndefined();
});

test("removing a denial deletes the narrowed modalities in patchModelV2", () => {
  const patched = patchModelV2(
    { base_model: "zhipuai/glm-5.3-flash", modalities: { input: ["text"], output: ["text"] } },
    { modalities: { input: ["text"], output: ["text"] } },
    { modalities: undefined },
  );
  expect(patched.modalities).toBeUndefined();
});

test("a denial of a kind not on the lab card is a no-op, not a rewrite", () => {
  // text-only lab with the gateway declaring no images.
  const narrowed = narrowLabModalities(
    "zhipuai/glm-5.2",
    { ...info({}), supports_vision: false, supports_audio_output: false },
    undefined,
    { input: ["text"], output: ["text"] },
  );
  expect(narrowed.v1).toBeUndefined();
  expect(narrowed.v2Set).toBeUndefined();
});


test("output-only denial keeps the input list's full MIME detail", () => {
  // Round-4 regression: when audio_output is denied, the unchanged input list
  // must still be written via v2Set (factorBaseModel drops the unchanged input
  // from the v1 override, and sync/index.ts would otherwise fill it back from
  // the lab's generic v1 view and lose MIME detail).
  const lab = { input: ["text", "image/png", "audio/wav"], output: ["text", "audio/wav"] };
  const narrowed = narrowLabModalities(
    "whatever/lab-with-audio-out",
    { ...info({}), supports_audio_output: false },
    lab,
    lab,
  );
  expect(narrowed.v2Set).toMatchObject({
    "modalities.input": ["text", "image/png", "audio/wav"],
    "modalities.output": ["text"],
  });
});

test("fetchModels fails closed when TENSORX_API_KEY is unset", async () => {
  const prev = process.env.TENSORX_API_KEY;
  delete process.env.TENSORX_API_KEY;
  try {
    await expect(tensorx.fetchModels()).rejects.toThrow("TENSORX_API_KEY");
  } finally {
    if (prev !== undefined) process.env.TENSORX_API_KEY = prev;
  }
});
