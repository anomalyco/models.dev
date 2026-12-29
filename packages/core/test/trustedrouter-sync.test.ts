import { expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { syncProvider, syncProviderMatrix } from "../src/sync/index.js";
import { MissingReasoningOptionsError } from "../src/sync/missing-reasoning-options.js";
import {
  displayName,
  fetchTrustedRouterModels,
  FREEFORM_REJECTED,
  GPT5_FREEFORM_UNSTATED,
  isGpt5Plus,
  PROBED,
  PROBED_REASONING,
  labDocumentedKinds,
  labMimeInput,
  labMimeModalities,
  mediaImages,
  trustedrouter,
  MIN_LIVE_MODELS,
  PROBED_BUDGET,
  TrustedRouterResponse,
  type TrustedRouterModel,
} from "../src/sync/providers/trustedrouter.js";

function model(overrides: Partial<TrustedRouterModel> = {}): TrustedRouterModel {
  return {
    id: "anthropic/claude-sonnet-4.5",
    name: "Anthropic: Claude Sonnet 4.5",
    created: 0,
    context_length: 1_000_000,
    architecture: { input_modalities: ["image", "text"], output_modalities: ["text"] },
    pricing: { prompt: "0.000003165", completion: "0.000015825", input_cache_read: "0.0000003165" },
    top_provider: { context_length: 1_000_000, max_completion_tokens: null },
    supported_parameters: ["tools", "tool_choice", "temperature", "reasoning", "structured_outputs"],
    reasoning: { mandatory: false, supported_efforts: ["high", "low"] },
    trustedrouter: { route_kind: "model", internal_only: false, configuration_hidden: false, synthetic_monitor: false },
    ...overrides,
  };
}

const none = { existing: () => undefined, authored: () => undefined };
const catalog = (count: number) => ({ data: Array.from({ length: count }, (_, i) => model({ id: `lab/model-${i}` })) });

test("public fine-tunes use the same eligibility and lab requirements as other chat models", () => {
  const id = "cognitivecomputations/dolphin-mistral-24b-venice-edition";
  const dolphin = model({ id, name: "Venice: Uncensored", supported_parameters: ["tools"], reasoning: undefined });
  expect(trustedrouter.sourceID!(dolphin)).toBe(id);
  expect(trustedrouter.translateModel(dolphin, none)?.model).toMatchObject({ base_model: id });
  expect(trustedrouter.translateModel({ ...dolphin, trustedrouter: { internal_only: true } }, none)).toBeUndefined();
  const unknown = model({ id: "lab/example-abliterated", name: "Example Abliterated" });
  expect(trustedrouter.sourceID!(unknown)).toBe(unknown.id);
  expect(trustedrouter.translateModel(unknown, none)).toBeUndefined();
  expect(trustedrouter.sourceNotices!([dolphin, unknown])).toEqual([]);
});

test("TrustedRouter is registered for scheduled sync and fetches its public catalog without credentials", async () => {
  expect(syncProviderMatrix().include.some((entry) => entry.provider === trustedrouter.id)).toBe(true);
  let request: Request | undefined;
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    request = input instanceof Request ? new Request(input, init) : new Request(input.toString(), init);
    return Response.json(catalog(MIN_LIVE_MODELS));
  }) as unknown as typeof fetch;
  await fetchTrustedRouterModels(fetcher);
  expect(request!.url).toBe("https://api.trustedrouter.com/v1/models");
  expect(request!.headers.get("authorization")).toBeNull();

  const unavailable = (async () => new Response("Unavailable", { status: 503 })) as unknown as typeof fetch;
  await expect(fetchTrustedRouterModels(unavailable)).rejects.toThrow("503");
});

test("an ID or host-suffixed catalog name falls back to the lab's display name", () => {
  const lab = "mistral/mistral-small-3.1-24b-instruct";
  const id = "mistralai/mistral-small-3.1-24b-instruct";
  expect(displayName({ id, name: "@cf/mistralai/mistral-small-3.1-24b-instruct" }, lab)).toBe("Mistral Small 3.1 24B");
  expect(displayName({ id: "qwen/qwen2.5-72b-instruct", name: "Qwen/Qwen2.5-72B-Instruct" }, "alibaba/qwen2.5-72b-instruct"))
    .toBe("Qwen2.5 72B Instruct");
  expect(displayName({ id: "openai/gpt-oss-120b", name: "gpt-oss-120b" }, "openai/gpt-oss-120b")).toBe("GPT OSS 120B");
  expect(displayName({ id: "moonshotai/kimi-k3-fast", name: "Kimi K3 Fast on Fireworks" }, "moonshotai/kimi-k3")).toBe("Kimi K3 Fast");
  expect(displayName({ id: "google/gemma-4-26b-a4b-it", name: "Gemma 4 26B A4B " }, "google/gemma-4-26b-a4b-it")).toBe("Gemma 4 26B A4B");
  expect(displayName({ id: "anthropic/claude-sonnet-4.5", name: "Anthropic: Claude Sonnet 4.5" }, "anthropic/claude-sonnet-4-5"))
    .toBe("Claude Sonnet 4.5");
  // A lab-named row inherits the lab's name: no `name` is written.
  const translated = trustedrouter.translateModel(model({ id, name: "@cf/mistralai/mistral-small-3.1-24b-instruct",
    architecture: { input_modalities: ["text"], output_modalities: ["text"] }, reasoning: undefined,
    supported_parameters: ["tools", "tool_choice", "temperature"], pricing: { prompt: "0.0000001", completion: "0.0000003" } }), none)!;
  expect((translated.model as { name?: string }).name).toBeUndefined();
});

test("empty and duplicate inventories fail before any catalog writes", () => {
  expect(() => TrustedRouterResponse.parse({ data: [] })).toThrow("empty catalog");
  expect(() => TrustedRouterResponse.parse({ data: [model(), model()] })).toThrow("duplicate model IDs");
});

test("a catalog under the floor fails before any catalog writes", async () => {
  const serve = (count: number) => (async () => Response.json(catalog(count))) as unknown as typeof fetch;
  await expect(fetchTrustedRouterModels(serve(MIN_LIVE_MODELS - 1))).rejects.toThrow("truncated response");
  expect((await fetchTrustedRouterModels(serve(MIN_LIVE_MODELS))).data).toHaveLength(MIN_LIVE_MODELS);
});

test("only public, tool-capable text chat models with prices are synced", () => {
  for (const source of [
    model({ supported_parameters: ["temperature"] }),
    model({ architecture: { input_modalities: ["text"], output_modalities: ["embeddings"] } }),
    model({ pricing: {} }),
    model({ context_length: null }),
    model({ trustedrouter: { internal_only: true } }),
    model({ trustedrouter: { synthetic_monitor: true } }),
    model({ id: "example/unknown-chat" }),
  ]) {
    expect(trustedrouter.translateModel(source, none)).toBeUndefined();
  }
});

test("models factor onto the lab base and keep TrustedRouter's prices and published efforts", () => {
  const translated = trustedrouter.translateModel(model(), none)!;
  // Chat models publish to v1 like other relays' chat models.
  expect(translated.v2Set ?? {}).not.toHaveProperty("v2_only");
  expect(translated.model).toMatchObject({
    base_model: "anthropic/claude-sonnet-4-5",
    cost: { input: 3.165, output: 15.825, cache_read: 0.3165 },
    reasoning_options: [{ type: "toggle" }, { type: "effort", values: ["low", "high"] }],
  });
});

