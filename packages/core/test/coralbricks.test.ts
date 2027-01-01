import { expect, test } from "bun:test";

import type { ExistingModel } from "../src/sync/index.js";
import { MissingReasoningOptionsError } from "../src/sync/missing-reasoning-options.js";
import {
  buildCoralBricksModel,
  coralBricksReasoning,
  coralbricks,
  CoralBricksResponse,
  crossChecked,
  fetchCoralBricksModels,
  tierName,
  type CoralBricksModel,
} from "../src/sync/providers/coralbricks.js";

function context(entries: Record<string, ExistingModel>) {
  return { existing: (id: string) => entries[id], authored: (id: string) => entries[id] };
}

function source(overrides: Partial<CoralBricksModel> = {}): CoralBricksModel {
  return {
    id: "coralbricks/amazon-ergo-1.0-value",
    type: "chat",
    context_length: 1_048_576,
    max_output_tokens: 131_072,
    pricing: {
      currency: "USD",
      unit: "per_1m_tokens",
      input: "0.30",
      output: "0.90",
      cached_input: "0.009",
      cache_write: "0.00",
    },
    lifecycle: { status: "active" },
    ...overrides,
  } as CoralBricksModel;
}

// A full definition rather than a base_model overlay, so these assert the
// mapping itself instead of how factorBaseModel diffs against a lab file.
function authored(overrides: Record<string, unknown> = {}): ExistingModel {
  return {
    name: "Ergo 1.0",
    reasoning: true,
    reasoning_options: [{ type: "effort", values: ["none", "high"] }],
    tool_call: true,
    structured_output: true,
    cost: { input: 0.6, output: 1.8, cache_read: 0.018, cache_write: 0.6 },
    limit: { context: 1_000_000, output: 32_768 },
    modalities: { input: ["text"], output: ["text"] },
    ...overrides,
  } as ExistingModel;
}

test("takes prices and limits from the list, keeping authored reasoning", () => {
  expect(buildCoralBricksModel(source(), authored())).toMatchObject({
    reasoning_options: [{ type: "effort", values: ["none", "high"] }],
    cost: { input: 0.3, output: 0.9, cache_read: 0.009, cache_write: 0.3 },
    limit: { context: 1_048_576, output: 131_072 },
  });
});

test("cache write is the input price plus the listed surcharge", () => {
  const model = source({ pricing: { ...source().pricing, cache_write: "0.08" } });
  expect(buildCoralBricksModel(model, authored()).cost).toMatchObject({ input: 0.3, cache_write: 0.38 });
});

test("drops the cache read price when the list has none", () => {
  const { cached_input: _, ...pricing } = source().pricing;
  const cost = buildCoralBricksModel(source({ pricing } as Partial<CoralBricksModel>), authored()).cost;
  expect(cost?.cache_read).toBeUndefined();
  // The row still lists a write surcharge, so the write price stays.
  expect(cost?.cache_write).toBe(0.3);
});

test("publishes no cache prices for a row with no cache pricing", () => {
  const { cached_input: _, cache_write: __, ...pricing } = source().pricing;
  const cost = buildCoralBricksModel(source({ pricing } as Partial<CoralBricksModel>), authored()).cost;
  expect(cost).toMatchObject({ input: 0.3, output: 0.9 });
  expect(cost?.cache_read).toBeUndefined();
  expect(cost?.cache_write).toBeUndefined();
});

test("a deprecated model is marked deprecated; an active one loses a beta or deprecated mark", () => {
  expect(buildCoralBricksModel(source({ lifecycle: { status: "deprecated" } }), authored()).status).toBe("deprecated");
  for (const status of ["beta", "deprecated"]) {
    expect(buildCoralBricksModel(source(), authored({ status })).status).toBeUndefined();
  }
});

test("a beta or preview model is marked beta; an unknown status leaves an existing file's alone", () => {
  for (const status of ["beta", "preview"]) {
    expect(buildCoralBricksModel(source({ lifecycle: { status } }), authored()).status).toBe("beta");
  }
  expect(buildCoralBricksModel(source({ lifecycle: { status: "gated" } }), authored()).status).toBeUndefined();
  for (const lifecycle of [{ status: "gated" }, undefined]) {
    expect(buildCoralBricksModel(source({ lifecycle }), authored({ status: "beta" })).status).toBe("beta");
  }
});

