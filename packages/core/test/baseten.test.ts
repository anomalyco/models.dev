import { expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { syncProvider, type ExistingModel } from "../src/sync/index.js";
import { MissingReasoningOptionsError } from "../src/sync/missing-reasoning-options.js";
import {
  baseten,
  basetenInputTypes,
  basetenV2Set,
  buildBasetenDecisionModel,
  buildBasetenModel,
  chatApis,
  resolveBasetenBaseModel,
  withHandAddedKinds,
  type BasetenModel,
} from "../src/sync/providers/baseten.js";

function basetenModel(overrides: Partial<BasetenModel> = {}): BasetenModel {
  return {
    id: "deepseek-ai/DeepSeek-V4-Flash-0731",
    name: "DeepSeek V4 Flash 0731",
    context_length: 1_048_576,
    max_completion_tokens: 1_048_576,
    input_modalities: ["text"],
    output_modalities: ["text"],
    pricing: { prompt: "0.00000013", completion: "0.00000026" },
    supported_features: ["reasoning", "tools", "structured_outputs"],
    supported_sampling_parameters: ["temperature"],
    ...overrides,
  };
}

test("preserves an explicitly authored Baseten output limit", () => {
  const built = buildBasetenModel(
    basetenModel(),
    undefined,
    "deepseek/deepseek-v4-flash-0731",
    { limit: { context: 1_048_576, output: 384_000 } },
  );

  expect(built).toMatchObject({
    base_model: "deepseek/deepseek-v4-flash-0731",
    limit: { context: 1_048_576, output: 384_000 },
  });
});

test("uses Baseten's catalog output limit without an authored override", () => {
  const built = buildBasetenModel(
    basetenModel({ max_completion_tokens: 262_144 }),
    undefined,
    "deepseek/deepseek-v4-pro-0813",
  );

  expect(built).toMatchObject({
    base_model: "deepseek/deepseek-v4-pro-0813",
    limit: { context: 1_048_576, output: 262_144 },
  });
});

test("Baseten keeps documented limits over the catalog's for listed slugs", () => {
  const model = basetenModel({
    id: "openai/gpt-oss-120b",
    name: "OpenAI GPT 120B",
    context_length: 128_072,
    max_completion_tokens: 128_072,
  });
  const built = buildBasetenModel(model, undefined, "openai/gpt-oss-120b");

  // The documented 131,072 / 131,072 match the lab, so the file inherits them.
  expect(built).toMatchObject({ base_model: "openai/gpt-oss-120b" });
  expect((built as { limit?: unknown }).limit).toBeUndefined();

  const translated = baseten.translateModel(model, {
    existing: () => ({ base_model: "openai/gpt-oss-120b" }),
    authored: () => ({ base_model: "openai/gpt-oss-120b" }),
  });
  expect(translated && "notices" in translated ? translated.notices : undefined).toEqual([
    "`openai/gpt-oss-120b` keeps its documented limits (131072 context, 131072 output); the catalog lists context_length 128072 and max_completion_tokens 128072.",
  ]);
});

test("Baseten decision models keep documented context limits over the catalog's", () => {
  const model = basetenModel({
    id: "decision-models/baseten-groundhog-latest",
    name: "groundhog-1",
    context_length: 16_384,
    max_completion_tokens: undefined,
    pricing: { prompt: "0.000000035", completion: "0.00" },
    supported_features: [],
  });
  const built = buildBasetenDecisionModel(model, undefined);

  // The documented 131,072 matches models/baseten/groundhog-1.toml, so the file inherits it.
  expect(built).toMatchObject({ base_model: "baseten/groundhog-1" });
  expect(built?.limit).toBeUndefined();

  const translated = baseten.translateModel(model, {
    existing: () => ({ base_model: "baseten/groundhog-1" }),
    authored: () => ({ base_model: "baseten/groundhog-1" }),
  });
  expect(translated && "notices" in translated ? translated.notices : undefined).toEqual([
    "`decision-models/baseten-groundhog-latest` keeps its documented context limit 131072; the catalog lists context_length 16384.",
  ]);
});

test("Baseten base_model entries carry no model facts or generated description", () => {
  const built = buildBasetenModel(
    basetenModel({ id: "zai-org/GLM-5.3", name: "GLM 5.3" }),
    {
      base_model: "zhipuai/glm-5.3",
      family: "glm",
      release_date: "2020-01-01",
      last_updated: "2020-01-02",
      knowledge: "2019-01",
      open_weights: false,
    },
    "zhipuai/glm-5.3",
  );
  for (const key of ["family", "release_date", "last_updated", "knowledge", "open_weights"]) {
    expect(built).not.toHaveProperty(key);
  }

  const created = buildBasetenModel(
    basetenModel({ id: "zai-org/GLM-5.3", name: "GLM 5.3" }),
    undefined,
    "zhipuai/glm-5.3",
  );
  expect(created).not.toHaveProperty("description");
});

test("reads Baseten cache-read prices from the catalog", () => {
  const built = buildBasetenModel(
    basetenModel({
      pricing: { prompt: "0.0000003", completion: "0.0000012", input_cache_read: "0.000000007" },
    }),
    { cost: { input: 0.3, output: 1.2, cache_read: 0.03 } },
    "deepseek/deepseek-v4-flash-0731",
  );
  expect(built.cost).toMatchObject({ input: 0.3, output: 1.2, cache_read: 0.007 });

  expect(basetenV2Set(0.007, undefined)).toEqual({
    "capabilities.cache": { implicit: true },
  });
  expect(basetenV2Set(undefined, undefined)).toBeUndefined();
  expect(basetenV2Set(undefined, { capabilities: { cache: { implicit: true } } })).toEqual({
    "capabilities.cache": undefined,
  });
});

test("Baseten price updates keep v2 data in migrated files", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "sync-baseten-v2-"));
  const modelsDir = path.join(root, "providers", "baseten", "models");
  const repo = path.join(import.meta.dirname, "..", "..", "..");
  const id = "zai-org/GLM-5.3";
  const base = "zhipuai/glm-5.3";

  try {
    await mkdir(path.dirname(path.join(modelsDir, `${id}.toml`)), { recursive: true });
    await mkdir(path.dirname(path.join(root, "models", `${base}.toml`)), { recursive: true });
    await copyFile(path.join(repo, "models", `${base}.toml`), path.join(root, "models", `${base}.toml`));
    const shipped = await readFile(path.join(repo, "providers", "baseten", "models", `${id}.toml`), "utf8");
    const stale = shipped.replace(/\[cost\.text\.input\]\nprice = [\d.]+/, "[cost.text.input]\nprice = 9");
    expect(stale).not.toBe(shipped);
    await writeFile(path.join(modelsDir, `${id}.toml`), stale);

    const source = basetenModel({
      id,
      name: "GLM 5.3",
      context_length: 1_048_576,
      max_completion_tokens: 262_144,
      input_modalities: ["text", "image"],
      pricing: { prompt: "0.0000014", completion: "0.0000044", input_cache_read: "0.00000014" },
      supported_sampling_parameters: ["temperature", "top_p", "stop"],
      supported_features: ["tools", "json_mode", "structured_outputs", "reasoning"],
    });
    const provider = { ...baseten, modelsDir, fetchModels: async () => ({ data: [source] }) };

    const result = await syncProvider(provider);
    expect(result).toMatchObject({ created: 0, updated: 1, deleted: 0 });
    expect(await readFile(path.join(modelsDir, `${id}.toml`), "utf8")).toBe(shipped);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("keeps an authored Baseten knowledge override on base_model entries", () => {
  const built = buildBasetenModel(
    basetenModel({ id: "zai-org/GLM-5", name: "GLM 5" }),
    { base_model: "zhipuai/glm-5", knowledge: "2026-01" },
    "zhipuai/glm-5",
    { base_model: "zhipuai/glm-5", knowledge: "2026-01" },
  );
  expect(built).toMatchObject({ knowledge: "2026-01" });
});

test("Baseten decision models get the systemone table, new or stale", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "sync-baseten-decision-"));
  const modelsDir = path.join(root, "providers", "baseten", "models");
  const repo = path.join(import.meta.dirname, "..", "..", "..");
  const stale = "decision-models/baseten-elephant-9b-latest";
  const fresh = "decision-models/baseten-mammoth-27b-latest";

  try {
    await mkdir(path.join(modelsDir, "decision-models"), { recursive: true });
    await mkdir(path.join(root, "models", "baseten"), { recursive: true });
    for (const lab of ["elephant-1", "mammoth-1"]) {
      await copyFile(path.join(repo, "models", "baseten", `${lab}.toml`), path.join(root, "models", "baseten", `${lab}.toml`));
    }
    const shipped = (id: string) => readFile(path.join(repo, "providers", "baseten", "models", `${id}.toml`), "utf8");
    const staleShipped = await shipped(stale);
    expect(staleShipped).toContain("[api.systemone]");
    // An older file with a wrong table is corrected; a new model gets the table too.
    await writeFile(
      path.join(modelsDir, `${stale}.toml`),
      staleShipped.replace(/sdk = \{[^\n]*\}/, 'sdk = { aisdk = "none", opencodeai = "@opencode/ai/providers/baseten" }'),
    );

    const lab = (name: string) => readFile(path.join(repo, "models", "baseten", `${name}.toml`), "utf8")
      .then((text) => (Bun.TOML.parse(text) as { limit: { context: number } }).limit.context);
    // Each model's prices as shipped, so only the API table differs from the files.
    const prices = async (id: string) => {
      const cost = (Bun.TOML.parse(await shipped(id)) as { cost: { text: { input: { price: number }; output: { price: number } } } }).cost.text;
      return { prompt: String(cost.input.price / 1e6), completion: String(cost.output.price / 1e6) };
    };
    const source = async (id: string, name: string) => basetenModel({
      id,
      name,
      context_length: await lab(name),
      max_completion_tokens: undefined,
      pricing: await prices(id),
      supported_features: [],
    });
    const models = [await source(stale, "elephant-1"), await source(fresh, "mammoth-1")];
    expect(buildBasetenDecisionModel(models[1]!, undefined)?.api).toEqual({
      systemone: { sdk: { aisdk: "@ai-sdk/typesafe-ai", opencodeai: "@opencode/ai/providers/baseten/decisions" } },
    });

    const provider = { ...baseten, modelsDir, fetchModels: async () => ({ data: models }) };
    const result = await syncProvider(provider);
    expect(result).toMatchObject({ created: 1, updated: 1, deleted: 0 });
    expect(await readFile(path.join(modelsDir, `${stale}.toml`), "utf8")).toBe(staleShipped);
    expect(await readFile(path.join(modelsDir, `${fresh}.toml`), "utf8")).toBe(await shipped(fresh));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Baseten chat models list Messages, then Responses, after their first table", () => {
  const messages = { sdk: { aisdk: "@ai-sdk/anthropic", opencodeai: "@opencode/ai/providers/anthropic-compatible" } };
  const responses = { sdk: { aisdk: "@ai-sdk/openai", opencodeai: "@opencode/ai/providers/openai-compatible/responses" } };
  const apis = chatApis("zai-org/GLM-5.3");
  // No table: the provider's Chat Completions API comes first.
  expect(apis(undefined)).toEqual({ "chat-completions": {}, messages, responses });
  const first = { "chat-completions": { compatibility: { reasoning_field: "reasoning_content" } } };
  const once = apis(first);
  expect(Object.keys(once)).toEqual(["chat-completions", "messages", "responses"]);
  expect(once).toEqual({ ...first, messages, responses });
  expect(apis(once)).toEqual(once);
  // GPT OSS 120B's Responses endpoint rejects effort "max", so it keeps Chat Completions and Messages only.
  expect(chatApis("openai/gpt-oss-120b")(once)).toEqual({ ...first, messages });
  const existing: ExistingModel = { base_model: "deepseek/deepseek-v4-flash-0731", reasoning_options: [{ type: "effort", values: ["high"] }] };
  const translated = baseten.translateModel(basetenModel(), {
    existing: () => existing,
    authored: () => existing,
  });
  const api = translated?.v2Set?.api as (current: unknown) => Record<string, unknown>;
  expect(api(first)).toEqual({ ...first, messages, responses });
  // Per-API capabilities on Messages and Responses (tool search is tested per API) are kept; the SDKs are rewritten.
  const search = { capabilities: { tools: { search: true } } };
  const authored = { ...first, messages: { sdk: { aisdk: "none" }, ...search }, responses: { ...responses, ...search } };
  expect(apis(authored)).toEqual({ ...first, messages: { ...messages, ...search }, responses: { ...responses, ...search } });
});
test("Baseten slugs resolve to their exact lab files", () => {
  // NVIDIA slugs repeat the lab name; the lab file doesn't.
  expect(resolveBasetenBaseModel("nvidia/NVIDIA-Nemotron-3.5-Super-VL-120B-A12B")).toBe("nvidia/nemotron-3.5-super-vl-120b-a12b");
  expect(resolveBasetenBaseModel("meta-models/muse-spark-open")).toBe("meta/muse-spark-open");
  expect(resolveBasetenBaseModel("reflection/Beam-1.0")).toBe("reflection/beam-1.0-501b-a23b");
  // Only that alias resolves: no prefix or fuzzy matching on the short ID.
  expect(resolveBasetenBaseModel("reflection/Beam-1.1")).toBeUndefined();
  expect(resolveBasetenBaseModel("nvidia/NVIDIA-Nemotron-9-Unknown")).toBeUndefined();
  expect(resolveBasetenBaseModel("moonshotai/Kimi-K3.1-Pro")).toBe("moonshotai/kimi-k3.1-pro");
});

