import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, spyOn, test } from "bun:test";

import { AuthoredModel } from "../src/schema.js";
import { groups, providers, syncProvider } from "../src/sync/index.js";
import { buildNeuralwattModel, neuralwatt, type NeuralwattModel } from "../src/sync/providers/neuralwatt.js";

function sourceModel(
  id: string,
  metadata: Record<string, unknown> = {},
  input: Array<"text" | "image" | "audio" | "video"> = ["text"],
): NeuralwattModel {
  const { pricing, ...rest } = metadata;
  return {
    id,
    max_model_len: 1_048_560,
    metadata: {
      display_name: "GLM 5.2",
      huggingface_id: null,
      pricing: {
        currency: "USD",
        ...(pricing ?? { input_per_million: 1.45, output_per_million: 4.5, cached_input_per_million: 0.145 }),
      },
      capabilities: { tools: true, json_mode: false, reasoning: true },
      reasoning: { supported_efforts: ["max", "high", "none"] },
      limits: { max_context_length: 1_048_560, max_output_tokens: null },
      deprecated: false,
      ...rest,
    },
    architecture: { input_modalities: input },
  };
}

function context(existing?: Record<string, unknown>, authored = existing) {
  return { existing: () => existing, authored: () => authored } as Parameters<
    typeof neuralwatt.translateModel
  >[1];
}

test("Neuralwatt sync is registered for direct runs", () => {
  expect(providers.neuralwatt).toBe(neuralwatt);
  expect(groups.direct).toContain("neuralwatt");
});

test("fetches the public catalog without credentials", async () => {
  const fetcher = spyOn(globalThis, "fetch").mockResolvedValue(
    Response.json({ scope: "public", data: [] }),
  );
  try {
    await neuralwatt.fetchModels();
    expect(fetcher).toHaveBeenCalledWith("https://api.neuralwatt.com/v1/models");
  } finally {
    fetcher.mockRestore();
  }
});

test("refuses customer-scoped catalogs", () => {
  const model = sourceModel("kimi-k3.1-pro");
  expect(neuralwatt.parseModels({ scope: "public", data: [model] })).toHaveLength(1);
  expect(() => neuralwatt.parseModels({ scope: "customer", data: [model] })).toThrow();
  expect(() => neuralwatt.parseModels({ data: [model] })).toThrow();
});

test("skips models that don't generate text", () => {
  const chat = sourceModel("kimi-k3.1-pro");
  const embedding = sourceModel("qwen3-embedding-8b", {
    capabilities: { tools: false, json_mode: false, reasoning: false, task: "embed" },
    reasoning: null,
  });
  const decision = sourceModel("mammoth-1", {
    capabilities: { task: "decision" },
    pricing: { currency: undefined },
    reasoning: null,
  });
  expect(neuralwatt.parseModels({ scope: "public", data: [chat, decision, embedding] })).toEqual([chat]);
});

test("keeps the discounted flex prices reported by the API", () => {
  const source = sourceModel("glm-5.2-flex", {
    pricing: { input_per_million: 0.9425, output_per_million: 2.925, cached_input_per_million: 0.09425 },
  });
  const model = buildNeuralwattModel(source, undefined, undefined);

  expect(model.cost).toEqual({ input: 0.9425, output: 2.925, cache_read: 0.09425 });
});

test("keeps standard pricing on standard model IDs", () => {
  const model = buildNeuralwattModel(sourceModel("glm-5.2"), undefined, undefined);

  expect(model.cost).toEqual({ input: 1.45, output: 4.5, cache_read: 0.145 });
});

test("includes advertised audio input without requiring images", () => {
  const source = sourceModel("glm-5.2", {}, ["text", "audio"]);
  const model = buildNeuralwattModel(source, undefined, undefined);

  expect(model.attachment).toBe(true);
  expect(model.modalities?.input).toEqual(["text", "audio"]);
});