test("a $0 input or output price never replaces a real one", () => {
  const files = { "amazon-ergo-1.0-value": authored() };
  for (const price of [{ input: "0" }, { input: "0.00" }, { output: "0" }, { output: "0.00" }, { input: "0", output: "0" }]) {
    const row = source({ context_length: 1, pricing: { ...source().pricing, ...price } });
    const kept = coralbricks.translateModel(row, context(files) as any) as any;
    expect(kept.model).toEqual(authored());
    expect(kept.notices).toEqual([expect.stringContaining("Kept `amazon-ergo-1.0-value` as written")]);
  }
  // A free cache read is a real price.
  const free = source({ pricing: { ...source().pricing, cached_input: "0.00" } });
  const updated = coralbricks.translateModel(free, context(files) as any) as any;
  expect(updated.model.cost).toMatchObject({ input: 0.3, output: 0.9, cache_read: 0 });
  expect(updated.notices).toBeUndefined();
});

test("maps the prefixed ID onto the local file", () => {
  const result = coralbricks.translateModel(source(), context({ "amazon-ergo-1.0-value": authored() }) as any);
  expect(result?.id).toBe("amazon-ergo-1.0-value");
});

// A model with no file yet, as both endpoints describe one: glm-5.4-value on 2026-12-31.
const controls = {
  supported_efforts: ["low", "high", "max"],
  default_effort: "max",
  mandatory: true,
  disable: null,
  reasoning_field: "reasoning_content",
};
function newModel(overrides: Record<string, unknown> = {}, catalog: Record<string, unknown> = {}): CoralBricksModel {
  return {
    ...source({
      id: "coralbricks/glm-5.4-value",
      pricing: { ...source().pricing, input: "0.28", output: "0.88", cached_input: "0.052" },
    }),
    name: "GLM 5.4 Value",
    input_modalities: ["text", "image"],
    capabilities: { streaming: true, tools: true, structured_output: true, reasoning: true, prompt_caching: true },
    catalog: { baseModel: "zai-org/GLM-5.4", reasoning: controls, ...catalog },
    ...overrides,
  } as CoralBricksModel;
}
const create = (model: CoralBricksModel) => coralbricks.translateModel(model, context({}) as any) as any;

test("creates a new model from what both endpoints state", () => {
  const created = create(newModel());
  expect(created.id).toBe("glm-5.4-value");
  expect(created.model).toMatchObject({
    base_model: "zhipuai/glm-5.4",
    name: "GLM-5.4 Value",
    reasoning_options: [{ type: "effort", values: ["low", "high", "max"] }],
    interleaved: { field: "reasoning_content" },
    structured_output: true,
    cost: { input: 0.28, output: 0.88, cache_read: 0.052, cache_write: 0.28 },
  });
  expect(created.model.description).toBeUndefined();
  // The lab also takes video and PDF; this host states text and image.
  expect(created.v2Set).toMatchObject({
    modalities: { input: ["text", "image/jpeg", "image/png"], output: ["text"] },
    "capabilities.cache": { implicit: true },
    "capabilities.reasoning.default": { type: "effort", value: "max" },
  });
  expect(created.header).toContain("base model zai-org/GLM-5.4");
  expect(created.header).toContain("low|high|max (default max); always on");
});

test("a new model's status is the listed one, and an unknown status or a $0 price is not created", () => {
  const listed = (status?: string) => newModel({ lifecycle: status === undefined ? undefined : { status } });
  expect(create(listed("active")).model.status).toBeUndefined();
  expect(create(listed("beta")).model.status).toBe("beta");
  expect(create(listed("preview")).model.status).toBe("beta");
  expect(create(listed("deprecated")).model.status).toBe("deprecated");

  const priced = (price: Record<string, string>) => newModel({ pricing: { ...newModel().pricing, ...price } });
  for (const model of [
    listed("gated"),
    listed("private"),
    listed(undefined),
    priced({ input: "0" }),
    priced({ output: "0.00" }),
  ]) {
    expect(create(model)).toBeUndefined();
    expect(coralbricks.missingModelID(model)).toBe("glm-5.4-value");
    expect(coralbricks.sourceID(model)).toBe("glm-5.4-value");
  }
  expect(create(priced({ cached_input: "0" })).model.cost.cache_read).toBe(0);
});