test("Baseten reports decision models whose lab file is missing", () => {
  const decision = (id: string, name: string) => basetenModel({
    id,
    name,
    context_length: 16_384,
    max_completion_tokens: undefined,
    pricing: { prompt: "0.00000001", completion: "0" },
    supported_features: [],
  });
  const missing = decision("decision-models/baseten-ghost-latest", "ghost-1");
  const present = decision("decision-models/baseten-elephant-9b-latest", "elephant-1");

  expect(baseten.sourceNotices([missing, present, basetenModel()])).toEqual([
    "`decision-models/baseten-ghost-latest` was not created: decision models need a lab file at `models/baseten/ghost-1.toml`.",
  ]);
  // Reported once, by sourceNotices, not again in the generic skipped list.
  expect(baseten.sourceID(missing)).toBeUndefined();
  expect(baseten.sourceID(present)).toBe("decision-models/baseten-elephant-9b-latest");
});

test("Baseten reports a hand-set output limit that differs from the catalog", () => {
  const context = (output: number) => ({
    existing: () => ({ base_model: "deepseek/deepseek-v4.1-flash", limit: { context: 1_048_576, output } }),
    authored: () => ({ base_model: "deepseek/deepseek-v4.1-flash", limit: { context: 1_048_576, output } }),
  });
  const model = basetenModel({ id: "deepseek-ai/DeepSeek-V4.1-Flash", name: "DeepSeek V4.1 Flash", max_completion_tokens: 262_144 });

  const pinned = baseten.translateModel(model, context(32_768));
  expect(pinned && "model" in pinned ? pinned.model?.limit?.output : undefined).toBe(32_768);
  expect(pinned && "notices" in pinned ? pinned.notices : undefined).toEqual([
    "`deepseek-ai/DeepSeek-V4.1-Flash` keeps its hand-set limit.output 32768; the catalog lists max_completion_tokens 262144.",
  ]);

  const same = baseten.translateModel(model, context(262_144));
  expect(same && "notices" in same ? same.notices : undefined).toBeUndefined();
});