test("syncs the effort ladder and keeps authored budget bounds", () => {
  const authored = { reasoning_options: [{ type: "budget_tokens" as const, max: 32_000 }] };

  const model = buildNeuralwattModel(sourceModel("glm-5.2"), undefined, authored);

  expect(model.reasoning_options).toEqual([
    { type: "effort", values: ["none", "high", "max"] },
    { type: "budget_tokens", max: 32_000 },
  ]);
});

test("never adds a budget control the API does not state", () => {
  const model = buildNeuralwattModel(sourceModel("glm-5.2"), undefined, undefined);

  expect(model.reasoning_options).toEqual([{ type: "effort", values: ["none", "high", "max"] }]);
});

test("keeps the authored ladder when the API sends no reasoning block", () => {
  const source = sourceModel("glm-5.2", { reasoning: undefined });
  const authored = {
    reasoning_options: [{ type: "effort" as const, values: ["none" as const, "high" as const] }],
  };

  const model = buildNeuralwattModel(source, undefined, authored);

  expect(model.reasoning_options).toEqual([{ type: "effort", values: ["none", "high"] }]);
});

test("prefers authored catalog metadata over the API blurb and missing dates", () => {
  const existing = {
    description: "authored blurb",
    release_date: "2026-06-17",
    last_updated: "2026-06-17",
    limit: { context: 1_048_560, output: 1_048_560 },
  };

  const model = buildNeuralwattModel(sourceModel("glm-5.2"), existing, undefined);

  expect(model.description).toBe("authored blurb");
  expect(model.release_date).toBe("2026-06-17");
  // The API reports no output cap for models that can fill the context.
  expect(model.limit?.output).toBe(1_048_560);
});

test("skips an unknown ID rather than inventing a standalone definition", () => {
  expect(neuralwatt.translateModel(sourceModel("glm-6"), context())).toBeUndefined();
  expect(neuralwatt.sourceID(sourceModel("glm-6"))).toBe("glm-6");
  expect(neuralwatt.skippedNotice(["glm-6"]).join(" ")).toContain("glm-6");
});

test("keeps writing a pre-existing standalone definition", () => {
  const existing = {
    name: "GLM 5.2",
    description: "authored blurb",
    release_date: "2026-06-17",
    last_updated: "2026-06-17",
  };

  const translated = neuralwatt.translateModel(sourceModel("glm-6"), context(existing));

  expect(AuthoredModel.safeParse({ id: "glm-6", ...translated?.model }).success).toBe(true);
  expect(translated?.model.release_date).toBe("2026-06-17");
});

test("factors onto canonical metadata once the serving tier is stripped", () => {
  const model = buildNeuralwattModel(sourceModel("kimi-k3-flex"), undefined, undefined);

  expect(model).toMatchObject({ base_model: "moonshotai/kimi-k3" });
  // The canonical blurb and dates are inherited rather than invented.
  expect(model.description).toBeUndefined();
  expect(model.release_date).toBeUndefined();
  expect(model.last_updated).toBeUndefined();
});

test("factors onto a canonical ID whose MoE suffix the served ID drops", () => {
  const model = buildNeuralwattModel(sourceModel("qwen3.6-35b-fast"), undefined, undefined);

  expect(model).toMatchObject({ base_model: "alibaba/qwen3.6-35b-a3b" });
});

test("prefers a resolved base over a stale authored pointer", () => {
  const authored = { base_model: "moonshotai/kimi-k2.6" };

  const source = sourceModel("kimi-k3", { huggingface_id: "moonshotai/Kimi-K3" });
  const model = buildNeuralwattModel(source, undefined, authored);

  expect(model).toMatchObject({ base_model: "moonshotai/kimi-k3" });
});

test("uses the exact checkpoint published by the API", () => {
  const source = sourceModel("deepseek-v4.1-flash", {
    huggingface_id: "deepseek-ai/DeepSeek-V4.1-Flash-1017",
  });
  expect(buildNeuralwattModel(source, undefined, undefined))
    .toHaveProperty("base_model", "deepseek/deepseek-v4.1-flash-1017");
});