test("an empty or missing effort list is on/off only, never an empty effort control", () => {
  for (const reasoning of [{ mandatory: false, supported_efforts: [] }, { mandatory: false, supported_efforts: null }]) {
    const translated = trustedrouter.translateModel(model({ reasoning }), none)!;
    expect((translated.model as { reasoning_options?: unknown }).reasoning_options).toEqual([{ type: "toggle" }]);
  }
});

test("a listed row without a context length or prices keeps its file and is never created", () => {
  const authored = { base_model: "anthropic/claude-sonnet-4-5", cost: { input: 3, output: 15 } };
  const kept = { existing: () => authored, authored: () => authored };
  for (const source of [model({ context_length: null }), model({ pricing: {} }), model({ pricing: { prompt: "0.000003" } })]) {
    // Without a file the row is skipped, not created.
    expect(trustedrouter.translateModel(source, none)).toBeUndefined();
    // With a file the row keeps it untouched, so the runner does not delete it.
    const translated = trustedrouter.translateModel(source, kept as never)!;
    expect(translated).toMatchObject({ id: source.id, keepHeader: true });
    expect(translated.model).toBe(authored as never);
    expect(translated.v2Set).toBeUndefined();
  }
  // A row that is hidden, or no longer a tool-capable text model, is not kept.
  for (const source of [
    model({ context_length: null, trustedrouter: { internal_only: true } }),
    model({ context_length: null, supported_parameters: ["temperature"] }),
  ]) {
    expect(trustedrouter.translateModel(source, kept as never)).toBeUndefined();
  }
});

