import { expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { mixlayer } from "../src/sync/providers/mixlayer.js";
import { syncProvider, syncProviderMatrix } from "../src/sync/index.js";

function catalogModel(id = "qwen/qwen3.5-9b", free = false) {
  return {
    id,
    is_free: free,
    input_modalities: [
      {
        type: "text",
        supported_inputs: { max_context_length: { value: 131_072, unit: "token" } },
        pricing: free ? undefined : [
          { type: "prompt", cost_usd: "0.0000001", unit: "token" },
          { type: "cached_prompt", cost_usd: "0.000000073", unit: "token" },
        ],
      },
      { type: "image" },
    ],
    output_modalities: [{
      type: "text",
      max_length: { value: 262_144, unit: "token" },
      supported_parameters: {
        tools: { type: "boolean" },
        reasoning: { type: "boolean" },
        structured_outputs: { type: "boolean" },
      },
      pricing: free ? undefined : [{ type: "completion", cost_usd: "0.0000004", unit: "token" }],
    }],
  };
}

const context = { existing: () => undefined, authored: () => undefined };

function translate(id: string, free = false) {
  const [model] = mixlayer.parseModels({ data: [catalogModel(id, free)] });
  return mixlayer.translateModel(model!, context);
}

test("syncs per-million token pricing, image formats and capped limits onto the lab model", () => {
  expect(translate("qwen/qwen3.5-9b")).toMatchObject({
    id: "qwen/qwen3.5-9b",
    v2: {
      schema: 2,
      base_model: "alibaba/qwen3.5-9b",
      modalities: { input: ["text", "image/jpeg", "image/png", "image/webp", "application/pdf"], output: ["text"] },
      capabilities: {
        reasoning: { supported: true, toggle: true, default: { type: "toggle", value: true }, budget: { min: 1 } },
        tools: { supported: true, strict: true },
        structured_output: true,
        cache: { implicit: true },
        store: true,
        stream_usage: true,
        prompt_cache_key: false,
      },
      limit: {
        context: 131_072,
        output: 131_072,
        request_bytes: 167_772_160,
        image: { max_bytes: 20_971_520, max_per_request: 8 },
        pdf: { max_bytes: 20_971_520, max_per_request: 8, max_pages: 20 },
      },
      api: {
        "chat-completions": { compatibility: { reasoning_field: "reasoning_content" } },
        responses: { capabilities: { tools: { choice: ["auto", "none"] } } },
      },
      cost: {
        text: { input: { price: 0.1, cache: { read: 0.073 } }, output: { price: 0.4 } },
        web_search: { price: 7 },
      },
    },
  });
});

test("free routes retain their IDs and inherit lab metadata, with zero prices", () => {
  expect(translate("qwen/qwen3.5-4b-free", true)).toMatchObject({
    id: "qwen/qwen3.5-4b-free",
    v2: {
      base_model: "alibaba/qwen3.5-4b",
      name: "Qwen3.5 4B (Free)",
      family: "qwen-free",
      cost: { text: { input: { price: 0 }, output: { price: 0 } } },
    },
  });
});

test("uses documented effort levels and skips models without a lab entry", () => {
  for (const [id, effort, defaultEffort] of [
    ["qwen/qwen3.8-27b", ["none", "low", "medium", "xhigh"], "xhigh"],
    ["qwen/qwen4-35b-a3b", ["none", "low", "high", "xhigh"], "high"],
    ["deepseek/deepseek-v4.1-flash", ["none", "low", "high", "max"], "high"],
    ["z-ai/glm-5.3", ["low", "high", "max"], "max"],
  ] as const) {
    expect(translate(id)).toMatchObject({ v2: { capabilities: { reasoning: { supported: true, effort, default: { type: "effort", value: defaultEffort } } } } });
  }
  // Unverified Qwen 3.x generations must not inherit the binary 3.5/3.6 control.
  expect(() => translate("qwen/qwen3.7-flash")).toThrow("Mixlayer lists no reasoning controls");
  expect(translate("qwen/qwen3.6-35b-a3b")?.v2.capabilities).toMatchObject({ reasoning: { supported: true, toggle: true } });
  const unknown = catalogModel("unknown/nonexistent");
  const [model] = mixlayer.parseModels({ data: [unknown] });
  expect(mixlayer.translateModel(model!, context)).toBeUndefined();
  expect(mixlayer.missingModelID(model!)).toBe(unknown.id);
});


test("only adds media support and limits when the feed lists media inputs", () => {
  const row = catalogModel("z-ai/glm-5.3");
  row.input_modalities = row.input_modalities.filter(({ type }) => type === "text");
  const [model] = mixlayer.parseModels({ data: [row] });
  const result = mixlayer.translateModel(model!, context);
  expect(result?.v2.modalities).toBeUndefined(); // Inherit text-only modalities from the lab.
  expect(result?.v2.limit).toMatchObject({ request_bytes: 167_772_160, image: undefined, pdf: undefined });
  expect(result?.v2.capabilities).toMatchObject({ tools: { strict: true, choice: undefined } });
});

test("preserves authored tool details, API tables, and other cost fields", () => {
  const [model] = mixlayer.parseModels({ data: [catalogModel()] });
  const current = {
    schema: 2,
    base_model: "alibaba/qwen3.5-9b",
    capabilities: { tools: { supported: true, strict: true }, system_updates: true },
    api: { "chat-completions": { compatibility: { reasoning_field: "reasoning_content" } } },
    cost: { text: { input: { price: 0.2, cache: { write: 0.05 } }, output: { price: 0.5 } } },
  };
  expect(mixlayer.translateModel(model!, { ...context, v2: () => current })).toMatchObject({
    v2: {
      capabilities: { tools: { supported: true, strict: true }, system_updates: true },
      api: current.api,
      cost: { text: { input: { price: 0.1, cache: { read: 0.073, write: 0.05 } } } },
    },
  });
});

test("rejects an empty, duplicate or invalid-price feed", () => {
  expect(() => mixlayer.parseModels({ data: [] })).toThrow();
  expect(() => mixlayer.parseModels({ data: [catalogModel(), catalogModel()] })).toThrow();
  const invalid = catalogModel();
  invalid.output_modalities[0]!.pricing![0]!.cost_usd = "-1";
  expect(() => mixlayer.parseModels({ data: [invalid] })).toThrow();
});

test("Mixlayer is scheduled and syncs additions, updates and removals without changing an unchanged file", async () => {
  expect(syncProviderMatrix().include).toContainEqual({ provider: "mixlayer", name: "Mixlayer" });

  const root = await mkdtemp(path.join(tmpdir(), "models-dev-mixlayer-"));
  const modelsDir = path.join(root, "providers", "mixlayer", "models");
  const catalogRoot = path.resolve(import.meta.dirname, "../../..");
  try {
    await mkdir(path.join(modelsDir, "qwen"), { recursive: true });
    await cp(path.join(catalogRoot, "providers/mixlayer/provider.toml"), path.join(path.dirname(modelsDir), "provider.toml"));
    for (const model of ["qwen3.5-9b", "qwen3.5-27b"]) {
      await Bun.write(path.join(modelsDir, "qwen", model + ".toml"), `schema = 2\nbase_model = "alibaba/${model}"\n\n[capabilities]\nreasoning = { supported = true, toggle = true }\n`);
    }
    await mkdir(path.join(root, "models/alibaba"), { recursive: true });
    for (const model of ["qwen3.5-4b", "qwen3.5-9b", "qwen3.5-27b"]) {
      await cp(path.join(catalogRoot, "models/alibaba", model + ".toml"), path.join(root, "models/alibaba", model + ".toml"));
    }

    const provider = {
      ...mixlayer,
      modelsDir,
      async fetchModels() {
        return { data: [catalogModel(), catalogModel("qwen/qwen3.5-4b-free", true)] };
      },
    };
    expect(await syncProvider(provider)).toMatchObject({ created: 1, updated: 1, deleted: 1 });
    expect(await syncProvider(provider)).toMatchObject({ created: 0, updated: 0, deleted: 0, unchanged: 2 });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