test("uses the whole context when the API says there is no output cap", () => {
  const source = sourceModel("glm-5.3");
  const capped = { limit: { context: 1_048_560, output: 131_072 } };

  expect(buildNeuralwattModel(source, undefined, undefined).limit?.output).toBe(1_048_560);
  expect(buildNeuralwattModel(source, capped, undefined).limit?.output).toBe(1_048_560);
});

test("keeps the existing output limit when the API leaves the field out", () => {
  const source = sourceModel("glm-5.3", { limits: { max_context_length: 1_048_560 } });
  const existing = { limit: { context: 1_048_560, output: 65_536 } };

  expect(buildNeuralwattModel(source, existing, undefined).limit?.output).toBe(65_536);
});

test("names the field each model returns reasoning in", () => {
  const kimi = buildNeuralwattModel(sourceModel("kimi-k3.1-pro"), undefined, undefined);
  const glm = buildNeuralwattModel(sourceModel("glm-5.3"), undefined, undefined);

  expect(kimi.interleaved).toEqual({ field: "reasoning_content" });
  expect(glm.interleaved).toBe(true);
});

test("keeps an authored reasoning field, which the API does not state", () => {
  const field = { interleaved: { field: "reasoning_content" as const } };

  expect(buildNeuralwattModel(sourceModel("glm-5.3"), field, field).interleaved).toEqual(field.interleaved);
});

test("keeps the authored base when the API names no checkpoint", () => {
  const authored = { base_model: "deepseek/deepseek-v4.1-flash-1214" };

  expect(buildNeuralwattModel(sourceModel("deepseek-v4.1-flash"), undefined, authored)).toMatchObject(authored);
});

test("asks for hand-written controls when a new model lists no effort levels", () => {
  const source = sourceModel("glm-5.2", { reasoning: null });

  expect(() => neuralwatt.translateModel(source, context())).toThrow("no effort levels");
});

test("new models retain lab MIME types for advertised inputs", () => {
  const source = sourceModel("kimi-k3.1-pro", {
    capabilities: { tools: true, json_mode: true, reasoning: true },
  }, ["text", "image"]);
  const model = neuralwatt.translateModel(source, context());
  const input = model?.v2Set?.["modalities.input"] as string[] | undefined;
  expect(input).toContain("image/jpeg");
  expect(input).not.toContain("image");
  expect(input?.some((format) => format.startsWith("video/"))).toBe(false);
});

test("existing vision models keep inherited lab modalities", () => {
  const source = sourceModel("deepseek-v4.1-flash", {
    huggingface_id: "deepseek-ai/DeepSeek-V4.1-Flash-1017",
    capabilities: { tools: true, json_mode: true, reasoning: true },
  }, ["text", "image"]);
  const authored = { base_model: "deepseek/deepseek-v4.1-flash-1017" };
  const existing = { ...authored, modalities: { input: ["text", "image"], output: ["text"] } };
  const result = neuralwatt.translateModel(source, context(existing, authored));

  expect(result?.model.modalities).toBeUndefined();
  expect(result?.v2Set).not.toHaveProperty(["modalities.input"]);
});

test("new vision models omit modalities identical to the lab", () => {
  const source = sourceModel("deepseek-v4.1-flash", {
    huggingface_id: "deepseek-ai/DeepSeek-V4.1-Flash-1017",
    capabilities: { tools: true, json_mode: true, reasoning: true },
  }, ["text", "image"]);
  const result = neuralwatt.translateModel(source, context());

  expect(result?.model.modalities).toBeUndefined();
  expect(result?.v2Set).not.toHaveProperty(["modalities.input"]);
});