test("every listed row without a context length or prices is reported, with or without a file", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "sync-trustedrouter-incomplete-"));
  const dir = path.join(root, "providers", "trustedrouter", "models");
  try {
    // The runner resolves base_model against the models/ next to providers/.
    await mkdir(path.join(root, "models", "openai"), { recursive: true });
    await copyFile(path.join(import.meta.dir, "../../../models/openai/gpt-5-mini.toml"), path.join(root, "models/openai/gpt-5-mini.toml"));
    const file = path.join(dir, "openai/gpt-5-mini.toml");
    // An existing file for the row (a fixture, so the test reads no generated files).
    const authored = [
      "# Authored before the row lost its context length.",
      "schema = 2",
      'base_model = "openai/gpt-5-mini"',
      "",
      "[capabilities]",
      'reasoning = { supported = true, effort = ["minimal", "low", "medium", "high"] }',
      "",
      "[cost.text.input]",
      "price = 0.26375",
      "",
      "[cost.text.output]",
      "price = 2.11",
      "",
    ].join("\n");
    await mkdir(path.join(dir, "openai"), { recursive: true });
    await Bun.write(file, authored);
    const listed = [
      model({ id: "openai/gpt-5-mini", context_length: null }),
      // No file: skipped, and still reported rather than dropped silently.
      model({ id: "openai/gpt-5-nano", pricing: {} }),
      // Hidden and route rows are not reported as incomplete.
      model({ id: "openai/gpt-5-pro", context_length: null, trustedrouter: { configuration_hidden: true } }),
      model({ id: "trustedrouter/zdr", context_length: null, trustedrouter: { route_kind: "zdr_pool" } }),
    ];
    expect(trustedrouter.sourceNotices!(listed)).toEqual([
      "2 TrustedRouter models are listed without a context length or token prices: no file is created from such a row, and an existing file is kept as written.",
      "Incomplete remote IDs: `openai/gpt-5-mini`, `openai/gpt-5-nano`",
    ]);
    const result = await syncProvider({ ...trustedrouter, modelsDir: dir, async fetchModels() { return { data: listed }; } });
    expect(result).toMatchObject({ created: 0, deleted: 0 });
    expect(result.notices).toContain("Incomplete remote IDs: `openai/gpt-5-mini`, `openai/gpt-5-nano`");
    // The incomplete rows are not listed under the lab-metadata skip reason.
    expect(result.notices.join("\n")).not.toContain("Skipped remote IDs: `openai/gpt-5-nano`");
    expect(await readFile(file, "utf8")).toBe(authored);
    expect(trustedrouter.sourceNotices!([model()])).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("trustedrouter/* routes keep their authored files and are never generated", () => {
  const route = model({ id: "trustedrouter/zdr", supported_parameters: [], trustedrouter: { route_kind: "zdr_pool" } });
  expect(trustedrouter.sourceID!(route)).toBe("trustedrouter/zdr");
  expect(trustedrouter.translateModel(route, none)).toBeUndefined();
  const authored = { name: "ZDR" } as never;
  expect(trustedrouter.translateModel(route, { existing: () => authored, authored: () => authored })).toEqual({
    id: "trustedrouter/zdr",
    model: authored,
    keepHeader: true,
  });
});

test("a hand-authored route file keeps its header through a sync", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "sync-trustedrouter-route-"));
  try {
    const authored = await readFile(path.join(import.meta.dir, "../../../providers/trustedrouter/models/trustedrouter/zdr.toml"), "utf8");
    const header = "# Hand-authored routing alias; see https://trustedrouter.com/docs.\n";
    await mkdir(path.join(dir, "trustedrouter"));
    await Bun.write(path.join(dir, "trustedrouter/zdr.toml"), header + authored);
    const route = model({ id: "trustedrouter/zdr", supported_parameters: [], trustedrouter: { route_kind: "zdr_pool" } });
    const result = await syncProvider({ ...trustedrouter, modelsDir: dir, async fetchModels() { return { data: [route] }; } });
    expect(result.deleted).toBe(0);
    expect(await readFile(path.join(dir, "trustedrouter/zdr.toml"), "utf8")).toStartWith(header);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("generic input kinds take the lab's MIME entries, and match the lab list by inheriting it", () => {
  const lab = ["text", "image/jpeg", "image/png", "application/pdf"];
  expect(labMimeInput(["text", "image"], lab)).toEqual(["text", "image/jpeg", "image/png"]);
  expect(labMimeInput(["text", "image", "pdf"], lab)).toBeUndefined();
  expect(labMimeInput(["text"], undefined)).toEqual(["text"]);
});

test("input kinds the lab does not document are dropped, never published as raw kinds", () => {
  const lab = ["text", "image/jpeg", "image/png", "application/pdf"];
  expect(labMimeInput(["text", "audio"], lab)).toEqual(["text"]);
  // A text-only lab (GLM 5.3) whose row lists `image` inherits the lab's list.
  expect(labMimeInput(["text", "image"], ["text"])).toBeUndefined();
  const glm = trustedrouter.translateModel(model({
    id: "z-ai/glm-5.3",
    name: "Z.ai: GLM 5.3",
    architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
    reasoning: { mandatory: true, supported_efforts: ["max", "high", "low"] },
  }), none)!;
  expect(JSON.stringify((glm.model as { modalities?: unknown }).modalities ?? {})).not.toContain("image");
  const modalities = glm.v2Set!.modalities as (current: unknown) => unknown;
  expect(JSON.stringify(modalities({ input: ["text", "image"], output: ["text"] }) ?? {})).not.toContain("image");
});

test("headers state the reasoning wire fields each file uses", () => {
  const header = trustedrouter.translateModel(model(), none)!.header!;
  expect(header).toContain("# Toggle: reasoning.enabled = true|false\n");
  expect(header).toContain("# Effort: reasoning.effort = low|high\n");
  const mandatory = trustedrouter.translateModel(
    model({ reasoning: { mandatory: true, supported_efforts: ["high"] } }),
    none,
  )!.header!;
  expect(mandatory).not.toContain("# Toggle:");
});

test("a passed-through reasoning parameter does not make a non-reasoning lab model a reasoner", () => {
  // Gemma 3 lists `reasoning` but publishes no controls; its lab file says it does not reason.
  const gemma = model({ id: "google/gemma-3-12b-it", name: "Google: Gemma 3 12B", reasoning: undefined });
  const translated = trustedrouter.translateModel(gemma, none)!.model as { reasoning?: boolean; reasoning_options?: unknown };
  expect(translated.reasoning).not.toBe(true);
  expect(translated.reasoning_options).toBeUndefined();
});

test("a row that omits reasoning does not make a reasoning lab model a non-reasoner", () => {
  // Hermes 4 405B's row lists only tools and max_tokens; its lab file says it reasons.
  const hermes = model({
    id: "NousResearch/Hermes-4-405B",
    name: "Hermes 4 405B",
    supported_parameters: ["tools", "max_tokens"],
    reasoning: undefined,
  });
  expect(() => trustedrouter.translateModel(hermes, none)).toThrow(MissingReasoningOptionsError);
  expect(() => trustedrouter.translateModel(hermes, none)).toThrow("the lab model reasons");
  // A non-reasoning lab model with the same row is still written, as a non-reasoner.
  const gemma = model({
    id: "google/gemma-3-12b-it",
    name: "Google: Gemma 3 12B",
    supported_parameters: ["tools", "max_tokens"],
    reasoning: undefined,
  });
  expect((trustedrouter.translateModel(gemma, none)!.model as { reasoning?: boolean }).reasoning).not.toBe(true);
});

test("a reasoner without stated controls is left for hand authoring, never written as always-on", () => {
  // No `reasoning` object: TrustedRouter states nothing (e.g. dashed Claude aliases OpenRouter has no metadata for).
  const alias = model({ id: "anthropic/claude-opus-4-7", name: "Anthropic: Claude Opus 4.7", reasoning: undefined });
  expect(() => trustedrouter.translateModel(alias, none)).toThrow(MissingReasoningOptionsError);
  // Mandatory with no efforts while the row still takes reasoning_effort (o3): contradictory, not always-on.
  const o4 = model({
    id: "openai/o4-mini",
    name: "OpenAI: o4 Mini",
    supported_parameters: ["tools", "reasoning", "reasoning_effort", "include_reasoning"],
    reasoning: { mandatory: true, supported_efforts: [] },
  });
  expect(() => trustedrouter.translateModel(o4, none)).toThrow("accepts reasoning_effort");
});

test("mandatory reasoning with no efforts on a row that refuses effort is an affirmative always-on claim", () => {
  const r1 = model({
    id: "deepseek/deepseek-r1-0528",
    name: "DeepSeek: R1 0528",
    supported_parameters: ["tools", "reasoning", "include_reasoning"],
    reasoning: { mandatory: true, supported_efforts: [] },
  });
  const translated = trustedrouter.translateModel(r1, none)!;
  // No controls from the module; the runner writes `reasoning = { supported = true }`.
  expect((translated.model as { reasoning_options?: unknown[] }).reasoning_options ?? []).toEqual([]);
  expect(translated.header).toContain("# Always-on: the object marks reasoning mandatory with no efforts");
  expect(translated.header).not.toContain("# Toggle:");
});

test("GPT-5+ OpenAI models are left for hand authoring: TrustedRouter states no freeform formats", () => {
  expect(isGpt5Plus("openai/gpt-5")).toBe(true);
  expect(isGpt5Plus("openai/gpt-5.4-mini")).toBe(true);
  expect(isGpt5Plus("openai/gpt-6.1-sol")).toBe(true);
  expect(isGpt5Plus("openai/gpt-4.1")).toBe(false);
  expect(isGpt5Plus("openai/gpt-oss-120b")).toBe(false);
  expect(isGpt5Plus("anthropic/claude-sonnet-4-5")).toBe(false);

  // gpt-5.4-pro (over the probe price cap) was not probed.
  const gpt = model({
    id: "openai/gpt-5.4-pro",
    name: "OpenAI: GPT-5.4 Pro",
    reasoning: { mandatory: true, supported_efforts: ["xhigh", "high", "medium"] },
  });
  expect(FREEFORM_REJECTED.has(gpt.id)).toBe(false);
  expect(() => trustedrouter.translateModel(gpt, none)).toThrow(MissingReasoningOptionsError);
  expect(() => trustedrouter.translateModel(gpt, none)).toThrow(GPT5_FREEFORM_UNSTATED);
  const gpt41 = trustedrouter.translateModel(model({ id: "openai/gpt-4.1", name: "OpenAI: GPT-4.1", reasoning: undefined, supported_parameters: ["tools"] }), none)!;
  expect(gpt41.id).toBe("openai/gpt-4.1");
  expect(gpt41.header).not.toContain("freeform");
});

test("rows that price cache reads publish the cache kind, Anthropic as explicit", () => {
  const anthropic = trustedrouter.translateModel(model(), none)!;
  const fill = (translated: { v2Set?: Record<string, unknown> }) =>
    (translated.v2Set?.["capabilities.cache"] as ((current: unknown) => unknown) | undefined)?.(undefined);
  expect(fill(anthropic)).toEqual({ explicit: true });
  expect(anthropic.header).toContain("# Cache: explicit;");

  const gpt = trustedrouter.translateModel(model({
    id: "openai/gpt-4.1",
    name: "OpenAI: GPT-4.1",
    supported_parameters: ["tools"],
    reasoning: undefined,
  }), none)!;
  expect(fill(gpt)).toEqual({ implicit: true });
  expect(gpt.header).toContain("# Cache: implicit;");

  const uncached = trustedrouter.translateModel(
    model({ pricing: { prompt: "0.000003", completion: "0.000015" } }),
    none,
  )!;
  // No cache kind is written to a file that has none.
  expect((uncached.v2Set?.["capabilities.cache"] as (current: unknown) => unknown)(undefined)).toBeUndefined();
  expect(uncached.header).not.toContain("# Cache:");
});

test("a lab output cap above the row's context is bounded by that context", () => {
  // DeepSeek V3 0324's lab file allows 163,840 output tokens; TrustedRouter serves a 128,000-token context.
  const deepseek = model({
    id: "deepseek/deepseek-chat-v3-0324",
    name: "DeepSeek: DeepSeek V3 0324",
    context_length: 128_000,
    top_provider: { context_length: 128_000, max_completion_tokens: null },
    reasoning: undefined,
  });
  const translated = trustedrouter.translateModel(deepseek, none)!.model as { limit?: { context?: number; output?: number } };
  expect(translated.limit?.context).toBe(128_000);
  expect(translated.limit?.output).toBe(128_000);
});

test("GPT-5+ models whose custom tools were probed and rejected publish without freeform, citing the probe", () => {
  const gpt = trustedrouter.translateModel(model({
    id: "openai/gpt-5.4",
    name: "OpenAI: GPT-5.4",
    reasoning: { mandatory: false, supported_efforts: ["xhigh", "high", "medium", "low", "none"] },
  }), none)!;
  expect(JSON.stringify(gpt.model)).not.toContain("freeform");
  expect(JSON.stringify(gpt.v2Set ?? {})).not.toContain("freeform");
  expect((gpt.model as { reasoning_options?: unknown }).reasoning_options).toEqual([
    { type: "effort", values: ["none", "low", "medium", "high", "xhigh"] },
  ]);
  expect(gpt.header).toContain(`# tools.freeform left out: Chat Completions, the only API listed, rejects custom tools.`);
  expect(gpt.header).toContain(`501 not_supported_in_alpha on tools[0].type (live ${PROBED} on this model)`);
});

test("a probed toggle publishes the toggle for a row that omitted reasoning, with the probe in the header", () => {
  expect(PROBED_REASONING["qwen/qwen3.5-plus"]).toMatchObject({ mandatory: false });
  const qwen = model({
    id: "qwen/qwen3.5-plus",
    name: "Qwen: Qwen3.5 Plus",
    supported_parameters: ["tools", "max_tokens"],
    reasoning: undefined,
  });
  const translated = trustedrouter.translateModel(qwen, none)!;
  // The lab reasons, so the factored file inherits `supported` and adds the toggle.
  expect((translated.model as { reasoning?: boolean }).reasoning).not.toBe(false);
  expect((translated.model as { reasoning_options?: unknown }).reasoning_options).toEqual([{ type: "toggle" }]);
  expect(translated.header).toContain("# Toggle: reasoning.enabled = true|false\n");
  expect(translated.header).toContain(`# Reasoning probed live ${PROBED} on POST https://api.trustedrouter.com/v1/chat/completions:`);
  expect(translated.header).not.toContain("# Effort:");
});

test("probed provider-validated efforts replace a contradictory catalog object", () => {
  // o3's row marks reasoning mandatory with no efforts but takes reasoning_effort.
  const o3 = trustedrouter.translateModel(model({
    id: "openai/o3",
    name: "OpenAI: o3",
    supported_parameters: ["tools", "reasoning", "reasoning_effort", "include_reasoning"],
    reasoning: { mandatory: true, supported_efforts: [] },
  }), none)!;
  expect((o3.model as { reasoning_options?: unknown }).reasoning_options).toEqual([{ type: "effort", values: ["low", "medium", "high"] }]);
  expect(o3.header).toContain("# Effort: reasoning.effort = low|medium|high\n");
  expect(o3.header).not.toContain("# Toggle:");
});

test("a probed always-on model publishes no controls even though its row takes reasoning_effort", () => {
  const kimi = trustedrouter.translateModel(model({
    id: "moonshotai/kimi-k2.7-code",
    name: "MoonshotAI: Kimi K2.7 Code",
    supported_parameters: ["tools", "reasoning", "reasoning_effort", "include_reasoning"],
    reasoning: { mandatory: true, supported_efforts: [] },
  }), none)!;
  expect((kimi.model as { reasoning?: boolean }).reasoning).not.toBe(false);
  expect((kimi.model as { reasoning_options?: unknown[] }).reasoning_options ?? []).toEqual([]);
  expect(kimi.header).toContain("Always-on: reasoning came back on every request");
  expect(kimi.header).not.toContain("# Always-on: the object marks");
});

test("an OpenAI o-series row marked mandatory with no efforts is held back, not written as always-on", () => {
  const o3pro = model({
    id: "openai/o3-pro",
    name: "OpenAI: o3 Pro",
    supported_parameters: ["tools", "reasoning", "include_reasoning"],
    reasoning: { mandatory: true, supported_efforts: [] },
  });
  expect(PROBED_REASONING[o3pro.id]).toBeUndefined();
  expect(() => trustedrouter.translateModel(o3pro, none)).toThrow(MissingReasoningOptionsError);
  expect(() => trustedrouter.translateModel(o3pro, none)).toThrow("o-series");
});

test("models whose probes were inconclusive or failed to route stay held back", () => {
  for (const id of ["anthropic/claude-opus-4-7", "qwen/qwen3.8-max", "NousResearch/Hermes-4-405B"]) {
    expect(PROBED_REASONING[id]).toBeUndefined();
  }
  const opus = model({ id: "anthropic/claude-opus-4-7", name: "Anthropic: Claude Opus 4.7", reasoning: undefined });
  expect(() => trustedrouter.translateModel(opus, none)).toThrow(MissingReasoningOptionsError);
});

test("a hand-authored cache table survives a sync; the row's claim fills only a file with no cache kinds", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "sync-trustedrouter-cache-"));
  const dir = path.join(root, "providers", "trustedrouter", "models");
  const lab = "anthropic/claude-sonnet-4-5";
  try {
    // The runner resolves base_model against the models/ next to providers/.
    await mkdir(path.join(root, "models", "anthropic"), { recursive: true });
    await copyFile(path.join(import.meta.dir, "../../../models", `${lab}.toml`), path.join(root, "models", `${lab}.toml`));
    await mkdir(dir, { recursive: true });
    let source = model();
    const sync = () => syncProvider({ ...trustedrouter, modelsDir: dir, async fetchModels() { return { data: [source] }; } });
    expect((await sync()).created).toBe(1);
    const file = path.join(dir, "anthropic/claude-sonnet-4.5.toml");
    const created = Bun.TOML.parse(await readFile(file, "utf8")) as { capabilities?: { cache?: unknown } };
    expect(created.capabilities?.cache).toEqual({ explicit: true });

    const authored = (await readFile(file, "utf8"))
      .replace(/\[capabilities\.cache\]\nexplicit = true\n|cache = \{ explicit = true \}\n/, "")
      + "\n[capabilities.cache.explicit]\nttl = [\"5m\", \"1h\"]\nmax_breakpoints = 4\nmin_tokens = 1024\n";
    await Bun.write(file, authored);
    const before = Bun.TOML.parse(authored) as { capabilities?: { cache?: unknown } };
    expect(before.capabilities?.cache).toEqual({ explicit: { ttl: ["5m", "1h"], max_breakpoints: 4, min_tokens: 1024 } });

    // A price change forces a rewrite; the authored cache details ride through it.
    source = model({ pricing: { ...model().pricing, prompt: "0.000004" } });
    expect(await sync()).toMatchObject({ created: 0, updated: 1, deleted: 0 });
    const after = Bun.TOML.parse(await readFile(file, "utf8")) as { capabilities?: { cache?: unknown }; cost?: { text?: { input?: { price?: number } } } };
    expect(after.cost?.text?.input?.price).toBe(4);
    expect(after.capabilities?.cache).toEqual({ explicit: { ttl: ["5m", "1h"], max_breakpoints: 4, min_tokens: 1024 } });

    // The row stops pricing cache reads: the read price and the header line go, the authored details stay.
    const { input_cache_read: _, ...uncached } = source.pricing;
    source = model({ pricing: uncached });
    expect(await sync()).toMatchObject({ created: 0, updated: 1, deleted: 0 });
    const kept = await readFile(file, "utf8");
    expect((Bun.TOML.parse(kept) as typeof after).capabilities?.cache).toEqual({ explicit: { ttl: ["5m", "1h"], max_breakpoints: 4, min_tokens: 1024 } });
    expect(kept).not.toContain("# Cache:");
    expect(kept).not.toContain("read =");
    expect(await sync()).toMatchObject({ created: 0, updated: 0, deleted: 0 });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a probe stands in only while the row is unstated: a probed id whose row now states efforts publishes the catalog's", () => {
  expect(PROBED_REASONING["mistralai/mistral-large-4"]?.supported_efforts).toEqual(["high", "medium", "low"]);
  const translated = trustedrouter.translateModel(model({
    id: "mistralai/mistral-large-4",
    name: "Mistral: Mistral Large 4",
    pricing: { prompt: "0.000002", completion: "0.000006" },
    supported_parameters: ["tools", "reasoning", "reasoning_effort", "include_reasoning"],
    reasoning: { mandatory: false, supported_efforts: ["high", "low", "none"] },
  }), none)!;
  // `none` among the efforts is the off switch, so no separate toggle is written.
  expect((translated.model as { reasoning_options?: unknown }).reasoning_options).toEqual([
    { type: "effort", values: ["none", "low", "high"] },
  ]);
  expect(translated.header).toContain("# Effort: reasoning.effort = none|low|high\n");
  expect(translated.header).not.toContain("Reasoning probed live");
  expect(translated.header).toContain("TrustedRouter's published `reasoning` object");
});

