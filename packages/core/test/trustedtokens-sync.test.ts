import { expect, test } from "bun:test";
import { cpSync, readFileSync, symlinkSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { syncProvider, type ExistingModel, type SyncProvider } from "../src/sync/index.js";
import {
  buildTrustedTokensModel,
  catalogID,
  exactModalitiesFor,
  parseTrustedTokensModels,
  resolveTrustedTokensBaseModel,
  trustedtokens,
  type TrustedTokensModel,
} from "../src/sync/providers/trustedtokens.js";

function ttModel(overrides: Partial<TrustedTokensModel> = {}): TrustedTokensModel {
  return {
    id: "zai-org/GLM-5.3",
    name: "Z.ai: GLM-5.3",
    model_type: "chat",
    description: "A test model served by TrustedTokens.",
    hugging_face_id: "zai-org/GLM-5.3",
    aliases: [],
    is_free: false,
    quantization: "nvfp4",
    status: "active",
    context_length: 230_000,
    max_input_tokens: 229_999,
    input_modalities: ["text"],
    output_modalities: ["text"],
    pricing: { currency: "EUR", unit: "per_million_tokens", input: "1.5", output: "4.5", cache_read: "0.3" },
    capabilities: {
      tools: true,
      json_mode: true,
      json_schema: true,
      vision: false,
      pdf_input: false,
      streaming: true,
    },
    supported_sampling_parameters: ["temperature", "top_p", "top_k", "seed", "max_tokens", "stop"],
    reasoning: { supported: true, supported_efforts: ["max", "high", "low"], default_effort: "high", can_disable: true },
    ...overrides,
  };
}

const emptyContext = { existing: () => undefined, authored: () => undefined, v2: () => undefined };

test("TrustedTokens parses the public response and guards against truncated or unsafe inventories", () => {
  const models = Array.from({ length: 10 }, (_, index) => ttModel({ id: `org/model-${index}`, hugging_face_id: undefined }));
  expect(parseTrustedTokensModels({ data: models })).toHaveLength(10);
  expect(() => parseTrustedTokensModels({ data: models.slice(0, 9) })).toThrow(/only 9 models/);
  expect(() => parseTrustedTokensModels({ data: [...models, models[0]] })).toThrow(/twice/);
  expect(() => parseTrustedTokensModels({ data: [...models.slice(0, 9), ttModel({ id: "../escape" })] })).toThrow(/Unsafe model id/);
});

test("TrustedTokens keeps tngtech but drops host-only group prefixes and keeps row ids stable", () => {
  expect(catalogID("tng/private-model")).toBe("private-model");
  expect(catalogID("tng-internal/private-model")).toBe("private-model");
  expect(catalogID("tngtech/DeepSeek-TNG-R1T2-Chimera")).toBe("tngtech/DeepSeek-TNG-R1T2-Chimera");
  expect(catalogID("zai-org/GLM-5.3")).toBe("zai-org/GLM-5.3");
});

test("TrustedTokens resolves lab aliases, vendor prefixes, and quantized host ids", () => {
  expect(resolveTrustedTokensBaseModel(ttModel())).toBe("zhipuai/glm-5.3");
  expect(resolveTrustedTokensBaseModel(ttModel({
    id: "Qwen/Qwen4-35B-A3B-FP8",
    hugging_face_id: "Qwen/Qwen4-35B-A3B-FP8",
  }))).toBe("alibaba/qwen4-35b-a3b");
  expect(resolveTrustedTokensBaseModel(ttModel({
    id: "nvidia/NVIDIA-Nemotron-3.5-Super-VL-120B-A12B",
    hugging_face_id: "nvidia/NVIDIA-Nemotron-3.5-Super-VL-120B-A12B",
  }))).toBe("nvidia/nemotron-3.5-super-vl-120b-a12b");
  expect(resolveTrustedTokensBaseModel(ttModel({
    id: "tencent/Hy4-flash-FP8",
    hugging_face_id: "tencent/Hy4-flash-FP8",
  }))).toBe("tencent/hy4-flash");
  expect(resolveTrustedTokensBaseModel(ttModel({
    id: "deepseek-ai/DeepSeek-V4.1-Flash-1214",
    hugging_face_id: "deepseek-ai/DeepSeek-V4.1-Flash-1214",
  }))).toBe("deepseek/deepseek-v4.1-flash-1214");
  expect(resolveTrustedTokensBaseModel(ttModel({
    id: "tngtech/DeepSeek-TNG-R1T2-Chimera",
    hugging_face_id: "tngtech/DeepSeek-TNG-R1T2-Chimera",
  }))).toBe("tngtech/deepseek-tng-r1t2-chimera");
});

test("TrustedTokens builds reasoning controls only from supported_efforts, never from can_disable", () => {
  const built = buildTrustedTokensModel(ttModel(), "zhipuai/glm-5.3", undefined, undefined);
  expect(built).toMatchObject({
    base_model: "zhipuai/glm-5.3",
    reasoning_options: [{ type: "effort", values: ["low", "high", "max"] }],
  });
  const single = buildTrustedTokensModel(
    ttModel({ reasoning: { supported: true, supported_efforts: ["high"], can_disable: true } }),
    "zhipuai/glm-5.3",
    undefined,
    undefined,
  );
  expect(single).not.toHaveProperty("reasoning_options");
  expect(JSON.stringify(built)).not.toContain("toggle");
});

test("TrustedTokens keeps hand-probed reasoning controls on existing files", () => {
  const existing: ExistingModel = {
    base_model: "deepseek/deepseek-v4.1-flash-1017",
    reasoning: true,
    reasoning_options: [{ type: "effort", values: ["none", "low", "high", "max"] }],
  };
  const built = buildTrustedTokensModel(
    ttModel({
      id: "deepseek-ai/DeepSeek-V4.1-Flash-1017",
      hugging_face_id: "deepseek-ai/DeepSeek-V4.1-Flash-1017",
      context_length: 1_048_576,
      reasoning: { supported: true, supported_efforts: ["max", "high", "low"], can_disable: true },
    }),
    existing.base_model,
    existing,
    existing,
  );
  expect(built).toMatchObject({
    reasoning_options: [{ type: "effort", values: ["none", "low", "high", "max"] }],
  });
});

test("TrustedTokens creates override-only base_model files without pricing data", () => {
  const built = buildTrustedTokensModel(
    ttModel({
      input_modalities: ["text", "image"],
      capabilities: { tools: true, json_mode: true, json_schema: false, vision: true, pdf_input: false, streaming: true },
    }),
    "zhipuai/glm-5.3",
    undefined,
    undefined,
  );
  expect(built).toMatchObject({
    base_model: "zhipuai/glm-5.3",
    structured_output: true,
    modalities: { input: ["text", "image"] },
    limit: { context: 230_000 },
  });
  // Inherited lab facts (reasoning support, tools, output modalities) are not restated.
  expect(built).not.toHaveProperty("tool_call");
  expect(built).not.toHaveProperty("reasoning");
  expect(built).not.toHaveProperty("modalities.output");
  expect(built).not.toHaveProperty("cost");
  expect(built).not.toHaveProperty("name");
  expect(built).not.toHaveProperty("description");
  expect(built).not.toHaveProperty("release_date");
  expect(built).not.toHaveProperty("limit.output");
});

test("TrustedTokens takes exact lab MIME types for new linked files whose served kinds differ", () => {
  const glmFlash = ttModel({
    id: "zai-org/GLM-5.3-Flash",
    hugging_face_id: "zai-org/GLM-5.3-Flash",
    context_length: 1_048_576,
    input_modalities: ["text", "image"],
  });
  expect(exactModalitiesFor("zhipuai/glm-5.3-flash", glmFlash)).toEqual({
    modalities: {
      input: ["text", "image/jpeg", "image/png"],
      output: ["text"],
    },
  });
  // Serving every lab kind inherits the lab's list instead of writing an override.
  const gemma = ttModel({
    id: "google/gemma-4-26B-A4B-it",
    hugging_face_id: "google/gemma-4-26B-A4B-it",
    context_length: 262_144,
    input_modalities: ["text", "image"],
  });
  expect(exactModalitiesFor("google/gemma-4-26b-a4b-it", gemma)).toBeUndefined();
});

test("TrustedTokens uses served output and input limits and ignores context above the lab window", () => {
  const capped = buildTrustedTokensModel(
    ttModel({ context_length: 100_000 }),
    "zhipuai/glm-5.3",
    undefined,
    undefined,
  );
  expect(capped).toMatchObject({ limit: { context: 100_000, output: 100_000 } });

  const servedOutput = buildTrustedTokensModel(
    ttModel({ max_output_tokens: 32_000 }),
    "zhipuai/glm-5.3",
    undefined,
    undefined,
  );
  expect(servedOutput).toMatchObject({ limit: { context: 230_000, output: 32_000 } });

  const existing: ExistingModel = { base_model: "zhipuai/glm-5.3", limit: { context: 230_000, output: 131_072 } };
  const tooLarge = buildTrustedTokensModel(
    ttModel({ context_length: 2_000_000 }),
    existing.base_model,
    existing,
    existing,
  );
  expect(tooLarge).toMatchObject({ limit: { context: 230_000 } });
});

test("TrustedTokens maps endpoint status while preserving curated beta statuses", () => {
  const existing: ExistingModel = { base_model: "zhipuai/glm-5.3", status: "deprecated" };
  const active = buildTrustedTokensModel(ttModel({ status: "active" }), existing.base_model, existing, existing);
  expect(active).not.toHaveProperty("status");
  const deprecated = buildTrustedTokensModel(ttModel({ status: "deprecated" }), existing.base_model, existing, existing);
  expect(deprecated).toMatchObject({ status: "deprecated" });

  const beta: ExistingModel = { base_model: "zhipuai/glm-5.3", status: "beta" };
  expect(buildTrustedTokensModel(ttModel({ status: "active" }), beta.base_model, beta, beta)).toMatchObject({ status: "beta" });
  expect(buildTrustedTokensModel(ttModel({ status: "deprecated" }), beta.base_model, beta, beta)).toMatchObject({ status: "deprecated" });
});

test("TrustedTokens keeps existing authored pricing/capabilities data it does not own", () => {
  const existing: ExistingModel = {
    base_model: "zhipuai/glm-5.3",
    cost: { input: 1, output: 2 },
  };
  const built = buildTrustedTokensModel(ttModel(), existing.base_model, existing, existing);
  expect(built).toMatchObject({ cost: { input: 1, output: 2 } });
});

test("TrustedTokens builds auto as a complete standalone host router model", () => {
  const auto = ttModel({
    id: "auto",
    name: "auto",
    hugging_face_id: undefined,
    description: "auto is not a single model but a router.",
    context_length: 1_000_000,
    max_input_tokens: 999_999,
    input_modalities: ["text", "image"],
    capabilities: { tools: true, json_mode: true, json_schema: true, vision: true, pdf_input: false, streaming: true },
    reasoning: { supported: false },
  });
  const translated = trustedtokens.translateModel(auto, emptyContext);
  expect(translated?.id).toBe("auto");
  expect(translated?.model).toMatchObject({
    type: "chat",
    name: "auto",
    description: "auto is not a single model but a router.",
    attachment: true,
    reasoning: false,
    tool_call: true,
    structured_output: true,
    temperature: true,
    open_weights: false,
    modalities: { input: ["text", "image"], output: ["text"] },
    limit: { context: 1_000_000, output: 1_000_000 },
  });
  expect(translated?.model).not.toHaveProperty("cost");
  expect(translated?.model).not.toHaveProperty("base_model");
  expect(translated?.model).toMatchObject({ release_date: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) });
  expect(translated).toMatchObject({
    v2Set: { "capabilities.top_p": true, "capabilities.top_k": true },
  });
});