test("existing models without input overrides use lab MIME types for a subset", () => {
  const source = sourceModel("kimi-k3.1-pro", {
    capabilities: { tools: true, json_mode: true, reasoning: true },
  }, ["text", "image"]);
  const authored = { base_model: "moonshotai/kimi-k3.1-pro" };
  const result = neuralwatt.translateModel(source, context(authored));
  const input = result?.v2Set?.["modalities.input"] as string[] | undefined;

  expect(input).toContain("image/jpeg");
  expect(input).not.toContain("image");
  expect(input?.some((format) => format.startsWith("video/"))).toBe(false);
});

test("existing model input overrides are left to the MIME-preserving patcher", () => {
  const source = sourceModel("kimi-k3.1-pro", {
    capabilities: { tools: true, json_mode: true, reasoning: true },
  }, ["text", "image"]);
  const authored = {
    base_model: "moonshotai/kimi-k3.1-pro",
    modalities: { input: ["text", "image"], output: ["text"] },
  };
  const result = neuralwatt.translateModel(source, context(authored));

  expect(result?.model.modalities?.input).toEqual(["text", "image"]);
  expect(result?.v2Set).not.toHaveProperty(["modalities.input"]);
});

test("inherits context when the API omits it", () => {
  const source = sourceModel("kimi-k3.1-pro", {
    limits: { max_context_length: null, max_output_tokens: null },
  });
  source.max_model_len = undefined;
  const model = buildNeuralwattModel(source, undefined, undefined);
  expect(model).toHaveProperty("base_model", "moonshotai/kimi-k3.1-pro");
  expect(model.limit?.context).toBeUndefined();
});

test("caps fallback output at the served context", () => {
  const source = sourceModel("kimi-k3.1-pro", {
    limits: { max_context_length: 4096, max_output_tokens: null },
  });
  expect(buildNeuralwattModel(source, undefined, undefined).limit)
    .toMatchObject({ context: 4096, output: 4096 });
});

test("rejects a missing context without a lab or authored limit", () => {
  const source = sourceModel("unknown", {
    limits: { max_context_length: null, max_output_tokens: null },
  });
  source.max_model_len = undefined;
  expect(() => buildNeuralwattModel(source, undefined, undefined)).toThrow("no usable context limit");
});

test("carries no reasoning options onto a non-reasoning variant", () => {
  const source = sourceModel("kimi-k3-fast", {
    capabilities: { tools: true, json_mode: true, reasoning: false },
    reasoning: { supported_efforts: ["none"] },
  });

  const model = buildNeuralwattModel(source, undefined, undefined);

  expect(model.reasoning).toBe(false);
  expect(model.reasoning_options).toBeUndefined();
  // No reasoning means no reasoning trace to interleave.
  expect(model.interleaved).toBeUndefined();
});

test("keeps the authored cost when upstream pricing is still tbd", () => {
  const source = sourceModel("glm-5.2", {
    pricing: { input_per_million: null, output_per_million: null, pricing_tbd: true },
  });
  const existing = { cost: { input: 1.45, output: 4.5 } };

  const model = buildNeuralwattModel(source, existing, undefined);

  expect(model.cost).toEqual({ input: 1.45, output: 4.5 });
});

test("never publishes a free rate from a partial pricing payload", () => {
  const source = sourceModel("glm-5.2", {
    pricing: { input_per_million: 1.45, output_per_million: null },
  });
  const existing = { cost: { input: 1.45, output: 4.5 } };

  expect(buildNeuralwattModel(source, existing, undefined).cost).toEqual({ input: 1.45, output: 4.5 });
  // A new model with no usable price is skipped rather than priced at zero.
  expect(neuralwatt.translateModel(source, context())).toBeUndefined();
});