test("the catalog's `file` input kind is PDF input, mapped to the lab's PDF entry", () => {
  const lab = ["text", "image/jpeg", "image/png", "application/pdf"];
  expect(labDocumentedKinds(["text", "file"], lab)).toEqual(["text", "file"]);
  expect(labDocumentedKinds(["text", "file"], ["text"])).toEqual(["text"]);
  expect(labMimeInput(["text", "file"], lab)).toEqual(["text", "application/pdf"]);
  expect(labMimeInput(["text", "image", "file"], lab)).toBeUndefined();
});

test("an update reads the MIME types already in the file as their kinds, so the list is kept", () => {
  const lab = ["text", "image/jpeg", "image/png", "application/pdf"];
  expect(labMimeInput(["text", "image/jpeg", "image/png"], lab)).toEqual(["text", "image/jpeg", "image/png"]);
  expect(labMimeInput(["text", "image/jpeg", "application/pdf"], lab)).toBeUndefined();
});

test("lab defaults alone do not clear a missing-controls issue", () => {
  const row = model({ id: "nousresearch/hermes-4-405b", reasoning: undefined, supported_parameters: ["tools"] });
  const existing = { base_model: row.id, reasoning: true, reasoning_options: [] };
  expect(() => trustedrouter.translateModel(row, { existing: () => existing, authored: () => ({ base_model: row.id }) }))
    .toThrow(MissingReasoningOptionsError);
  const result = trustedrouter.translateModel(row, { existing: () => existing, authored: () => existing });
  expect(result?.model).toMatchObject({ reasoning: true, reasoning_options: [] });
});