test("TrustedTokens skips non-chat models silently and reports unlinked new chat models", () => {
  const decision = ttModel({
    id: "perplexity-ai/pplx-decider-flash-v1.2",
    model_type: "decision",
    output_modalities: ["decision"],
  });
  expect(trustedtokens.translateModel(decision, emptyContext)).toBeUndefined();
  expect(trustedtokens.missingModelID(decision)).toBeUndefined();
  expect(trustedtokens.sourceID(decision)).toBeUndefined();

  const embedding = ttModel({
    id: "tng-embedding/embed-1",
    model_type: "embedding",
    output_modalities: ["embedding"],
  });
  expect(trustedtokens.translateModel(embedding, emptyContext)).toBeUndefined();
  expect(trustedtokens.missingModelID(embedding)).toBeUndefined();
  expect(trustedtokens.sourceID(embedding)).toBeUndefined();

  const unknown = ttModel({
    id: "unknown-labs/new-model",
    hugging_face_id: "unknown-labs/new-model",
  });
  expect(trustedtokens.translateModel(unknown, emptyContext)).toBeUndefined();
  expect(trustedtokens.missingModelID(unknown)).toBe("unknown-labs/new-model");
  expect(trustedtokens.sourceID(unknown)).toBe("unknown-labs/new-model");
});