test("caching follows what the row states, not its prices", () => {
  const capabilities = { tools: true, structured_output: true, reasoning: true, prompt_caching: true };
  const on = create(newModel());
  expect(on.unsupported).toEqual([]);

  // Caching with no listed price is still caching.
  const { cached_input: _, cache_write: __, ...unpriced } = newModel().pricing;
  const free = create(newModel({ pricing: unpriced }));
  expect(free.v2Set["capabilities.cache"]).toEqual({ implicit: true });
  expect(free.model.cost.cache_read).toBeUndefined();

  // No caching: no claim, nothing taken from an earlier model, and "0.00" is not a free cache read.
  const row = newModel({
    capabilities: { ...capabilities, prompt_caching: false },
    pricing: { ...newModel().pricing, cached_input: "0.00" },
  });
  const off = create(row);
  expect(off.v2Set["capabilities.cache"]).toBeUndefined();
  expect(off.unsupported).toEqual(["capabilities.cache"]);
  expect(off.header).not.toContain("# Cache: implicit");
  for (const cost of [off.model.cost, buildCoralBricksModel(row, authored()).cost]) {
    expect(cost).toMatchObject({ input: 0.28, output: 0.88 });
    expect(cost.cache_read).toBeUndefined();
    expect(cost.cache_write).toBeUndefined();
  }

  expect(create(newModel({ capabilities: { ...capabilities, structured_output: false } })).unsupported)
    .toEqual(["capabilities.structured_output"]);
});

test("inherits the lab's input when the model takes every kind the lab lists", () => {
  const created = create(newModel(
    { id: "coralbricks/qwen4-35b-a3b-fast", name: "Qwen4 35B A3B Fast", input_modalities: ["text", "image", "video"] },
    { baseModel: "Qwen/Qwen4-35B-A3B" },
  ));
  expect(created.model).toMatchObject({ base_model: "alibaba/qwen4-35b-a3b", name: "Qwen4 35B-A3B Fast" });
  expect(created.model.modalities).toBeUndefined();
  expect(created.v2Set.modalities).toBeUndefined();
});

test("an abliterated variant says so and keeps the model it was made from as its base", () => {
  const created = create(newModel(
    { id: "coralbricks/deepseek-v4.1-flash-abliterated-fast", name: "DeepSeek V4.1 Flash Abliterated Fast" },
    { baseModel: "deepseek-ai/DeepSeek-V4.1-Flash" },
  ));
  expect(created.model).toMatchObject({
    base_model: "deepseek/deepseek-v4.1-flash",
    name: "DeepSeek V4.1 Flash Abliterated Fast",
    description: "Abliterated variant of DeepSeek V4.1 Flash with refusal behavior removed",
  });
});

test("none joins the levels only when it turns reasoning off", () => {
  const off = { ...controls, mandatory: false, disable: { reasoning_effort: "none" } };
  expect(coralBricksReasoning(off)?.options).toEqual([{ type: "effort", values: ["none", "low", "high", "max"] }]);
  expect(coralBricksReasoning(controls)?.options).toEqual([{ type: "effort", values: ["low", "high", "max"] }]);
  // Levels are written low to high whatever order the catalog lists them in.
  expect(coralBricksReasoning({ ...controls, supported_efforts: ["max", "low"] })?.options[0]?.values).toEqual(["low", "max"]);
});

test("the default level is written only when it is one of the model's own", () => {
  const off = { ...controls, mandatory: false, disable: { reasoning_effort: "none" } };
  expect(coralBricksReasoning({ ...off, default_effort: "none" })?.defaultEffort).toBe("none");
  // Always-on reasoning cannot default to off, and an unlisted or missing default is left out.
  for (const default_effort of ["none", "medium", "turbo", 3, null, undefined]) {
    const created = create(newModel({}, { reasoning: { ...controls, default_effort } }));
    expect(created.model.reasoning_options).toEqual([{ type: "effort", values: ["low", "high", "max"] }]);
    expect(created.v2Set["capabilities.reasoning.default"]).toBeUndefined();
    expect(created.header).not.toContain("(default");
  }
});