test("a hand-authored reasoner rejoins sync without losing its controls or tool evidence", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "sync-trustedrouter-authored-"));
  const dir = path.join(root, "providers", "trustedrouter", "models");
  try {
    const ids = ["nousresearch/hermes-4-405b", "openai/gpt-5.4-pro"];
    for (const id of ids) {
      const lab = path.join(root, "models", id + ".toml");
      await mkdir(path.dirname(lab), { recursive: true });
      await copyFile(path.join(import.meta.dir, "../../../models", id + ".toml"), lab);
      await Bun.write(path.join(dir, id + ".toml"), [
        "# Authored reasoning and custom tool evidence for this route.",
        "schema = 2",
        `base_model = "${id}"`,
        "[capabilities]",
        'reasoning = { supported = true, effort = ["low", "high"] }',
        ...(id.startsWith("openai/") ? ['tools = { supported = true, freeform = ["text"] }'] : []),
        "[cost.text.input]",
        "price = 1",
        "[cost.text.output]",
        "price = 2",
        "",
      ].join("\n"));
    }
    const rows = ids.map((id) => model({
      id, name: id, reasoning: undefined, supported_parameters: ["tools"], context_length: 96000,
    }));
    const provider = { ...trustedrouter, modelsDir: dir, async fetchModels() { return { data: rows }; } };
    for (const price of [3, 4]) {
      for (const row of rows) row.pricing.prompt = String(price / 1e6);
      const result = await syncProvider(provider);
      expect(result.updated).toBe(2);
      expect(result.notices).toEqual([]);
      for (const id of ids) {
        const text = await readFile(path.join(dir, id + ".toml"), "utf8");
        expect(text.startsWith("# Authored reasoning and custom tool evidence")).toBe(true);
        expect(text).not.toContain("501");
        const parsed = Bun.TOML.parse(text);
        expect(parsed).toMatchObject({
          capabilities: {
            reasoning: { supported: true, effort: ["low", "high"] },
            ...(id.startsWith("openai/") ? { tools: { freeform: ["text"] } } : {}),
          },
          cost: { text: { input: { price } } },
          limit: { context: 96000 },
        });
      }
    }
    expect((await syncProvider(provider)).updated).toBe(0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("output kinds map to the lab's exact MIME entries, and a table that matches the lab is inherited", () => {
  const input = ["text", "image/png", "image/jpeg"];
  const output = ["text", "image/png", "image/jpeg"];
  // Generic image output takes the lab's MIME list; the narrower input stays.
  expect(labMimeModalities({ input: ["text"], output: ["text", "image"] }, input, output))
    .toEqual({ input: ["text"], output });
  // Output matches the lab, input differs: both lists are written.
  expect(labMimeModalities({ input: ["text"], output: ["text", "image"] }, input, ["text", "image/png"]))
    .toEqual({ input: ["text"], output: ["text", "image/png"] });
  // Both match the lab: the table is left out.
  expect(labMimeModalities({ input: ["text", "image"], output: ["text", "image"] }, input, output)).toBeUndefined();
  expect(labMimeModalities(undefined, input, output)).toBeUndefined();
});

test("a lab model marked v2_only stays out of v1 on this host: a new file takes the flag and an existing one gains it", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "sync-trustedrouter-v2only-"));
  const dir = path.join(root, "providers", "trustedrouter", "models");
  const lab = "google/gemini-nano-banana-3";
  const source = model({
    id: lab,
    name: "Nano Banana 3",
    context_length: 131_072,
    architecture: { input_modalities: ["image", "text"], output_modalities: ["image", "text"] },
    pricing: { prompt: "0.0000015825", completion: "0.00003165" },
    top_provider: { context_length: 131_072, max_completion_tokens: 65_536 },
    supported_parameters: ["tools", "tool_choice", "temperature", "reasoning", "reasoning_effort", "include_reasoning"],
    reasoning: { mandatory: false, supported_efforts: ["high", "minimal", "none"] },
  });
  expect(trustedrouter.translateModel(source, none)!.v2Set).toMatchObject({ v2_only: true });
  try {
    await mkdir(path.join(root, "models", "google"), { recursive: true });
    await copyFile(path.join(import.meta.dir, "../../../models", `${lab}.toml`), path.join(root, "models", `${lab}.toml`));
    await mkdir(dir, { recursive: true });
    const sync = () => syncProvider({ ...trustedrouter, modelsDir: dir, async fetchModels() { return { data: [source] }; } });
    expect((await sync()).created).toBe(1);
    const file = path.join(dir, `${lab}.toml`);
    const created = await readFile(file, "utf8");
    expect((Bun.TOML.parse(created) as { v2_only?: unknown }).v2_only).toBe(true);

    // A file written before the flag was carried over gains it on the next sync.
    await Bun.write(file, created.replace("v2_only = true\n", ""));
    expect(await sync()).toMatchObject({ created: 0, updated: 1, deleted: 0 });
    expect((Bun.TOML.parse(await readFile(file, "utf8")) as { v2_only?: unknown }).v2_only).toBe(true);
    expect(await sync()).toMatchObject({ created: 0, updated: 0, deleted: 0 });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a budget is published only on the catalog's flag or a recorded probe, and a refused one is stated in the header", () => {
  const options = (translated: ReturnType<typeof trustedrouter.translateModel>) =>
    (translated!.model as { reasoning_options?: unknown }).reasoning_options;
  const efforts = [{ type: "toggle" }, { type: "effort", values: ["low", "high"] }];
  // Neither the row nor a probe states a budget: none is published and the header is silent.
  const unstated = trustedrouter.translateModel(model(), none)!;
  expect(options(unstated)).toEqual(efforts);
  expect(unstated.header).not.toContain("udget");
  // The catalog's own flag.
  const stated = trustedrouter.translateModel(
    model({ reasoning: { mandatory: false, supported_efforts: ["high", "low"], supports_max_tokens: true } }),
    none,
  )!;
  expect(options(stated)).toEqual([...efforts, { type: "budget_tokens" }]);
  expect(stated.header).toContain("# Budget: reasoning.max_tokens = <thinking tokens>\n");
  const id = model().id;
  try {
    PROBED_BUDGET[id] = { honored: true, min: 1024, note: "reasoning tokens followed the budget" };
    const honored = trustedrouter.translateModel(model(), none)!;
    expect(options(honored)).toEqual([...efforts, { type: "budget_tokens", min: 1024 }]);
    expect(honored.header).toContain("# Budget probed live");
    // A catalog that states the flag is used instead of the probe.
    const refusedByCatalog = trustedrouter.translateModel(
      model({ reasoning: { mandatory: false, supported_efforts: ["high", "low"], supports_max_tokens: false } }),
      none,
    )!;
    expect(options(refusedByCatalog)).toEqual(efforts);
    PROBED_BUDGET[id] = { honored: false, note: "1024 and 8192 returned the same reasoning token count as no budget" };
    const ignored = trustedrouter.translateModel(model(), none)!;
    expect(options(ignored)).toEqual(efforts);
    expect(ignored.header).toContain("# No budget: reasoning.max_tokens probed live");
  } finally {
    delete PROBED_BUDGET[id];
  }
});