test.each([
  ["zero input", { input_per_million: 0 }],
  ["zero output", { output_per_million: 0 }],
  ["negative input", { input_per_million: -1 }],
  ["negative output", { output_per_million: -1 }],
  ["non-finite input", { input_per_million: Number.NaN }],
  ["non-finite output", { output_per_million: Number.POSITIVE_INFINITY }],
  ["negative cached input", { cached_input_per_million: -1 }],
  ["non-finite cached input", { cached_input_per_million: Number.NaN }],
])("keeps the authored cost when the API sends a %s price", (_reason, price) => {
  const source = sourceModel("glm-5.2");
  Object.assign(source.metadata.pricing, {
    input_per_million: 2,
    output_per_million: 6,
    cached_input_per_million: 0.2,
    pricing_tbd: false,
    ...price,
  });
  const existing = { cost: { input: 1.45, output: 4.5 } };

  expect(buildNeuralwattModel(source, existing, undefined).cost).toEqual({ input: 1.45, output: 4.5 });
});

test("declares automatic caching when the API prices cached input", () => {
  const cache = neuralwatt.translateModel(sourceModel("glm-5.2"), context())?.v2Set?.["capabilities.cache"] as (current: unknown) => unknown;
  const explicit = { explicit: { ttl: ["5m"] } };

  expect(cache(undefined)).toEqual({ implicit: true });
  expect(cache(explicit)).toBe(explicit);
});

test("leaves caching out when the API lists no cached input price", () => {
  const source = sourceModel("glm-5.2", { pricing: { input_per_million: 1.45, output_per_million: 4.5 } });

  expect(neuralwatt.translateModel(source, context())?.v2Set).toBeUndefined();
});

test("marks deprecated models", () => {
  const model = buildNeuralwattModel(sourceModel("glm-5.2", { deprecated: true }), undefined, undefined);

  expect(model.status).toBe("deprecated");
});

test("clears a deprecated status the API no longer reports", () => {
  const model = buildNeuralwattModel(sourceModel("glm-5.2"), { status: "deprecated" }, undefined);
  const beta = buildNeuralwattModel(sourceModel("glm-5.2"), { status: "beta" }, undefined);

  expect(model.status).toBeUndefined();
  expect(beta.status).toBe("beta");
});

test("factored models inherit open_weights from the lab", () => {
  const source = sourceModel("gpt-4.1-mini", { capabilities: { tools: true, json_mode: true, reasoning: false } });
  const result = neuralwatt.translateModel(source, context(undefined, { base_model: "openai/gpt-4.1-mini" }));

  expect(result?.model).not.toHaveProperty("open_weights");
});

test("an alias that moves to another lab model drops the old model's values", async () => {
  await withAlias(async (sync, file) => {
    const result = await sync({ huggingface_id: "Qwen/Qwen4-35B-A3B-FP8" });
    const written = await Bun.file(file).text();

    expect(result).toMatchObject({ updated: 1 });
    expect(result.notices.join(" ")).toContain("alibaba/qwen3.8-27b");
    expect(Bun.TOML.parse(written)).toMatchObject({
      base_model: "alibaba/qwen4-35b-a3b",
      name: "Neuralwatt Small",
      capabilities: { reasoning: { supported: true, effort: ["none", "high", "max"] } },
      cost: { text: { input: { price: 0.06 }, output: { price: 0.36 } } },
    });
    for (const old of ["description", "status", "budget", "65_536"]) expect(written).not.toContain(old);
    expect(await sync({ huggingface_id: "Qwen/Qwen4-35B-A3B-FP8" })).toMatchObject({ updated: 0, unchanged: 1 });
  });
});

test.each([
  ["has no lab file", { huggingface_id: "Qwen/Qwen5-40B-A4B-FP8" }],
  ["has a new checkpoint date", { huggingface_id: "Qwen/Qwen3.8-27B-0115" }],
  ["has no price yet", {
    huggingface_id: "Qwen/Qwen4-35B-A3B-FP8",
    pricing: { input_per_million: null, output_per_million: null, pricing_tbd: true },
  }],
])("leaves an alias alone when its new model %s", async (_reason, metadata) => {
  await withAlias(async (sync, file) => {
    const before = await Bun.file(file).text();
    const result = await sync(metadata);

    expect(result).toMatchObject({ updated: 0, deleted: 0 });
    expect(result.notices.join(" ")).toContain("Skipped remote IDs: `nw-small`");
    expect(result.notices.join(" ")).not.toContain("absent from the public API");
    expect(await Bun.file(file).text()).toBe(before);
  });
});