test("reasoning controls that are missing, unknown or contradictory are never guessed", () => {
  for (const reasoning of [
    undefined,
    null,
    {},
    { ...controls, supported_efforts: [] },
    { ...controls, supported_efforts: ["low", "turbo"] },
    { ...controls, mandatory: false },
    { ...controls, disable: { reasoning_effort: "none" } },
    { ...controls, mandatory: false, disable: { thinking: "off" } },
    { ...controls, reasoning_field: "thoughts" },
  ]) {
    expect(coralBricksReasoning(reasoning)).toBeUndefined();
    expect(() => create(newModel({}, { reasoning }))).toThrow(MissingReasoningOptionsError);
  }
  // A lab reasoner the host lists as not reasoning is a contradiction to research, not a fact to publish.
  const capabilities = { tools: true, structured_output: true, reasoning: false, prompt_caching: true };
  expect(() => create(newModel({ capabilities }))).toThrow(MissingReasoningOptionsError);
});

test("a new model either endpoint does not fully describe is reported as missing", () => {
  for (const model of [
    newModel({}, { baseModel: undefined }),
    newModel({}, { baseModel: "zai-org/GLM-99-Unreleased" }),
    newModel({}, { baseModel: 7 }),
    newModel({ name: undefined }),
    newModel({ input_modalities: ["image"] }),
    newModel({ capabilities: { tools: true } }),
    newModel({ catalog: undefined }),
  ]) {
    expect(create(model)).toBeUndefined();
    expect(coralbricks.missingModelID(model)).toBe("glm-5.4-value");
    expect(coralbricks.sourceID(model)).toBe("glm-5.4-value");
  }
});

test("a new model is not created under a name that is not its own", () => {
  // The lab's name on a tier would list it as the lab model.
  expect(create(newModel({ name: "GLM 5.4" }))).toBeUndefined();
  expect(coralbricks.missingModelID(newModel({ name: "GLM 5.4" }))).toBe("glm-5.4-value");
  // On the lab model's own ID it is right, and inherited.
  const plain = create(newModel({ id: "coralbricks/glm-5.4", name: "GLM 5.4" }));
  expect(plain.model.base_model).toBe("zhipuai/glm-5.4");
  expect(plain.model.name).toBeUndefined();

  // Two listed models with one name, however it is spelled: neither is created.
  const list = { data: [
    newModel({ catalog: undefined, name: "GLM 5.4 Value" }),
    newModel({ catalog: undefined, id: "coralbricks/glm-5.4-fast", name: "GLM-5.4 Value" }),
    newModel({ catalog: undefined, id: "coralbricks/glm-5.4", name: "GLM 5.4" }),
  ] };
  const facts = { type: "chat", baseModel: "zai-org/GLM-5.4", reasoning: controls };
  const catalog = { models: ["glm-5.4-value", "glm-5.4-fast", "glm-5.4"].map((slug) => ({ ...facts, slug })) };
  const models = crossChecked({ list, catalog });
  expect(models.map((model) => create(model)?.id)).toEqual([undefined, undefined, "glm-5.4"]);
});

test("an existing file keeps its authored fields whatever the catalog states", () => {
  const model = newModel({ id: "coralbricks/amazon-ergo-1.0-value" });
  const updated = coralbricks.translateModel(model, context({ "amazon-ergo-1.0-value": authored() }) as any) as any;
  expect(updated.model).toMatchObject({ name: "Ergo 1.0", reasoning_options: [{ type: "effort", values: ["none", "high"] }] });
  expect(updated.model.base_model).toBeUndefined();
  expect(updated.v2Set).toBeUndefined();
});

test("names a tier in the lab's spelling", () => {
  expect(tierName("Qwen4 35B A3B Abliterated Fast", "Qwen4 35B-A3B")).toBe("Qwen4 35B-A3B Abliterated Fast");
  expect(tierName("GLM 5.4", "GLM-5.4")).toBeUndefined();
  // Not the lab's name: 5.41 does not start with 5.4, and an unrelated name is kept as listed.
  expect(tierName("GLM 5.41 Value", "GLM-5.4")).toBe("GLM 5.41 Value");
  expect(tierName("House Model", "GLM-5.4")).toBe("House Model");
});