test("the recorded budget probes: an always-on model gains a budget, and a model that ignored one says so", () => {
  // Gemini 2.5 Pro's row publishes no reasoning object; its reasoning probe is always-on.
  const gemini = trustedrouter.translateModel(model({
    id: "google/gemini-2.5-pro",
    name: "Gemini 2.5 Pro",
    supported_parameters: ["tools", "max_tokens", "reasoning_effort", "seed"],
    reasoning: undefined,
  }), none)!;
  expect((gemini.model as { reasoning_options?: unknown }).reasoning_options).toEqual([{ type: "budget_tokens" }]);
  expect(gemini.header).toContain("Always-on: reasoning came back on every request");
  expect(gemini.header).toContain("# Budget: reasoning.max_tokens = <thinking tokens>\n");
  expect(gemini.header).toContain("# Budget probed live 2026-12-19");

  const ultra = trustedrouter.translateModel(model({
    id: "nvidia/nemotron-3-ultra-550b-a55b",
    name: "NVIDIA: Nemotron 3 Ultra",
    reasoning: { mandatory: false, supported_efforts: ["high", "medium", "none"] },
  }), none)!;
  expect((ultra.model as { reasoning_options?: unknown }).reasoning_options).toEqual([{ type: "effort", values: ["none", "medium", "high"] }]);
  expect(ultra.header).not.toContain("# Budget:");
  expect(ultra.header).toContain("# No budget: reasoning.max_tokens probed live 2026-12-19");
  expect(ultra.header).toContain("turned reasoning on");
});

// The live google/gemini-nano-banana-3 row's media block (2026-12-20).
const NANO_BANANA_MEDIA = {
  endpoint: "/v1/images",
  parameters: {
    n: { type: "range", min: 1, max: 1, default: 1 },
    resolution: { type: "enum", values: ["1K", "2K"], default: "1K" },
    size: { type: "enum", values: ["1024x1024", "2048x2048"], default: "1024x1024" },
  },
  pricing: {
    currency: "USD",
    routes: {
      "google-ai-studio": [
        { billable: "input_text", unit: "token", cost_usd: 1.5825e-06 },
        { billable: "output_image", unit: "image", variant: "1k", cost_usd: 0.035448 },
        { billable: "output_image", unit: "image", variant: "2k", cost_usd: 0.053172 },
      ],
    },
  },
};
function nanoBanana(media: unknown = NANO_BANANA_MEDIA, provider: string | null = "google-ai-studio") {
  return trustedrouter.parseModels({ data: [model({
    id: "google/gemini-nano-banana-3",
    name: "Google: Nano Banana 3",
    context_length: 131_072,
    architecture: { input_modalities: ["image", "text"], output_modalities: ["image", "text"] },
    pricing: { prompt: "0.0000015825", completion: "0.00003165" },
    top_provider: { context_length: 131_072, max_completion_tokens: 65_536 },
    supported_parameters: ["tools", "tool_choice", "temperature", "reasoning", "reasoning_effort", "include_reasoning"],
    reasoning: { mandatory: false, supported_efforts: ["high", "minimal", "none"] },
    trustedrouter: { route_kind: "model", provider, media },
  })] })[0]!;
}
// The API tables a file with none ends up with: a row without the images endpoint adds none.
function plainApi(v2Set: Record<string, unknown> | undefined, current?: unknown) {
  return (v2Set!.api as (current: unknown) => unknown)(current);
}
const IMAGES_TABLE = { path: "/images", sdk: { opencodeai: "@opencode/ai/providers/openai-compatible/images" } };

