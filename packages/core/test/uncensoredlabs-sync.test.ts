import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { syncProvider } from "../src/sync/index.js";
import {
  nanoUsdToUsd,
  parseUncensoredLabsModels,
  uncensoredlabs,
  type UncensoredLabsModel,
} from "../src/sync/providers/uncensoredlabs.js";

function sampleModel(overrides: Partial<UncensoredLabsModel> = {}): UncensoredLabsModel {
  return {
    id: "glm-5.4-abliterated",
    object: "model",
    owned_by: "Zhipu AI",
    name: "GLM-5.4 Abliterated",
    classification: "abliterated",
    context_length: 1_048_576,
    max_output_tokens: 131_072,
    pricing: {
      input_nano_per_million: "1000000000",
      cached_nano_per_million: "150000000",
      output_nano_per_million: "2000000000",
    },
    capabilities: ["text", "streaming", "tools", "images"],
    reasoning_efforts: ["low", "high", "max"],
    status: "available",
    ...overrides,
  };
}

test("converts nano-USD strings to exact USD per million tokens", () => {
  expect(nanoUsdToUsd("0")).toBe(0);
  expect(nanoUsdToUsd("2000000")).toBe(0.002);
  expect(nanoUsdToUsd("3000000")).toBe(0.003);
  expect(nanoUsdToUsd("19000000")).toBe(0.019);
  expect(nanoUsdToUsd("40000000")).toBe(0.04);
  expect(nanoUsdToUsd("120000000")).toBe(0.12);
  expect(nanoUsdToUsd("1000000000")).toBe(1);
  expect(nanoUsdToUsd("2500000000")).toBe(2.5);
});

test("rejects empty, malformed, duplicate, or inconsistent payloads", () => {
  const row = sampleModel();
  for (const raw of [
    { object: "list", data: [] },
    { object: "list", data: [row, row] },
    { object: "list", data: [row, { ...row, id: "GLM-5.4-ABLITERATED" }] },
    { object: "list", data: [{ ...row, id: "../escape" }] },
    { object: "list", data: [{ ...row, max_output_tokens: 2_000_000 }] },
    { object: "list", data: [{ ...row, reasoning_efforts: ["none"] }] },
    { object: "list", data: [{ ...row, reasoning_efforts: ["ultra"] }] },
    { object: "list", data: [{ ...row, pricing: { ...row.pricing, input_nano_per_million: "-1" } }] },
    { object: "list", data: [{ ...row, capabilities: ["images"] }] },
  ]) {
    expect(() => parseUncensoredLabsModels(raw)).toThrow();
  }
});

test("filters out non-text models when text models are present", () => {
  const rows = parseUncensoredLabsModels({
    object: "list",
    data: [sampleModel(), sampleModel({ id: "embed-1", capabilities: ["embeddings"] })],
  });
  expect(rows.map((m) => m.id)).toEqual(["glm-5.4-abliterated"]);
});

test("reports new remote IDs via skipCreates and sourceID", () => {
  const fresh = sampleModel({ id: "new-model-abliterated" });
  expect(uncensoredlabs.skipCreates).toBe(true);
  expect(uncensoredlabs.deleteMissing).toBe(true);
  expect(uncensoredlabs.sourceID(fresh)).toBe("new-model-abliterated");
  expect(uncensoredlabs.translateModel(fresh, { authored: () => undefined, existing: () => undefined })).toBeUndefined();
  expect(uncensoredlabs.skippedNotice(["new-model-abliterated"])[0]).toContain("new-model-abliterated");
});