test("TrustedTokens fails closed when supported_efforts contains an unknown value", () => {
  const mixed = ttModel({
    reasoning: { supported: true, supported_efforts: ["low", "high", "turbo"], can_disable: true },
  });
  expect(trustedtokens.translateModel(mixed, emptyContext)).toBeUndefined();
  expect(trustedtokens.missingModelID(mixed)).toBe("zai-org/GLM-5.3");
  expect(trustedtokens.sourceID(mixed)).toBe("zai-org/GLM-5.3");
  expect(trustedtokens.sourceNotices?.([mixed])?.[0]).toContain("zai-org/GLM-5.3");

  const oneKnown = ttModel({
    reasoning: { supported: true, supported_efforts: ["low", "turbo"], can_disable: true },
  });
  expect(trustedtokens.translateModel(oneKnown, emptyContext)).toBeUndefined();
  expect(trustedtokens.missingModelID(oneKnown)).toBe("zai-org/GLM-5.3");

  expect(() => buildTrustedTokensModel(mixed, "zhipuai/glm-5.3", undefined, undefined))
    .toThrow(/unsupported reasoning effort/);
});

test("TrustedTokens inherits exact MIME modalities when kinds match and writes exact delta sides", () => {
  const gemma = ttModel({
    id: "google/gemma-4-26B-A4B-it",
    hugging_face_id: "google/gemma-4-26B-A4B-it",
    context_length: 262_144,
    input_modalities: ["text", "image"],
    reasoning: { supported: true, supported_efforts: ["medium", "none"], can_disable: true },
  });
  const gemmaResult = trustedtokens.translateModel(gemma, emptyContext);
  expect(gemmaResult?.model).not.toHaveProperty("modalities");
  expect(gemmaResult?.v2Set).toBeUndefined();

  const glmFlash = ttModel({
    id: "zai-org/GLM-5.3-Flash",
    hugging_face_id: "zai-org/GLM-5.3-Flash",
    context_length: 1_048_576,
    input_modalities: ["text", "image"],
  });
  const flashResult = trustedtokens.translateModel(glmFlash, emptyContext);
  expect(flashResult?.v2Set).toEqual({
    "modalities.input": ["text", "image/jpeg", "image/png"],
    "modalities.output": ["text"],
  });
  expect(flashResult?.model).toMatchObject({ modalities: { input: ["text", "image"] } });
});