test("a chat row with an images media block gains the images API and its per-image price by resolution", async () => {
  const translated = trustedrouter.translateModel(nanoBanana(), none)!;
  expect(translated.v2Set).toMatchObject({
    v2_only: true,
    api: { "chat-completions": {}, images: IMAGES_TABLE },
    "cost.image": {
      output: { unit: "image", price: 0.035448, overrides: [{ when: { resolution: { equals: "2K" } }, price: 0.053172 }] },
    },
  });
  expect(translated.notices).toBeUndefined();
  expect(translated.header).toContain("# Images: POST https://api.trustedrouter.com/v1/images, from the row's trustedrouter.media block.\n");
  expect(translated.header).toContain("per-image price on the google-ai-studio route");

  // Written to the file, stable on a second sync, and removed again when the row drops the block.
  const root = await mkdtemp(path.join(tmpdir(), "sync-trustedrouter-media-"));
  const dir = path.join(root, "providers", "trustedrouter", "models");
  const lab = "google/gemini-nano-banana-3";
  try {
    await mkdir(path.join(root, "models", "google"), { recursive: true });
    await copyFile(path.join(import.meta.dir, "../../../models", `${lab}.toml`), path.join(root, "models", `${lab}.toml`));
    await mkdir(dir, { recursive: true });
    const sync = (source: TrustedRouterModel) =>
      syncProvider({ ...trustedrouter, modelsDir: dir, async fetchModels() { return { data: [source] }; } });
    expect(await sync(nanoBanana())).toMatchObject({ created: 1, updated: 0, deleted: 0 });
    const read = async () => Bun.TOML.parse(await readFile(path.join(dir, `${lab}.toml`), "utf8")) as {
      api?: Record<string, unknown>;
      cost: { text: { input: { price: number }; output: { price: number } }; image?: unknown };
    };
    const file = await read();
    expect(file.api).toEqual({ "chat-completions": {}, images: IMAGES_TABLE });
    expect(file.cost.image).toEqual({
      output: { unit: "image", price: 0.035448, overrides: [{ when: { resolution: { equals: "2K" } }, price: 0.053172 }] },
    });
    // Token prices stay the row's own.
    expect(file.cost.text).toEqual({ input: { price: 1.5825 }, output: { price: 31.65 } });
    expect(await sync(nanoBanana())).toMatchObject({ created: 0, updated: 0, deleted: 0 });

    expect(await sync(nanoBanana(null))).toMatchObject({ updated: 1 });
    const plain = await read();
    // The images table goes, and the empty Chat Completions table written with it.
    expect(plain.api).toBeUndefined();
    expect(plain.cost.image).toBeUndefined();
    expect(await sync(nanoBanana(null))).toMatchObject({ created: 0, updated: 0, deleted: 0 });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a row without a media block is unchanged: no images API and no image price", () => {
  for (const source of [model(), model({ trustedrouter: { route_kind: "model", media: null } })]) {
    expect(mediaImages(source)).toBeUndefined();
    const translated = trustedrouter.translateModel(source, none)!;
    expect(plainApi(translated.v2Set)).toBeUndefined();
    expect(translated.v2Set).toMatchObject({ "cost.image": undefined });
    expect(translated.header).not.toContain("Images:");
    expect(translated.notices).toBeUndefined();
    // Only the images table and the bare Chat Completions table beside it are removed; other tables stay.
    const responses = { sdk: { aisdk: "@ai-sdk/openai" } };
    expect(plainApi(translated.v2Set, { "chat-completions": {}, images: IMAGES_TABLE })).toBeUndefined();
    expect(plainApi(translated.v2Set, { "chat-completions": {}, responses, images: IMAGES_TABLE })).toEqual({ "chat-completions": {}, responses });
    expect(plainApi(translated.v2Set, { "chat-completions": { path: "/chat" }, images: IMAGES_TABLE })).toEqual({ "chat-completions": { path: "/chat" } });
    expect(plainApi(translated.v2Set, { "chat-completions": {} })).toEqual({ "chat-completions": {} });
  }
});

test("the media route is the row's own provider, else the only route; ambiguous routes publish no image price", () => {
  const entry = (cost_usd: number) => [{ billable: "output_image", unit: "image", cost_usd }];
  const routes = (names: Record<string, number>) => ({
    ...NANO_BANANA_MEDIA,
    pricing: { currency: "USD", routes: Object.fromEntries(Object.entries(names).map(([name, cost]) => [name, entry(cost)])) },
  });
  // The row's provider wins, whatever the listing order.
  expect(mediaImages(nanoBanana(routes({ "a-route": 0.01, "google-ai-studio": 0.02 })))).toMatchObject({
    route: "google-ai-studio", cost: { output: { unit: "image", price: 0.02 } },
  });
  // One route, and the row names another or none: that route.
  expect(mediaImages(nanoBanana(routes({ "a-route": 0.01 }), null))).toMatchObject({ route: "a-route", cost: { output: { price: 0.01 } } });
  // Several routes and none is the row's: the API is published, the price is not.
  const ambiguous = mediaImages(nanoBanana(routes({ "a-route": 0.01, "b-route": 0.02 }), "c-route"))!;
  expect(ambiguous.api).toBeDefined();
  expect(ambiguous.cost).toBeUndefined();
  expect(ambiguous.notices).toHaveLength(1);
});

test("a malformed or partial media block never fails the row: what cannot be read is left out and reported", () => {
  const pricing = NANO_BANANA_MEDIA.pricing;
  const route = (entries: unknown[]) => ({ ...NANO_BANANA_MEDIA, pricing: { currency: "USD", routes: { "google-ai-studio": entries } } });
  const image = (extra: object) => ({ billable: "output_image", unit: "image", cost_usd: 0.03, ...extra });
  // Not read at all: the file is the plain chat file.
  for (const media of [
    "yes", 7, [], {}, { endpoint: 5 },
    { endpoint: "/v1/images", pricing: { currency: "USD", routes: [] } },
    route([{ billable: "output_image", unit: "image", cost_usd: "0.03" }]),
    route([{ billable: "output_image", unit: "image", cost_usd: -1 }]),
    { ...NANO_BANANA_MEDIA, endpoint: "/v1/videos" },
  ]) {
    const mapped = mediaImages(nanoBanana(media))!;
    expect(mapped.api).toBeUndefined();
    expect(mapped.cost).toBeUndefined();
    expect(mapped.notices).toHaveLength(1);
    const translated = trustedrouter.translateModel(nanoBanana(media), none)!;
    expect(translated.v2Set).toMatchObject({ "cost.image": undefined });
    expect(plainApi(translated.v2Set)).toBeUndefined();
    expect(translated.notices).toEqual(mapped.notices);
  }
  // The endpoint is read but the price is not: the API without an image price.
  for (const media of [
    { endpoint: "/v1/images" },
    { ...NANO_BANANA_MEDIA, pricing: { ...pricing, currency: "EUR" } },
    { ...NANO_BANANA_MEDIA, pricing: { currency: "USD", routes: {} } },
    route([{ billable: "input_text", unit: "token", cost_usd: 1.5825e-06 }]),
    route([{ billable: "output_image", unit: "token", cost_usd: 0.00003 }]),
    // No entry for the default resolution, a variant that is no resolution value, and a repeated variant.
    route([image({ variant: "2k" }), image({ variant: "4k" })]),
    route([image({ variant: "1k" }), image({ variant: "hd" })]),
    route([image({ variant: "1k" }), image({ variant: "2k" }), image({ variant: "2K" })]),
    // The default resolution priced twice in two letter cases, and a lone price for a resolution that is not the default.
    route([image({ variant: "1k" }), image({ variant: "1K" })]),
    route([image({ variant: "2k" })]),
    { endpoint: "/v1/images", pricing: route([image({ variant: "1k" }), image({ variant: "2k" })]).pricing },
  ]) {
    const mapped = mediaImages(nanoBanana(media))!;
    expect(mapped.api).toEqual({ "chat-completions": {}, images: IMAGES_TABLE });
    expect(mapped.cost).toBeUndefined();
    expect(mapped.notices).toHaveLength(1);
  }
  // A single price needs no resolution parameter, and an entry without a variant is the base price.
  expect(mediaImages(nanoBanana({ endpoint: "/v1/images", pricing: route([image({ variant: "1k" })]).pricing }))!.cost)
    .toEqual({ output: { unit: "image", price: 0.03 } });
  expect(mediaImages(nanoBanana(route([image({ variant: "2k", cost_usd: 0.05 }), image({})])))!.cost)
    .toEqual({ output: { unit: "image", price: 0.03, overrides: [{ when: { resolution: { equals: "2K" } }, price: 0.05 }] } });
  // A JSON null where a field is optional reads as absent, not as a malformed block.
  expect(mediaImages(nanoBanana({ endpoint: "/v1/images", parameters: null, pricing: route([image({ variant: null })]).pricing }))!.cost)
    .toEqual({ output: { unit: "image", price: 0.03 } });
  expect(mediaImages(nanoBanana({ endpoint: "/v1/images", parameters: { resolution: null }, pricing: null }))!)
    .toMatchObject({ api: { images: IMAGES_TABLE }, notices: [expect.any(String)] });
  // Overrides follow the resolution enum's order, whatever order the prices are listed in.
  const sizes = { ...NANO_BANANA_MEDIA.parameters, resolution: { type: "enum", values: ["1K", "2K", "4K"], default: "1K" } };
  const listed = [image({ variant: "4k", cost_usd: 0.09 }), image({ variant: "1k" }), image({ variant: "2k", cost_usd: 0.05 })];
  expect(mediaImages(nanoBanana({ ...route(listed), parameters: sizes }))!.cost!.output.overrides).toEqual([
    { when: { resolution: { equals: "2K" } }, price: 0.05 },
    { when: { resolution: { equals: "4K" } }, price: 0.09 },
  ]);
});

test("a public chat row with no lab base keeps an existing file and asks for lab metadata; one with no file opens no issue", async () => {
  const hosted = model({ id: "example/host-only-chat" });
  const unfiled = model({ id: "example/unknown-chat" });
  const withFile = { existing: (id: string) => (id === hosted.id ? {} : undefined) };
  expect(trustedrouter.translateModel(hosted, none)).toBeUndefined();
  expect(trustedrouter.missingModelID(hosted, withFile)).toBe(hosted.id);
  // No file: listed in the skip notice only, so the catalog's many lab-less rows open no issues.
  expect(trustedrouter.missingModelID(unfiled, withFile)).toBeUndefined();
  expect(trustedrouter.missingModelID(hosted, none)).toBeUndefined();
  // A row that is out of scope, or a routing alias, is an intentional skip: its file follows the catalog.
  const anyFile = { existing: () => ({}) };
  expect(trustedrouter.missingModelID(model({ id: hosted.id, supported_parameters: ["temperature"] }), anyFile)).toBeUndefined();
  expect(trustedrouter.missingModelID(model({ id: hosted.id, trustedrouter: { internal_only: true } }), anyFile)).toBeUndefined();
  expect(trustedrouter.missingModelID(model({ id: "trustedrouter/zdr" }), anyFile)).toBeUndefined();
  // A row that resolves a lab base is translated, not skipped.
  expect(trustedrouter.missingModelID(model(), anyFile)).toBeUndefined();

  const root = await mkdtemp(path.join(tmpdir(), "sync-trustedrouter-standalone-"));
  const dir = path.join(root, "providers", "trustedrouter", "models");
  try {
    await mkdir(path.join(dir, "example"), { recursive: true });
    const file = path.join(dir, "example/host-only-chat.toml");
    // A standalone (non-base_model) file, as a host-only model would be authored.
    await copyFile(path.join(import.meta.dir, "../../../providers/trustedrouter/models/trustedrouter/zdr.toml"), file);
    const before = await readFile(file, "utf8");
    const source = (...data: TrustedRouterModel[]) => ({ ...trustedrouter, modelsDir: dir, async fetchModels() { return { data }; } });
    // A real run: the file is still on disk, unchanged.
    expect(await syncProvider(source(hosted, unfiled))).toMatchObject({ created: 0, updated: 0, deleted: 0, unchanged: 1 });
    expect(await readFile(file, "utf8")).toBe(before);
    // The issue the run would open (dry run, so nothing is sent to GitHub): one, for the row with a file.
    const result = await syncProvider(source(hosted, unfiled), { dryRun: true, openIssues: true });
    const issues = result.notices.filter((notice) => notice.startsWith("Would open GitHub issue"));
    expect(issues).toHaveLength(1);
    expect(issues[0]).toContain("`example/host-only-chat`");
    // A row that is still listed but leaves scope (it drops tools) is an intentional skip: its file is removed.
    const leftScope = model({ id: hosted.id, supported_parameters: ["temperature"] });
    expect(await syncProvider(source(leftScope))).toMatchObject({ created: 0, updated: 0, deleted: 1 });
    expect(await Bun.file(file).exists()).toBe(false);
    await copyFile(path.join(import.meta.dir, "../../../providers/trustedrouter/models/trustedrouter/zdr.toml"), file);
    // Once the catalog stops listing the row, the file is removed like any other.
    expect(await syncProvider(source(unfiled))).toMatchObject({ deleted: 1 });
    expect(await Bun.file(file).exists()).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a row that stops pricing cache reads loses the bare cache kind this sync wrote, on an existing file", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "sync-trustedrouter-cache-kind-"));
  const dir = path.join(root, "providers", "trustedrouter", "models");
  const labs = { "anthropic/claude-sonnet-4.5": "anthropic/claude-sonnet-4-5", "z-ai/glm-5.3": resolveLab("z-ai/glm-5.3") };
  const { input_cache_read: _, ...uncached } = model().pricing;
  type File = { capabilities?: { cache?: unknown }; cost: { text: { input: { price: number; cache?: unknown } } } };
  try {
    await mkdir(dir, { recursive: true });
    for (const [id, lab] of Object.entries(labs)) {
      await mkdir(path.dirname(path.join(root, "models", lab)), { recursive: true });
      await copyFile(path.join(import.meta.dir, "../../../models", `${lab}.toml`), path.join(root, "models", `${lab}.toml`));
      // Anthropic models cache with explicit markers, others implicitly.
      const kind = id.startsWith("anthropic/") ? { explicit: true } : { implicit: true };
      let source = model({ id });
      const sync = () => syncProvider({ ...trustedrouter, modelsDir: dir, async fetchModels() { return { data: [source] }; } });
      const read = async () => {
        const text = await readFile(path.join(dir, `${id}.toml`), "utf8");
        return { text, file: Bun.TOML.parse(text) as File };
      };
      expect(await sync()).toMatchObject({ created: 1 });
      const created = await read();
      expect(created.file.capabilities?.cache).toEqual(kind);
      expect(created.file.cost.text.input.cache).toEqual({ read: 0.3165 });
      expect(created.text).toContain("# Cache:");

      // Updated in place, not regenerated: the kind, the price and the header line all go.
      source = model({ id, pricing: uncached });
      expect(translatedCache(source, kind)).toBeUndefined();
      expect(await sync()).toMatchObject({ created: 0, updated: 1, deleted: 0 });
      const after = await read();
      expect(after.file.capabilities?.cache).toBeUndefined();
      expect(after.file.cost.text.input).toEqual({ price: 3.165 });
      expect(after.text).not.toContain("# Cache:");
      expect(await sync()).toMatchObject({ created: 0, updated: 0, deleted: 0 });

      // The price comes back: so does the kind.
      source = model({ id });
      expect(await sync()).toMatchObject({ updated: 1 });
      expect((await read()).file.capabilities?.cache).toEqual(kind);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  // Only the bare kind is the sync's to remove; anything richer, or absent, is left as it is.
  const source = model({ pricing: uncached });
  for (const current of [
    { explicit: { ttl: ["5m"] } }, { implicit: true, explicit: true }, { implicit: { min_tokens: 1024 } }, { implicit: false }, undefined,
  ]) {
    expect(translatedCache(source, current)).toEqual(current);
  }
});
function translatedCache(source: TrustedRouterModel, current: unknown) {
  const set = trustedrouter.translateModel(source, none)!.v2Set as unknown as Record<string, (current: unknown) => unknown>;
  return set["capabilities.cache"]!(current);
}
function resolveLab(id: string) {
  return (trustedrouter.translateModel(model({ id }), none)!.model as { base_model: string }).base_model;
}

test("a lone image price is the base price when the block states no default resolution", () => {
  const priced = (parameters: unknown) => mediaImages(nanoBanana({
    endpoint: "/v1/images",
    parameters,
    pricing: { currency: "USD", routes: { "google-ai-studio": [{ billable: "output_image", unit: "image", variant: "2k", cost_usd: 0.05 }] } },
  }))!;
  for (const parameters of [undefined, {}, { resolution: { type: "enum", values: ["1K", "2K"] } }, { resolution: { values: ["1K", "2K"], default: null } }]) {
    expect(priced(parameters).cost).toEqual({ output: { unit: "image", price: 0.05 } });
    expect(priced(parameters).notices).toEqual([]);
  }
  // With a default, the same lone price is for another resolution and is not published as the base.
  expect(priced({ resolution: { values: ["1K", "2K"], default: "1K" } }).cost).toBeUndefined();
  // A lone price for the default itself is the base.
  expect(priced({ resolution: { values: ["1K", "2K"], default: "2K" } }).cost).toEqual({ output: { unit: "image", price: 0.05 } });
});