test("opens a missing-model issue only when the lab file is missing", () => {
  expect(neuralwatt.missingModelID(sourceModel("nw-small", { huggingface_id: "Qwen/Qwen5-40B-A4B-FP8" }))).toBe("nw-small");
  expect(neuralwatt.missingModelID(sourceModel("glm-5.2", { pricing: { pricing_tbd: true } }))).toBeUndefined();
});

// Runs the real sync on a temporary nw-small file that points at Qwen3.8 27B.
async function withAlias(
  run: (sync: (metadata: Record<string, unknown>) => ReturnType<typeof syncProvider>, file: string) => Promise<void>,
) {
  const root = await mkdtemp(path.join(tmpdir(), "sync-neuralwatt-"));
  const repo = path.join(import.meta.dirname, "..", "..", "..");
  const modelsDir = path.join(root, "providers", "neuralwatt", "models");
  const file = path.join(modelsDir, "nw-small.toml");
  try {
    await mkdir(modelsDir, { recursive: true });
    await mkdir(path.join(root, "models", "alibaba"), { recursive: true });
    await copyFile(path.join(repo, "providers/neuralwatt/provider.toml"), path.join(modelsDir, "../provider.toml"));
    for (const lab of ["qwen3.8-27b", "qwen4-35b-a3b"]) {
      await copyFile(path.join(repo, `models/alibaba/${lab}.toml`), path.join(root, `models/alibaba/${lab}.toml`));
    }
    await Bun.write(file, `schema = 2
base_model = "alibaba/qwen3.8-27b"
name = "Neuralwatt Small"
description = "Dense 27B model"
status = "beta"

[capabilities]
reasoning = { supported = true, effort = ["none", "low"], budget = {} }
structured_output = true

[limit]
context = 262_128
output = 65_536

[api.chat-completions]
legacy_interleaved = true

[cost.text.input]
price = 0.45

[cost.text.output]
price = 3.2
`);
    await run((metadata) => syncProvider({
      ...neuralwatt,
      modelsDir,
      async fetchModels() {
        const pricing = { input_per_million: 0.06, output_per_million: 0.36, cached_input_per_million: 0.003 };
        return { scope: "public", data: [sourceModel("nw-small", { pricing, ...metadata }, ["text", "image"])] };
      },
    }), file);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("fails closed on empty or unrecognized supported_efforts and drops toggle when none is listed", () => {
  const unknown = sourceModel("kimi-k3.1-pro", { reasoning: { supported_efforts: ["ultra"] } });
  expect(() => buildNeuralwattModel(unknown, undefined, undefined)).toThrow("no recognized effort levels");

  const authored = { reasoning_options: [{ type: "effort" as const, values: ["low" as const, "high" as const] }, { type: "toggle" as const }] };
  expect(buildNeuralwattModel(unknown, authored, authored).reasoning_options).toEqual(authored.reasoning_options);

  const empty = sourceModel("kimi-k3.1-pro", { reasoning: { supported_efforts: [] } });
  expect(buildNeuralwattModel(empty, authored, authored).reasoning_options).toEqual(authored.reasoning_options);

  const withNone = sourceModel("kimi-k3.1-pro", { reasoning: { supported_efforts: ["none", "high"] } });
  expect(buildNeuralwattModel(withNone, authored, authored).reasoning_options).toEqual([
    { type: "effort", values: ["none", "high"] },
  ]);
});

test.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])("treats invalid max_output_tokens (%s) as missing", (bad) => {
  const source = sourceModel("kimi-k3.1-pro", {
    limits: { max_context_length: 131_072, max_output_tokens: bad },
  });
  const existing = { limit: { context: 131_072, output: 32_768 } };
  expect(buildNeuralwattModel(source, existing, existing).limit).toMatchObject({ context: 131_072, output: 32_768 });
});