const REPO = path.join(import.meta.dirname, "..", "..", "..");
const SHIPPED_MODELS = path.join(REPO, "providers", "trustedtokens", "models");

async function tempTrustedCatalog() {
  const root = await mkdtemp(path.join(tmpdir(), "trustedtokens-sync-"));
  const modelsDir = path.join(root, "providers", "trustedtokens", "models");
  await mkdir(path.dirname(modelsDir), { recursive: true });
  cpSync(SHIPPED_MODELS, modelsDir, { recursive: true });
  cpSync(path.join(REPO, "providers", "trustedtokens", "provider.toml"), path.join(root, "providers", "trustedtokens", "provider.toml"));
  symlinkSync(path.join(REPO, "models"), path.join(root, "models"), "dir");
  return { root, modelsDir };
}

function integrationRow(id: string, overrides: Partial<TrustedTokensModel> = {}): TrustedTokensModel {
  return ttModel({ id, name: id, hugging_face_id: id, ...overrides });
}

function liveChatRows(): TrustedTokensModel[] {
  return [
    integrationRow("zai-org/GLM-5.3", { context_length: 230_000, input_modalities: ["text"] }),
    integrationRow("zai-org/GLM-5.3-Flash", { context_length: 1_048_576, input_modalities: ["text", "image"] }),
    integrationRow("tngtech/DeepSeek-TNG-R1T2-Chimera", {
      context_length: 65_536,
      input_modalities: ["text"],
      reasoning: { supported: true, can_disable: false },
    }),
    integrationRow("google/gemma-4-26B-A4B-it", {
      context_length: 262_144,
      input_modalities: ["text", "image"],
      reasoning: { supported: true, supported_efforts: ["medium", "none"], can_disable: true },
    }),
    integrationRow("nvidia/NVIDIA-Nemotron-3.5-Super-VL-120B-A12B", {
      context_length: 262_144,
      input_modalities: ["text", "image"],
      reasoning: { supported: true, supported_efforts: ["medium", "none"], can_disable: true },
    }),
    integrationRow("openai/gpt-oss-120b", {
      context_length: 131_072,
      input_modalities: ["text"],
      reasoning: { supported: true, supported_efforts: ["high", "medium", "low"], can_disable: true },
    }),
    integrationRow("deepseek-ai/DeepSeek-V4.1-Flash-1017", {
      status: "deprecated",
      context_length: 1_048_576,
      input_modalities: ["text", "image"],
    }),
    integrationRow("deepseek-ai/DeepSeek-V4.1-Flash-1214", {
      context_length: 1_048_576,
      input_modalities: ["text", "image"],
    }),
    integrationRow("Qwen/Qwen3.8-27B", {
      context_length: 1_000_000,
      input_modalities: ["text", "image"],
      reasoning: { supported: true, supported_efforts: ["xhigh", "medium", "low", "none"], can_disable: true },
    }),
    integrationRow("Qwen/Qwen4-35B-A3B-FP8", {
      context_length: 1_048_576,
      input_modalities: ["text", "image"],
      reasoning: { supported: true, supported_efforts: ["xhigh", "high", "low", "none"], can_disable: true },
    }),
    integrationRow("thinkingmachines/Inkling-2-Mini", {
      context_length: 1_048_576,
      input_modalities: ["text", "image"],
      reasoning: {
        supported: true,
        supported_efforts: ["max", "xhigh", "high", "medium", "low", "minimal", "none"],
        can_disable: true,
      },
    }),
    integrationRow("tencent/Hy4-flash-FP8", {
      context_length: 1_048_576,
      input_modalities: ["text", "image"],
      reasoning: { supported: true, supported_efforts: ["high"], can_disable: true },
    }),
    integrationRow("auto", {
      name: "auto",
      hugging_face_id: undefined,
      context_length: 1_000_000,
      input_modalities: ["text", "image"],
      reasoning: { supported: false },
      capabilities: { tools: true, json_mode: true, json_schema: true, vision: true, pdf_input: false, streaming: true },
    }),
  ];
}

