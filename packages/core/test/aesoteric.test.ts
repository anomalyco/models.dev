import { expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { syncProvider, type ExistingModel } from "../src/sync/index.js";
import {
  aesoteric,
  AesotericResponse,
  buildAesotericModel,
  fetchAesotericModels,
  type AesotericModel,
} from "../src/sync/providers/aesoteric.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..", "..");

function context(
  entries: Record<string, ExistingModel>,
  v2Entries: Record<string, Record<string, unknown>> = {},
) {
  return {
    existing: (id: string) => entries[id],
    authored: (id: string) => entries[id],
    v2: (id: string) => v2Entries[id],
  };
}

function aesotericModel(overrides: Partial<AesotericModel> = {}): AesotericModel {
  return {
    id: "DeepSeek-V4.1-Flash-1214-aeso",
    object: "model",
    description: "Liberated reasoning model with tool calling and image input. Built on DeepSeek V4.1 Flash for coding agents and apps that need unrestricted answers.",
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

test("rejects blank, non-numeric, negative, or non-finite pricing strings at parse time", () => {
  for (const invalid of ["", "   ", "\t\n", "not-a-number", "-0.001", "NaN", "Infinity", "-Infinity"]) {
    const badPrompt = aesotericModel({
      pricing: { prompt: invalid, completion: "0.00000131" },
    });
    const badCompletion = aesotericModel({
      pricing: { prompt: "0.00000032", completion: invalid },
    });
    const badCacheRead = aesotericModel({
      pricing: { prompt: "0.00000032", completion: "0.00000131", input_cache_read: invalid },
    });

    expect(() => AesotericResponse.parse({ object: "list", data: [badPrompt] })).toThrow();
    expect(() => AesotericResponse.parse({ object: "list", data: [badCompletion] })).toThrow();
    expect(() => AesotericResponse.parse({ object: "list", data: [badCacheRead] })).toThrow();
    expect(() => aesoteric.parseModels({ object: "list", data: [badPrompt] })).toThrow();

    expect(() => buildAesotericModel(badPrompt, authored())).toThrow(/invalid prompt\/completion pricing/);
    expect(() => buildAesotericModel(badCompletion, authored())).toThrow(/invalid prompt\/completion pricing/);
    expect(() => buildAesotericModel(badCacheRead, authored())).toThrow(/invalid input_cache_read pricing/);
  }
});

test("rejects duplicate or case-colliding model IDs at parse time", () => {
  const first = aesotericModel({ id: "DeepSeek-V4.1-Flash-1214-aeso" });
  const duplicate = aesotericModel({ id: "deepseek-v4.1-flash-1214-aeso" });

  expect(() => AesotericResponse.parse({ object: "list", data: [first, duplicate] }))
    .toThrow(/duplicate model IDs/i);
});

test("clears stale cache_read when pricing.input_cache_read is dropped from the catalog", () => {
  const built = buildAesotericModel(
    aesotericModel({
      pricing: { prompt: "0.00000032", completion: "0.00000131" },
    }),
    authored({ cost: { input: 0.3, output: 1.2, cache_read: 0.01 } }),
  );

  expect(built.cost).toEqual({ input: 0.32, output: 1.31 });
  expect(built.cost).not.toHaveProperty("cache_read");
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

test("clears stale default_effort, top_p, and stream_usage when dropped from the catalog", () => {
  const translated = aesoteric.translateModel(
    aesotericModel({
      supported_parameters: ["temperature", "tools"],
      reasoning: {
        supported_efforts: ["low", "high"],
        default_effort: null,
        mandatory: false,
      },
    }),
    context({ "DeepSeek-V4.1-Flash-1214-aeso": authored() }),
  );

  expect(translated?.v2Set?.["capabilities.top_p"]).toBe(false);
  expect(typeof translated?.v2Set?.["capabilities.stream_usage"]).toBe("function");
  expect((translated?.v2Set?.["capabilities.stream_usage"] as (v: unknown) => unknown)(true)).toBeUndefined();
  expect(typeof translated?.v2Set?.["capabilities.reasoning.default"]).toBe("function");
  expect(
    (translated?.v2Set?.["capabilities.reasoning.default"] as (v: unknown) => unknown)({
      type: "effort",
      value: "none",
    }),
  ).toBeUndefined();
  expect(
    (translated?.v2Set?.["capabilities.reasoning.default"] as (v: unknown) => unknown)({
      type: "budget",
      value: 4096,
    }),
  ).toEqual({ type: "budget", value: 4096 });
});

test("preserves authored reasoning.default when catalog omits both supported_efforts and default_effort", () => {
  const translated = aesoteric.translateModel(
    aesotericModel({
      reasoning: { mandatory: false },
    }),
    context({ "DeepSeek-V4.1-Flash-1214-aeso": authored() }),
  );

  expect(translated?.v2Set).not.toHaveProperty("capabilities.reasoning.default");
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
  const labExisting = authored({
    base_model: "deepseek/deepseek-v4.1-flash-1214",
    name: "DeepSeek V4.1 Flash 1214",
    description: "December 14 update of DeepSeek V4.1 Flash with improved long-horizon agentic tasks, computer use, and project building",
    family: "deepseek-flash",
    open_weights: true,
    knowledge: "2025-05",
    release_date: "2026-12-14",
    last_updated: "2026-12-14",
  });
  const built = buildAesotericModel(
    aesotericModel({ id: "deepseek-v4.1-flash-1214" }),
    labExisting,
  );

  expect(built).toMatchObject({
    base_model: "deepseek/deepseek-v4.1-flash-1214",
    cost: { input: 0.32, output: 1.31, cache_read: 0.008 },
    limit: { context: 1_048_576, output: 1_048_576 },
  });
  expect(built).not.toHaveProperty("name");
  expect(built).not.toHaveProperty("description");
  expect(built).not.toHaveProperty("family");
  expect(built).not.toHaveProperty("open_weights");
  expect(built).not.toHaveProperty("knowledge");
  expect(built).not.toHaveProperty("release_date");
});

test("skips unseen remote models so skipCreates routes them to missing-model issues and retains missing local models", () => {
  const translated = aesoteric.translateModel(aesotericModel(), context({}));

  expect(translated).toBeUndefined();
  expect(aesoteric.skipCreates).toBe(true);
  expect(aesoteric.deleteMissing).toBe(false);
  expect(aesoteric.sourceID(aesotericModel())).toBe("DeepSeek-V4.1-Flash-1214-aeso");
  expect(aesoteric.missingNotice(["Old-Model.toml"])[0]).toContain("`Old-Model.toml`");
});

test("refuses an empty catalog rather than touching existing models", async () => {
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

test("updates existing standalone v2 files, clears dropped fields, retains missing models with notice, and stays idempotent", async () => {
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

    let currentCatalog = [aesotericModel()];
    const provider = {
      ...aesoteric,
      modelsDir,
      async fetchModels() {
        return { object: "list", data: currentCatalog };
      },
    };

    const first = await syncProvider(provider, { dir: root });
    expect(first).toMatchObject({ created: 0, updated: 1, deleted: 0, unchanged: 1 });
    expect(first.notices.some((notice) => notice.includes("`Old-Model.toml`"))).toBe(true);
    expect(await readFile(retiredPath, "utf8")).toBe(initialToml);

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
    expect(second).toMatchObject({ created: 0, updated: 0, deleted: 0, unchanged: 2 });

    // Dropping input_cache_read, default_effort, top_p, and stream_options clears them cleanly.
    currentCatalog = [
      aesotericModel({
        pricing: { prompt: "0.00000032", completion: "0.00000131" },
        supported_parameters: ["temperature", "tools", "structured_outputs", "reasoning_effort"],
        reasoning: { supported_efforts: ["none", "low", "high"], default_effort: null, mandatory: false },
      }),
    ];
    const third = await syncProvider(provider, { dir: root });
    expect(third).toMatchObject({ created: 0, updated: 1, deleted: 0, unchanged: 1 });

    const cleared = await readFile(activePath, "utf8");
    expect(cleared).not.toContain("read = 0.008");
    expect(cleared).not.toContain("default =");
    expect(cleared).toContain("top_p = false");
    expect(cleared).not.toContain("stream_usage");

    const fourth = await syncProvider(provider, { dir: root });
    expect(fourth).toMatchObject({ created: 0, updated: 0, deleted: 0, unchanged: 2 });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("preserves custom image MIME types and lab-inherited top_p on base_model files end-to-end", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "aesoteric-base-sync-"));
  try {
    const providerDir = path.join(root, "providers", "aesoteric");
    const modelsDir = path.join(providerDir, "models");
    const labDir = path.join(root, "models", "deepseek");
    await mkdir(modelsDir, { recursive: true });
    await mkdir(labDir, { recursive: true });

    await writeFile(
      path.join(labDir, "deepseek-v4.1-flash-1214.toml"),
      await readFile(path.join(REPO_ROOT, "models", "deepseek", "deepseek-v4.1-flash-1214.toml"), "utf8"),
    );
    await writeFile(
      path.join(providerDir, "provider.toml"),
      `name = "Aesoteric"\nenv = ["AESOTERIC_API_KEY"]\nnpm = "@ai-sdk/openai-compatible"\nopencodeai = "@opencode/ai/providers/openai-compatible"\napi = "https://api.aesoteric.ai/v1"\ndoc = "https://docs.aesoteric.ai/models"\n`,
    );

    const modelPath = path.join(modelsDir, "deepseek-v4.1-flash-1214.toml");
    const initialToml = `# Linked base_model test\nschema = 2\nbase_model = "deepseek/deepseek-v4.1-flash-1214"\n\n[modalities]\ninput = ["text", "image/jpeg", "image/png", "image/webp", "image/gif", "image/bmp", "image/tiff", "image/avif"]\noutput = ["text"]\n\n[capabilities]\nreasoning = { supported = true, default = { type = "effort", value = "low" }, effort = ["none", "low", "high"], budget = {} }\nstructured_output = true\ncache = { implicit = { ttl = ["1h"] } }\nstream_usage = true\n\n[limit]\ncontext = 524_288\noutput = 131_072\n\n[cost.text.input]\nprice = 0.5\ncache = { read = 0.02 }\n\n[cost.text.output]\nprice = 2\n`;
    await writeFile(modelPath, initialToml);

    let currentCatalog = [aesotericModel({ id: "deepseek-v4.1-flash-1214" })];
    const provider = {
      ...aesoteric,
      modelsDir,
      async fetchModels() {
        return { object: "list", data: currentCatalog };
      },
    };

    const first = await syncProvider(provider, { dir: root });
    expect(first).toMatchObject({ created: 0, updated: 1, deleted: 0, unchanged: 0, notices: [] });

    const written = await readFile(modelPath, "utf8");
    expect(written).toContain(`base_model = "deepseek/deepseek-v4.1-flash-1214"`);
    expect(written).toContain(`"image/bmp"`);
    expect(written).toContain(`"image/tiff"`);
    expect(written).toContain(`"image/avif"`);
    expect(written).not.toContain("top_p =");
    expect(written).not.toContain("name =");
    expect(written).not.toContain("description =");
    expect(written).not.toContain("family =");
    expect(written).not.toContain("open_weights =");
    expect(written).toContain(`default = { type = "effort", value = "none" }`);
    expect(written).toContain(`price = 0.32`);
    expect(written).toContain(`read = 0.008`);
    expect(written).toContain(`price = 1.31`);

    const second = await syncProvider(provider, { dir: root });
    expect(second).toMatchObject({ created: 0, updated: 0, deleted: 0, unchanged: 1, notices: [] });

    // Dropping top_p from supported_parameters writes a top_p = false override against lab top_p = true.
    currentCatalog = [
      aesotericModel({
        id: "deepseek-v4.1-flash-1214",
        supported_parameters: ["temperature", "tools", "structured_outputs", "stream_options", "reasoning_effort"],
      }),
    ];
    const dropped = await syncProvider(provider, { dir: root });
    expect(dropped).toMatchObject({ created: 0, updated: 1, deleted: 0, unchanged: 0, notices: [] });
    expect(await readFile(modelPath, "utf8")).toContain("top_p = false");

    // Restoring top_p removes the override so it inherits from the lab again.
    currentCatalog = [aesotericModel({ id: "deepseek-v4.1-flash-1214" })];
    const restored = await syncProvider(provider, { dir: root });
    expect(restored).toMatchObject({ created: 0, updated: 1, deleted: 0, unchanged: 0, notices: [] });
    expect(await readFile(modelPath, "utf8")).not.toContain("top_p =");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("syncs the real DeepSeek-V4.1-Flash-1214-aeso.toml fixture idempotently and preserves authored overrides", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "aesoteric-real-fixture-"));
  try {
    const providerDir = path.join(root, "providers", "aesoteric");
    const modelsDir = path.join(providerDir, "models");
    const labDir = path.join(root, "models", "deepseek");
    await mkdir(modelsDir, { recursive: true });
    await mkdir(labDir, { recursive: true });

    await writeFile(
      path.join(labDir, "deepseek-v4.1-flash-1214.toml"),
      await readFile(path.join(REPO_ROOT, "models", "deepseek", "deepseek-v4.1-flash-1214.toml"), "utf8"),
    );
    await writeFile(
      path.join(providerDir, "provider.toml"),
      await readFile(path.join(REPO_ROOT, "providers", "aesoteric", "provider.toml"), "utf8"),
    );

    const modelPath = path.join(modelsDir, "DeepSeek-V4.1-Flash-1214-aeso.toml");
    await writeFile(
      modelPath,
      await readFile(
        path.join(REPO_ROOT, "providers", "aesoteric", "models", "DeepSeek-V4.1-Flash-1214-aeso.toml"),
        "utf8",
      ),
    );

    let currentCatalog = [aesotericModel()];
    const provider = {
      ...aesoteric,
      modelsDir,
      async fetchModels() {
        return { object: "list", data: currentCatalog };
      },
    };

    const initial = await syncProvider(provider, { dir: root });
    expect(initial).toMatchObject({ created: 0, updated: 0, deleted: 0, unchanged: 1, notices: [] });

    currentCatalog = [
      aesotericModel({
        pricing: { prompt: "0.00000040", input_cache_read: "0.000000010", completion: "0.00000150" },
        reasoning: { supported_efforts: ["none", "low", "high"], default_effort: "low", mandatory: false },
      }),
    ];
    const updated = await syncProvider(provider, { dir: root });
    expect(updated).toMatchObject({ created: 0, updated: 1, deleted: 0, unchanged: 0, notices: [] });

    const written = await readFile(modelPath, "utf8");
    expect(written).toContain(`base_model = "deepseek/deepseek-v4.1-flash-1214"`);
    expect(written).toContain(`name = "DeepSeek V4.1 Flash 1214 Abliterated"`);
    expect(written).toContain(`release_date = "2026-12-15"`);
    expect(written).toContain(`top_k = false`);
    expect(written).toContain(`store = false`);
    expect(written).toContain(`service_tier = ["priority"]`);
    expect(written).toContain(`[api.chat-completions]`);
    expect(written).toContain(`[api.responses]`);
    expect(written).toContain(`[api.messages]`);
    expect(written).toContain(`price = 0.4`);
    expect(written).toContain(`read = 0.01`);
    expect(written).toContain(`price = 1.5`);
    expect(written).toContain(`default = { type = "effort", value = "low" }`);

    const idempotent = await syncProvider(provider, { dir: root });
    expect(idempotent).toMatchObject({ created: 0, updated: 0, deleted: 0, unchanged: 1, notices: [] });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