test("a retired model is dropped silently so its file is removed", () => {
  const retired = source({ lifecycle: { status: "retired" } });
  expect(coralbricks.translateModel(retired, context({ "amazon-ergo-1.0-value": authored() }) as any)).toBeUndefined();
  expect(coralbricks.sourceID(retired)).toBeUndefined();
  expect(coralbricks.missingModelID(retired)).toBeUndefined();
});

test("rejects an empty list, duplicate IDs and unprefixed IDs before any write", () => {
  expect(() => CoralBricksResponse.parse({ data: [] })).toThrow();
  expect(() => CoralBricksResponse.parse({ data: [source(), source()] })).toThrow("duplicate");
  expect(() => CoralBricksResponse.parse({ data: [source({ id: "amazon-ergo-1.0-value" })] })).toThrow();
});

test("fails on a non-OK response", async () => {
  const fetcher = (async () => new Response("nope", { status: 503, statusText: "Service Unavailable" })) as unknown as typeof fetch;
  await expect(fetchCoralBricksModels(fetcher)).rejects.toThrow("503");
});

const chat = (slug: string) => ({ slug, type: "chat" });

test("syncs only when the website catalog names the same models", () => {
  const list = { data: [source(), source({ id: "coralbricks/amazon-ergo-1.0" })] };
  const catalog = { models: [chat("amazon-ergo-1.0-value"), chat("amazon-ergo-1.0")] };
  expect(crossChecked({ list, catalog }).map((model) => model.id)).toEqual([
    "coralbricks/amazon-ergo-1.0-value",
    "coralbricks/amazon-ergo-1.0",
  ]);
});

test("each model carries the website row's base model and reasoning, and nothing else from it", () => {
  const row = { ...chat("amazon-ergo-1.0-value"), baseModel: "Amazon-FMR/Ergo", reasoning: controls, inputPerM: 99 };
  expect(crossChecked({ list: { data: [source()] }, catalog: { models: [row] } })[0]?.catalog).toEqual({
    baseModel: "Amazon-FMR/Ergo",
    reasoning: controls,
  });
});

test("a truncated list cannot delete files: disagreement fails before any write", () => {
  const catalog = { models: [chat("amazon-ergo-1.0-value"), chat("amazon-ergo-1.0")] };
  expect(() => crossChecked({ list: { data: [source()] }, catalog })).toThrow(
    "only in the website catalog: amazon-ergo-1.0",
  );
  const list = { data: [source(), source({ id: "coralbricks/amazon-ergo-1.0" })] };
  expect(() => crossChecked({ list, catalog: { models: [chat("amazon-ergo-1.0-value")] } })).toThrow(
    "only in /v1/models: amazon-ergo-1.0",
  );
});

test("a website row that is not a chat model does not block the sync", () => {
  const list = { data: [source(), source({ id: "coralbricks/amazon-ergo-1.0" })] };
  const catalog = {
    models: [chat("amazon-ergo-1.0-value"), chat("amazon-ergo-1.0"), { slug: "qwen3-tts", type: "speech" }],
  };
  expect(crossChecked({ list, catalog }).map((model) => model.id)).toEqual([
    "coralbricks/amazon-ergo-1.0-value",
    "coralbricks/amazon-ergo-1.0",
  ]);
});

test("a chat model missing from /v1/models still blocks writes when the website has other kinds", () => {
  const catalog = {
    models: [chat("amazon-ergo-1.0-value"), chat("amazon-ergo-1.0"), { slug: "qwen3-tts", type: "speech" }],
  };
  expect(() => crossChecked({ list: { data: [source()] }, catalog })).toThrow(
    "only in the website catalog: amazon-ergo-1.0",
  );
});

test("a website row without a type fails before any write instead of being guessed", () => {
  const list = { data: [source()] };
  expect(() => crossChecked({ list, catalog: { models: [{ slug: "amazon-ergo-1.0-value" }] } })).toThrow();
});