test("syncs pricing, limits, tools, modalities, efforts, and retirements while preserving authored metadata", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "uncensoredlabs-sync-"));
  try {
    const providerDir = path.join(root, "providers/uncensoredlabs");
    const modelsDir = path.join(providerDir, "models");
    await mkdir(modelsDir, { recursive: true });
    await mkdir(path.join(root, "models/zhipuai"), { recursive: true });

    await Bun.write(
      path.join(providerDir, "provider.toml"),
      'name = "UncensoredLabs"\nnpm = "@ai-sdk/openai-compatible"\napi = "https://uncensoredlabs.dev/v1"\n',
    );
    await Bun.write(
      path.join(root, "models/zhipuai/glm-5.4.toml"),
      `schema = 2
name = "GLM-5.4"
description = "Base GLM-5.4"
release_date = "2026-12-01"
open_weights = true

[modalities]
input = ["text", "image/jpeg", "image/png", "video/mp4", "application/pdf"]
output = ["text"]

[capabilities]
tools = { supported = true }
reasoning = { supported = true }
temperature = true
top_p = true
top_k = true

[limit]
context = 1_000_000
output = 131_072
`,
    );

    const activeFile = path.join(modelsDir, "glm-5.4-abliterated.toml");
    const retiredFile = path.join(modelsDir, "old-model-abliterated.toml");

    await Bun.write(
      activeFile,
      `# Sources (accessed 2026-12-30)
schema = 2
base_model = "zhipuai/glm-5.4"
name = "GLM-5.4 Abliterated"
description = "Abliterated GLM-5.4 flagship model, served by UncensoredLabs"
open_weights = false

[modalities]
input = ["text", "image/jpeg", "image/png"]
output = ["text"]

[capabilities]
reasoning = { supported = true, effort = ["low", "high", "max"] }
structured_output = true
top_k = false
cache = { implicit = true }

[limit]
context = 1_048_576

[api.chat-completions]
compatibility = { reasoning_field = "reasoning_content" }

[api.responses]
sdk = { aisdk = "@ai-sdk/openai", opencodeai = "@opencode/ai/providers/openai-compatible/responses" }

[api.messages]
sdk = { aisdk = "@ai-sdk/anthropic", opencodeai = "@opencode/ai/providers/anthropic-compatible" }

[cost.text.input]
price = 1
cache = { read = 0.15 }

[cost.text.output]
price = 2
`,
    );

    await Bun.write(
      retiredFile,
      `schema = 2
base_model = "zhipuai/glm-5.4"
name = "Old Model Abliterated"
open_weights = false

[capabilities]
reasoning = { supported = true, effort = ["low", "high", "max"] }
structured_output = true

[cost.text.input]
price = 1

[cost.text.output]
price = 2
`,
    );

    let remote: UncensoredLabsModel[] = [sampleModel()];
    const provider = {
      ...uncensoredlabs,
      modelsDir,
      async fetchModels() {
        return { object: "list", data: remote };
      },
    };
    const runSync = () => syncProvider(provider, { openIssues: false });

    // First run deletes the retired model and leaves the matching active model untouched.
    const first = await runSync();
    expect(first.deleted).toBe(1);
    expect(first.updated).toBe(0);
    expect(first.unchanged).toBe(1);
    expect(await Bun.file(retiredFile).exists()).toBe(false);

    // Update price, limits, efforts (unsorted in payload), and drop cache price.
    remote = [
      sampleModel({
        context_length: 524_288,
        max_output_tokens: 65_536,
        pricing: {
          input_nano_per_million: "800000000",
          cached_nano_per_million: null,
          output_nano_per_million: "1600000000",
        },
        reasoning_efforts: ["max", "medium", "low", "high"],
      }),
    ];
    const second = await runSync();
    expect(second.updated).toBe(1);

    const updatedText = await Bun.file(activeFile).text();
    expect(updatedText).toStartWith("# Sources (accessed 2026-12-30)");
    const parsed = Bun.TOML.parse(updatedText) as Record<string, any>;
    expect(parsed).toMatchObject({
      base_model: "zhipuai/glm-5.4",
      name: "GLM-5.4 Abliterated",
      description: "Abliterated GLM-5.4 flagship model, served by UncensoredLabs",
      open_weights: false,
      modalities: { input: ["text", "image/jpeg", "image/png"], output: ["text"] },
      capabilities: {
        reasoning: { supported: true, effort: ["low", "medium", "high", "max"] },
        structured_output: true,
        top_k: false,
      },
      limit: { context: 524_288, output: 65_536 },
      cost: { text: { input: { price: 0.8 }, output: { price: 1.6 } } },
    });
    expect(parsed.capabilities.cache).toBeUndefined();
    expect(parsed.cost.text.input.cache).toBeUndefined();
    expect(parsed.api).toHaveProperty("chat-completions");
    expect(parsed.api).toHaveProperty("responses");
    expect(parsed.api).toHaveProperty("messages");

    // Second run with the same payload converges cleanly.
    expect((await runSync()).files).toEqual([]);

    // Flip tools and image capability off, restore cache price, and verify convergence.
    remote = [
      sampleModel({
        context_length: 524_288,
        max_output_tokens: 65_536,
        pricing: {
          input_nano_per_million: "800000000",
          cached_nano_per_million: "100000000",
          output_nano_per_million: "1600000000",
        },
        capabilities: ["text", "streaming"],
        reasoning_efforts: ["low", "high", "max"],
      }),
    ];
    expect((await runSync()).updated).toBe(1);
    const flipped = Bun.TOML.parse(await Bun.file(activeFile).text()) as Record<string, any>;
    expect(flipped).toMatchObject({
      modalities: { input: ["text"], output: ["text"] },
      capabilities: {
        tools: { supported: false },
        cache: { implicit: true },
        reasoning: { supported: true, effort: ["low", "high", "max"] },
      },
      cost: { text: { input: { price: 0.8, cache: { read: 0.1 } }, output: { price: 1.6 } } },
    });
    expect((await runSync()).files).toEqual([]);

    // Dropping reasoning_efforts to [] preserves authored reasoning controls and emits a notice.
    remote = [
      sampleModel({
        context_length: 524_288,
        max_output_tokens: 65_536,
        pricing: {
          input_nano_per_million: "800000000",
          cached_nano_per_million: "100000000",
          output_nano_per_million: "1600000000",
        },
        capabilities: ["text", "streaming"],
        reasoning_efforts: [],
      }),
    ];
    const emptyEfforts = await runSync();
    expect(emptyEfforts.files).toEqual([]);
    expect(emptyEfforts.notices.join(" ")).toContain("reasoning_efforts");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
