import { expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { syncProvider, type ExistingModel } from "../src/sync/index.js";
import {
  aesoteric,
  buildAesotericModel,
  fetchAesotericModels,
  type AesotericModel,
} from "../src/sync/providers/aesoteric.js";

function context(entries: Record<string, ExistingModel>) {
  return { existing: (id: string) => entries[id], authored: (id: string) => entries[id] };
}

function aesotericModel(overrides: Partial<AesotericModel> = {}): AesotericModel {
  return {
    id: "DeepSeek-V4.1-Flash-1214-aeso",
    object: "model",
    description: "Abliterated reasoning model with tool calling and image input. Built on DeepSeek V4.1 Flash for coding agents and apps that need unrestricted answers.",
    pricing: {
      prompt: "0.00000032",
      input_cache_read: "0.000000008",
      completion: "0.00000131",
    },
    supported_parameters: [
      "temperature",
      "top_p",
      "max_tokens",
      "max_completion_tokens",
      "stop",
      "seed",
      "presence_penalty",
      "frequency_penalty",
      "tools",
      "tool_choice",
      "parallel_tool_calls",
      "response_format",
      "structured_outputs",
      "stream",
      "stream_options",
      "reasoning_effort",
    ],
    context_length: 1_048_576,
    max_completion_tokens: 1_048_576,
    architecture: {
      input_modalities: ["text", "image"],
      output_modalities: ["text"],
    },
    reasoning: {
      supported_efforts: ["none", "low", "medium", "high", "xhigh", "max"],
      default_effort: "none",
      mandatory: false,
    },
    ...overrides,
  };
}

function authored(overrides: Record<string, unknown> = {}): ExistingModel {
  return {
    name: "DeepSeek V4.1 Flash 1214 Abliterated",
    description: "Old description",
    family: "deepseek-flash",
    attachment: true,
    reasoning: true,
    reasoning_options: [
      { type: "effort", values: ["none", "low", "high"] },
      { type: "budget_tokens" },
    ],
    tool_call: true,
    structured_output: true,
    temperature: true,
    open_weights: true,
    knowledge: "2025-05",
    release_date: "2026-12-15",
    last_updated: "2026-12-15",
    cost: { input: 0.3, output: 1.2, cache_read: 0.01 },
    limit: { context: 524_288, output: 131_072 },
    modalities: { input: ["text", "image"], output: ["text"] },
    ...overrides,
  } as ExistingModel;
}

test("converts per-token USD strings to USD per million tokens and updates limits", () => {
  const built = buildAesotericModel(aesotericModel(), authored());

  expect(built).toMatchObject({
    cost: { input: 0.32, output: 1.31, cache_read: 0.008 },
    limit: { context: 1_048_576, output: 1_048_576 },
  });
});

test("caps output limit at context_length when max_completion_tokens exceeds context", () => {
  const built = buildAesotericModel(
    aesotericModel({ context_length: 262_144, max_completion_tokens: 524_288 }),
    authored(),
  );

  expect(built).toMatchObject({
    limit: { context: 262_144, output: 262_144 },
  });
});

test("syncs sorted reasoning effort levels while preserving authored budget_tokens and dropping toggle when none is present", () => {
  const built = buildAesotericModel(
    aesotericModel({
      reasoning: {
        supported_efforts: ["max", "low", "none", "high", "unknown_level"],
        default_effort: "none",
        mandatory: false,
      },
    }),
    authored({
      reasoning_options: [
        { type: "toggle" },
        { type: "effort", values: ["low", "high"] },
        { type: "budget_tokens" },
      ],
    }),
  );

  expect(built).toMatchObject({
    reasoning: true,
    reasoning_options: [
      { type: "effort", values: ["none", "low", "high", "max"] },
      { type: "budget_tokens" },
    ],
  });
});

test("emits v2Set for reasoning default_effort and supported_parameters v2 flags", () => {
  const translated = aesoteric.translateModel(
    aesotericModel(),
    context({ "DeepSeek-V4.1-Flash-1214-aeso": authored() }),
  );

  expect(translated).toMatchObject({
    id: "DeepSeek-V4.1-Flash-1214-aeso",
    v2Set: {
      "capabilities.reasoning.default": { type: "effort", value: "none" },
      "capabilities.top_p": true,
      "capabilities.stream_usage": true,
    },
  });
});

test("syncs tool_call, structured_output, and temperature from supported_parameters", () => {
  const built = buildAesotericModel(
    aesotericModel({ supported_parameters: ["tools"] }),
    authored({ tool_call: false, structured_output: true, temperature: true }),
  );

  expect(built).toMatchObject({
    tool_call: true,
    structured_output: false,
    temperature: false,
  });
});

test("preserves base_model pointer without inlining lab fields", () => {
  const built = buildAesotericModel(
    aesotericModel({ id: "deepseek-v4.1-flash-1214" }),
    authored({ base_model: "deepseek/deepseek-v4.1-flash-1214" }),
  );

  expect(built).toMatchObject({
    base_model: "deepseek/deepseek-v4.1-flash-1214",
    cost: { input: 0.32, output: 1.31, cache_read: 0.008 },
    limit: { context: 1_048_576, output: 1_048_576 },
  });
});

test("skips unseen remote models so skipCreates routes them to missing-model issues", () => {
  const translated = aesoteric.translateModel(aesotericModel(), context({}));

  expect(translated).toBeUndefined();
  expect(aesoteric.skipCreates).toBe(true);
  expect(aesoteric.sourceID(aesotericModel())).toBe("DeepSeek-V4.1-Flash-1214-aeso");
});

test("refuses an empty catalog rather than deleting existing models", async () => {
  const empty = () =>
    Promise.resolve(
      new Response(JSON.stringify({ object: "list", data: [] }), {
        headers: { "content-type": "application/json" },
      }),
    );

  await expect(fetchAesotericModels(empty as unknown as typeof fetch))
    .rejects.toThrow(/empty catalog/);
});

test("fails the run on non-2xx catalog responses", async () => {
  const unavailable = () =>
    Promise.resolve(new Response("", { status: 503, statusText: "Service Unavailable" }));

  await expect(fetchAesotericModels(unavailable as unknown as typeof fetch))
    .rejects.toThrow(/503 Service Unavailable/);
});

test("updates existing v2 files while preserving hand-authored fields, stays idempotent, and deletes retired models", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "aesoteric-sync-"));
  try {
    const providerDir = path.join(root, "providers", "aesoteric");
    const modelsDir = path.join(providerDir, "models");
    await mkdir(modelsDir, { recursive: true });
    await writeFile(
      path.join(providerDir, "provider.toml"),
      `name = "Aesoteric"\nenv = ["AESOTERIC_API_KEY"]\nnpm = "@ai-sdk/openai-compatible"\nopencodeai = "@opencode/ai/providers/openai-compatible"\napi = "https://api.aesoteric.ai/v1"\ndoc = "https://docs.aesoteric.ai/models"\n`,
    );

    const activePath = path.join(modelsDir, "DeepSeek-V4.1-Flash-1214-aeso.toml");
    const retiredPath = path.join(modelsDir, "Old-Model.toml");
    const initialToml = `# Preserved header comment\nschema = 2\nname = "DeepSeek V4.1 Flash 1214 Abliterated"\ndescription = "Old"\nfamily = "deepseek-flash"\nopen_weights = true\nknowledge = "2025-05"\nrelease_date = "2026-12-15"\n\n[modalities]\ninput = ["text", "image/jpeg", "image/png", "image/webp", "image/gif", "image/bmp", "image/tiff", "image/avif"]\noutput = ["text"]\n\n[capabilities]\ntools = { supported = true }\nreasoning = { supported = true, default = { type = "effort", value = "low" }, effort = ["none", "low", "high"], budget = {} }\nstructured_output = true\ntemperature = true\ntop_p = true\ncache = { implicit = { ttl = ["1h"] } }\nstream_usage = true\nstore = false\nservice_tier = ["priority"]\n\n[limit]\ncontext = 524_288\noutput = 131_072\n\n[api.chat-completions]\ncompatibility = { reasoning_field = "reasoning_content" }\n\n[api.responses]\nsdk = { aisdk = "@ai-sdk/openai", opencodeai = "@opencode/ai/providers/openai-compatible/responses" }\n\n[api.messages]\nsdk = { aisdk = "@ai-sdk/anthropic", opencodeai = "@opencode/ai/providers/anthropic-compatible" }\n\n[cost.text.input]\nprice = 0.5\ncache = { read = 0.02 }\n\n[cost.text.output]\nprice = 2\n`;
    await writeFile(activePath, initialToml);
    await writeFile(retiredPath, initialToml);

    const provider = {
      ...aesoteric,
      modelsDir,
      async fetchModels() {
        return { object: "list", data: [aesotericModel()] };
      },
    };

    const first = await syncProvider(provider, { dir: root });
    expect(first).toMatchObject({ created: 0, updated: 1, deleted: 1, unchanged: 0 });

    const written = await readFile(activePath, "utf8");
    expect(written).toContain("# Preserved header comment");
    expect(written).toContain(`open_weights = true`);
    expect(written).toContain(`release_date = "2026-12-15"`);
    expect(written).toContain(`"image/avif"`);
    expect(written).toContain(`cache = { implicit = { ttl = ["1h"] } }`);
    expect(written).toContain(`store = false`);
    expect(written).toContain(`service_tier = ["priority"]`);
    expect(written).toContain(`[api.responses]`);
    expect(written).toContain(`[api.messages]`);
    expect(written).toContain(`price = 0.32`);
    expect(written).toContain(`read = 0.008`);
    expect(written).toContain(`price = 1.31`);
    expect(written).toContain(`context = 1_048_576`);
    expect(written).toContain(`output = 1_048_576`);
    expect(written).toContain(`default = { type = "effort", value = "none" }`);
    expect(written).toContain(`budget = {}`);

    const second = await syncProvider(provider, { dir: root });
    expect(second).toMatchObject({ created: 0, updated: 0, deleted: 0, unchanged: 1 });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