test("TrustedTokens runner preserves the current catalog shape and is idempotent", async () => {
  const { root, modelsDir } = await tempTrustedCatalog();
  try {
    const watched = [
      "google/gemma-4-26B-A4B-it.toml",
      "deepseek-ai/DeepSeek-V4.1-Flash-1017.toml",
      "Qwen/Qwen4-35B-A3B-FP8.toml",
      "zai-org/GLM-5.3-Flash.toml",
      "thinkingmachines/Inkling-2-Mini.toml",
      "tencent/Hy4-flash-FP8.toml",
      "auto.toml",
    ];
    const before = Object.fromEntries(watched.map((file) => [file, readFileSync(path.join(modelsDir, file), "utf8")]));
    const provider = {
      ...trustedtokens,
      modelsDir,
      fetchModels: async () => ({ data: liveChatRows() }),
    } satisfies SyncProvider<TrustedTokensModel>;
    const first = await syncProvider(provider, { openIssues: false });
    expect(first.created).toBe(0);
    expect(first.updated).toBe(0);
    expect(first.deleted).toBe(1);
    expect(first.files.map((file) => file.path)).toEqual([path.join(modelsDir, "Qwen", "Qwen3.6-35B-A3B-FP8.toml")]);
    for (const file of watched) {
      expect(readFileSync(path.join(modelsDir, file), "utf8")).toBe(before[file]!);
    }
    const second = await syncProvider(provider, { openIssues: false, dryRun: true });
    expect(second).toMatchObject({ created: 0, updated: 0, deleted: 0 });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("TrustedTokens deletes existing non-chat files intentionally and creates none for other skipped rows", async () => {
  const { root, modelsDir } = await tempTrustedCatalog();
  try {
    const decisionPath = path.join(modelsDir, "perplexity-ai", "pplx-decider-flash-v1.2.toml");
    await mkdir(path.dirname(decisionPath), { recursive: true });
    await Bun.write(decisionPath, readFileSync(path.join(SHIPPED_MODELS, "auto.toml"), "utf8"));
    const provider = {
      ...trustedtokens,
      modelsDir,
      fetchModels: async () => ({
        data: [
          ...liveChatRows(),
          ttModel({
            id: "perplexity-ai/pplx-decider-flash-v1.2",
            model_type: "decision",
            output_modalities: ["decision"],
          }),
          ttModel({
            id: "tng-embedding/embed-1",
            model_type: "embedding",
            output_modalities: ["embedding"],
          }),
        ],
      }),
    } satisfies SyncProvider<TrustedTokensModel>;
    const result = await syncProvider(provider, { openIssues: false });
    expect(result.files.map((file) => [file.status, file.path])).toContainEqual(["deleted", decisionPath]);
    expect(await Bun.file(decisionPath).exists()).toBe(false);
    expect(await Bun.file(path.join(modelsDir, "embed-1.toml")).exists()).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("sync runner aborts before writes when deletions exceed maxDeletionRatio", async () => {
  const { root, modelsDir } = await tempTrustedCatalog();
  try {
    const before = readFileSync(path.join(modelsDir, "auto.toml"), "utf8");
    const provider = {
      id: "guard-test",
      name: "Guard Test",
      modelsDir,
      deleteMissing: true,
      maxDeletionRatio: 1 / 3,
      async fetchModels() {
        return { data: [{}, {}, {}] };
      },
      parseModels(raw) {
        return (raw as { data: unknown[] }).data;
      },
      translateModel() {
        return undefined;
      },
    } satisfies SyncProvider<unknown>;
    await expect(syncProvider(provider, { openIssues: false })).rejects.toThrow(/refusing to delete 14 of 14 models \(limit 4\)/);
    expect(readFileSync(path.join(modelsDir, "auto.toml"), "utf8")).toBe(before);
    expect(trustedtokens.maxDeletionRatio).toBe(1 / 3);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