const glm54 = basetenModel({
  id: "zai-org/GLM-5.4",
  name: "GLM 5.4",
  max_completion_tokens: 262_144,
  input_modalities: ["text", "image"],
  pricing: { prompt: "0.0000014", completion: "0.0000044", input_cache_read: "0.00000014" },
  supported_sampling_parameters: ["temperature", "top_p", "stop"],
  supported_features: ["tools", "json_mode", "structured_outputs", "reasoning"],
});

test("Baseten doesn't create a reasoning model without researched controls", async () => {
  expect(() => baseten.translateModel(glm54, { existing: () => undefined, authored: () => undefined }))
    .toThrow(MissingReasoningOptionsError);

  const root = await mkdtemp(path.join(tmpdir(), "sync-baseten-reasoning-"));
  const modelsDir = path.join(root, "providers", "baseten", "models");
  try {
    await mkdir(modelsDir, { recursive: true });
    const provider = { ...baseten, modelsDir, fetchModels: async () => ({ data: [glm54] }) };
    const result = await syncProvider(provider, { dryRun: true });
    expect(result).toMatchObject({ created: 0, updated: 0, deleted: 0 });
    expect(result.notices.join("\n")).toContain("zai-org/GLM-5.4: Baseten's catalog lists no reasoning controls");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Baseten keeps a file's hand-authored reasoning controls when the catalog lists none", () => {
  const existing: ExistingModel = {
    base_model: "zhipuai/glm-5.4",
    reasoning_options: [{ type: "effort", values: ["low", "high", "max"] }],
  };
  const translated = baseten.translateModel(glm54, { existing: () => existing, authored: () => existing });
  expect(translated && "model" in translated ? translated.model?.reasoning_options : undefined)
    .toEqual([{ type: "effort", values: ["low", "high", "max"] }]);
});

test("Baseten writes the lab's exact input types, less the ones its decoder rejects", () => {
  expect(basetenInputTypes("zhipuai/glm-5.4")(["text", "image"])).toEqual(["text", "image/jpeg", "image/png"]);
  expect(basetenInputTypes("moonshotai/kimi-k3.1-pro")(["text", "image"]))
    .toEqual(["text", "image/jpeg", "image/png", "image/gif", "image/webp", "image/bmp"]);
  // Exact types already in the file are kept.
  expect(basetenInputTypes("zhipuai/glm-5.4")(["text", "image/png", "image/gif"])).toEqual(["text", "image/png", "image/gif"]);
});

test("Baseten keeps input kinds a file adds by hand and always writes the catalog's", async () => {
  expect(withHandAddedKinds(["text", "image"], { modalities: { input: ["text", "image/png", "video/mp4", "video/quicktime"] } }))
    .toEqual(["text", "image", "video"]);
  // A kind the catalog lists is written even when the file lacks it.
  expect(withHandAddedKinds(["text", "image"], { modalities: { input: ["text"] } })).toEqual(["text", "image"]);
  expect(withHandAddedKinds(["text"], undefined)).toEqual(["text"]);

  const root = await mkdtemp(path.join(tmpdir(), "sync-baseten-kinds-"));
  const modelsDir = path.join(root, "providers", "baseten", "models");
  const file = path.join(modelsDir, "zai-org", "GLM-5.4.toml");
  const hand = [
    "schema = 2",
    'base_model = "zhipuai/glm-5.4"',
    'name = "GLM 5.4"',
    "",
    "[modalities]",
    'input = ["text", "image/png", "image/jpeg", "video/mp4", "video/x-matroska", "video/quicktime"]',
    'output = ["text"]',
    "",
    "[capabilities]",
    'reasoning = { supported = true, effort = ["low", "high", "max"] }',
    "structured_output = true",
    "cache = { implicit = true }",
    "",
    "[limit]",
    "context = 1_048_576",
    "output = 262_144",
    "",
    "[api.chat-completions]",
    "",
    "[api.messages]",
    'sdk = { aisdk = "@ai-sdk/anthropic", opencodeai = "@opencode/ai/providers/anthropic-compatible" }',
    "",
    "[api.responses]",
    'sdk = { aisdk = "@ai-sdk/openai", opencodeai = "@opencode/ai/providers/openai-compatible/responses" }',
    "",
    "[cost.text.input]",
    "price = 1.4",
    "cache = { read = 0.14 }",
    "",
    "[cost.text.output]",
    "price = 4.4",
    "",
  ].join("\n");
  try {
    await mkdir(path.dirname(file), { recursive: true });
    await mkdir(path.join(root, "models", "zhipuai"), { recursive: true });
    const repo = path.join(import.meta.dirname, "..", "..", "..");
    await copyFile(path.join(repo, "models", "zhipuai", "glm-5.4.toml"), path.join(root, "models", "zhipuai", "glm-5.4.toml"));
    await writeFile(file, hand);
    const provider = { ...baseten, modelsDir, fetchModels: async () => ({ data: [glm54] }) };
    await syncProvider(provider);
    expect(await readFile(file, "utf8")).toBe(hand);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Baseten keeps a file's own input list when its kinds match the lab's", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "sync-baseten-own-inputs-"));
  const modelsDir = path.join(root, "providers", "baseten", "models");
  const repo = path.join(import.meta.dirname, "..", "..", "..");
  const id = "moonshotai/Kimi-K3.1-Pro";
  const lab = "moonshotai/kimi-k3.1-pro";
  try {
    await mkdir(path.join(modelsDir, "moonshotai"), { recursive: true });
    await mkdir(path.join(root, "models", "moonshotai"), { recursive: true });
    await copyFile(path.join(repo, "models", `${lab}.toml`), path.join(root, "models", `${lab}.toml`));
    const shipped = await readFile(path.join(repo, "providers", "baseten", "models", `${id}.toml`), "utf8");
    // The file adds video by hand, so its kinds (text, image, video) are the lab's, but its list leaves out the lab's
    // HEIC/HEIF and untested video containers; it also sets tool search on Responses only.
    expect(shipped).toContain('"video/mp4"]');
    expect(shipped).toContain("capabilities = { tools = { search = true } }");
    await writeFile(path.join(modelsDir, `${id}.toml`), shipped);
    const source = basetenModel({
      id,
      name: "Kimi K3.1 Pro",
      context_length: 1_048_576,
      max_completion_tokens: 1_048_576,
      input_modalities: ["text", "image"],
      pricing: { prompt: "0.000002", completion: "0.00001", input_cache_read: "0.0000002" },
      supported_sampling_parameters: ["temperature", "stop"],
      supported_features: ["tools", "json_mode", "structured_outputs", "reasoning"],
    });
    const provider = { ...baseten, modelsDir, fetchModels: async () => ({ data: [source] }) };
    const result = await syncProvider(provider);
    expect(result).toMatchObject({ created: 0, deleted: 0 });
    expect(result.notices.join("\n")).not.toContain("Could not write");
    expect(await readFile(path.join(modelsDir, `${id}.toml`), "utf8")).toBe(shipped);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
