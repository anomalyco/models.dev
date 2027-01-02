import { expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { syncProvider, syncProviderMatrix } from "../src/sync/index.js";

import {
  fetchHubrisModels,
  hubris,
  hubrisHeader,
  HubrisResponse,
  MIN_LIVE_MODELS,
  rubToUsd,
  type HubrisModel,
} from "../src/sync/providers/hubris.js";

const FX = { usd_rub: 82.2732, date: "2026-11-28", source: "Bank of Russia" };

function model(overrides: Omit<Partial<HubrisModel>, "pricing"> & { pricing?: Partial<HubrisModel["pricing"]> } = {}): HubrisModel {
  const { pricing, ...rest } = overrides;
  return {
    id: "anthropic/claude-sonnet-5.5",
    object: "model",
    owned_by: "anthropic",
    context_length: 1_000_000,
    input_modalities: ["text", "image", "file"],
    output_modalities: ["text"],
    supported_parameters: ["tools", "tool_choice", "reasoning", "reasoning_effort", "structured_outputs", "max_tokens"],
    max_completion_tokens: 128_000,
    reasoning: { mandatory: true, supported_efforts: ["low", "medium", "high", "xhigh", "max"] },
    pricing: {
      unit: "token",
      input_rub_per_million: 252.47,
      output_rub_per_million: 1262.36,
      currency: "RUB",
      is_free: false,
      input_cache_read_rub_per_million: 12.62,
      input_cache_write_rub_per_million: 315.59,
      input_cache_write_1h_rub_per_million: 504.95,
      web_search_rub_per_request: 1.26,
      ...pricing,
    },
    ...rest,
  } as HubrisModel;
}

/** Ответ, который проходит проверки модуля: нужное число строк добивают псевдонимы, они всегда пропускаются. */
function response(data: HubrisModel[], extra: Record<string, unknown> = {}) {
  const filler = Array.from({ length: MIN_LIVE_MODELS }, (_, i) => model({ id: `~filler/alias-${i}-latest` }));
  return { object: "list", data: [...data, ...filler], fx: FX, ...extra };
}

const context = { existing: () => undefined, authored: () => undefined };
const translate = (m: HubrisModel) => hubris.translateModel({ ...m, fx: FX }, context as never);

test("fetches the public catalog without credentials", async () => {
  let request: Request | undefined;
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    request = input instanceof Request ? new Request(input, init) : new Request(input.toString(), init);
    return Response.json(response([model()]));
  }) as unknown as typeof fetch;
  await fetchHubrisModels(fetcher);
  expect(request!.url).toBe("https://api.hubris.pro/v1/models");
  expect(request!.headers.get("authorization")).toBeNull();

  const unavailable = (async () => new Response("Unavailable", { status: 503 })) as unknown as typeof fetch;
  expect(fetchHubrisModels(unavailable)).rejects.toThrow("503");
});

test("a response without fx, too short or with duplicate ids is rejected before any write", () => {
  const { fx: _fx, ...withoutFx } = response([model()]);
  expect(() => HubrisResponse.parse(withoutFx)).toThrow();
  expect(() => HubrisResponse.parse({ object: "list", data: [model()], fx: FX })).toThrow();
  expect(() => HubrisResponse.parse(response([model(), model()]))).toThrow("duplicate");
});

test("rubles convert at the published rate, a paid price never rounds to zero", () => {
  expect(rubToUsd(252.47, 82.2732)).toBe(3.0687);
  expect(rubToUsd(0.001, 82.2732)).toBe(0.0001);
  expect(rubToUsd(0, 82.2732)).toBe(0);
});

test("prices, cache writes and web search come from the catalogue row", () => {
  const out = translate(model())!;
  expect("model" in out).toBe(true);
  const synced = out as unknown as { model: { cost: Record<string, number> }; v2Set: Record<string, unknown> };
  expect(synced.model.cost).toMatchObject({
    input: rubToUsd(252.47, 82.2732),
    output: rubToUsd(1262.36, 82.2732),
    cache_read: rubToUsd(12.62, 82.2732),
    cache_write: rubToUsd(315.59, 82.2732),
  });
  expect(synced.v2Set["cost.text.input.cache.write"]).toEqual({ "5m": rubToUsd(315.59, 82.2732), "1h": rubToUsd(504.95, 82.2732) });
  const webSearch = (synced.v2Set["cost.web_search"] as (current: unknown) => { price: number } | undefined)(undefined);
  expect(webSearch?.price).toBe(Math.round((1.26 * 1000 / 82.2732) * 100) / 100);
});

test("aliases, own routes, free and non-token rows and models without a lab are skipped", () => {
  for (const m of [
    model({ id: "~anthropic/claude-sonnet-latest" }),
    model({ id: "hubris/free" }),
    model({ id: "route/my-chain" }),
    model({ id: "nvidia/nemotron-3.5-super-vl:free" }),
    model({ pricing: { is_free: true } }),
    model({ pricing: { unit: "unit" } }),
    model({ id: "example/no-such-lab-model" }),
    model({ output_modalities: ["embeddings"] }),
  ]) {
    expect(translate(m)).toBeUndefined();
  }
});

test("reasoning controls come from the feed for a new file", () => {
  const luna = translate(model({
    id: "openai/gpt-6-luna",
    owned_by: "openai",
    reasoning: { mandatory: false, supported_efforts: ["none", "low", "medium", "high", "xhigh", "max"] },
  })) as { model: { reasoning_options?: unknown } };
  expect(luna.model.reasoning_options).toEqual([{ type: "effort", values: ["none", "low", "medium", "high", "xhigh", "max"] }]);

  const sonnet = translate(model()) as { model: { reasoning_options?: unknown } };
  expect(sonnet.model.reasoning_options).toEqual([{ type: "effort", values: ["low", "medium", "high", "xhigh", "max"] }]);
});

test("a row that misstates its reasoning takes the documented efforts and says where they come from", () => {
  const row = model({
    id: "perplexity/sonar-reasoning-pro",
    owned_by: "perplexity",
    supported_parameters: ["reasoning", "max_tokens"],
    reasoning: { mandatory: true, supported_efforts: [] },
  });
  const sonar = translate(row) as { model: { reasoning_options?: unknown }; header: string };
  expect(sonar.model.reasoning_options).toEqual([{ type: "effort", values: ["minimal", "low", "medium", "high"] }]);
  expect(sonar.header).toContain("reasoning.effort = minimal|low|medium|high");
  expect(sonar.header).toContain("always reasons, no off switch");
  expect(sonar.header).toContain("providers/perplexity/models/sonar-reasoning-pro.toml");
  expect(sonar.header).not.toContain("no request field switches it off");
});

test("graded efforts that can be switched off publish none in the effort list, without a toggle", () => {
  const row = model({
    id: "openai/gpt-5.4",
    owned_by: "openai",
    supported_parameters: ["tools", "reasoning", "max_tokens"],
    reasoning: { mandatory: false, supported_efforts: ["low", "medium", "high"] },
  });
  const out = translate(row) as { model: { reasoning_options?: unknown }; header: string };
  expect(out.model.reasoning_options).toEqual([{ type: "effort", values: ["none", "low", "medium", "high"] }]);
  expect(out.header).toContain("reasoning.effort = none|low|medium|high");
  expect(out.header).not.toContain("Toggle");
});

test("a model whose efforts are accepted but inert publishes no effort ladder", () => {
  const row = model({
    id: "amazon/ergo-1.0",
    owned_by: "amazon",
    supported_parameters: ["tools", "reasoning", "structured_outputs", "max_tokens"],
    reasoning: { mandatory: true, supported_efforts: [] },
  });
  const ergo = translate(row) as { model: { reasoning_options?: unknown }; header: string };
  expect(ergo.model.reasoning_options).toEqual([]);
  expect(ergo.header).toContain("no request field switches it off");
  expect(ergo.header).toContain("providers/amazon-bedrock/models/us.amazon.ergo-1.0.toml");
});

test("an override also corrects an existing file's controls and reasoning line, keeping its other facts", () => {
  const row = model({
    id: "openai/gpt-oss-safeguard-20b",
    owned_by: "openai",
    supported_parameters: ["tools", "reasoning", "max_tokens"],
    reasoning: { mandatory: true, supported_efforts: [] },
  });
  const existing = {
    existing: () => undefined,
    authored: () => ({ base_model: "openai/gpt-oss-safeguard-20b", reasoning: true }),
    header: () => "# Always reasons; no request field switches it off.\n# Verified by hand: a fact to keep.\n",
  };
  const out = hubris.translateModel({ ...row, fx: FX }, existing as never) as {
    model: { reasoning_options?: unknown };
    header: string;
  };
  expect(out.model.reasoning_options).toEqual([{ type: "effort", values: ["low", "medium", "high"] }]);
  expect(out.header).toContain("reasoning.effort = low|medium|high");
  expect(out.header).toContain("# Verified by hand: a fact to keep.");
  expect(out.header).not.toContain("no request field switches it off");
});

test("a model the lab keeps out of v1 is kept out on Hubris too", () => {
  const audio = translate(model({
    id: "openai/gpt-audio",
    owned_by: "openai",
    input_modalities: ["text", "audio"],
    output_modalities: ["text", "audio"],
    supported_parameters: ["structured_outputs", "max_tokens"],
    reasoning: undefined,
  })) as { v2Set: Record<string, unknown> };
  expect(audio.v2Set.v2_only).toBe(true);

  const sonnet = translate(model()) as { v2Set: Record<string, unknown> };
  expect("v2_only" in sonnet.v2Set).toBe(false);
});

test("tools, structured output and temperature follow supported_parameters", () => {
  const out = translate(model({ id: "openai/gpt-6-luna", owned_by: "openai" })) as { model: Record<string, unknown> };
  expect(out.model.temperature).toBe(false);
  const withTemperature = translate(model({
    id: "openai/gpt-6-luna",
    owned_by: "openai",
    supported_parameters: ["tools", "temperature", "reasoning"],
  })) as { model: Record<string, unknown> };
  expect(withTemperature.model.temperature).not.toBe(false);
});

test("the header is deterministic, carries the rate and never names a supplier", () => {
  const a = hubrisHeader(model(), FX);
  expect(a).toBe(hubrisHeader(model(), FX));
  expect(a).toContain("82.2732 RUB/USD (2026-11-28)");
  expect(a).toContain("# RUB/MTok: input 252.47, output 1262.36, cache read 12.62, cache write 315.59 (5m) / 504.95 (1h).");
  expect(a.toLowerCase()).not.toContain("openrouter");
});

const REPO = path.join(import.meta.dirname, "../../..");
// The hand-written gpt-6-luna file of PR #14176, trimmed to the facts a sync must keep.
const LUNA_HAND = `# FX: Hubris bills in RUB. USD/MTok below = public RUB price / Bank of Russia official rate 82.1911 RUB/USD (2026-11-21).
# RUB/MTok: input 12.62, output 63.12, cache read 1.26, cache write 15.78.
# Reasoning controls: as providers/openrouter/models/openai/gpt-6-luna.toml where it exists.
# tools.freeform on [api.responses] only: live 2026-11-21, /v1/responses accepted custom tools and enforced the grammars.
# Cache: automatic, plus OpenAI explicit breakpoints on /v1/responses (live 2026-11-30).
schema = 2
base_model = "openai/gpt-6-luna"

[capabilities]
reasoning = { supported = true, effort = ["none", "low", "medium", "high", "xhigh", "max"] }
structured_output = true
cache = { implicit = true, explicit = { ttl = ["30m"] } }
temperature = false
top_p = false

[cost.text.input]
price = 0.1535
cache = { read = 0.0153, write = 0.1920 }

[cost.text.output]
price = 0.7680

[cost.web_search]
price = 15.33

[api.chat-completions]

[api.responses]
sdk = { aisdk = "@ai-sdk/openai", opencodeai = "@opencode/ai/providers/openai-compatible/responses" }
capabilities = { tools = { freeform = ["text", "lark", "regex"] } }
`;

const luna = () => model({
  id: "openai/gpt-6-luna",
  owned_by: "openai",
  supported_parameters: ["tools", "tool_choice", "reasoning", "reasoning_effort", "structured_outputs", "max_tokens"],
  reasoning: { mandatory: false, supported_efforts: ["none", "low", "medium", "high", "xhigh", "max"] },
  pricing: {
    input_rub_per_million: 12.62, output_rub_per_million: 63.12, input_cache_read_rub_per_million: 1.26,
    input_cache_write_rub_per_million: 15.78, input_cache_write_1h_rub_per_million: undefined, web_search_rub_per_request: 1.26,
  },
});
const deepseek = () => model({
  id: "deepseek/deepseek-v4-pro",
  owned_by: "deepseek",
  input_modalities: ["text"],
  reasoning: { mandatory: false, supported_efforts: ["none", "high", "xhigh"] },
  pricing: {
    input_rub_per_million: 112.12, output_rub_per_million: 190.23, input_cache_read_rub_per_million: 25.25,
    input_cache_write_rub_per_million: undefined, input_cache_write_1h_rub_per_million: undefined, web_search_rub_per_request: undefined,
  },
});

test("Hubris is registered for scheduled sync", () => {
  expect(syncProviderMatrix().include.some((entry) => entry.provider === hubris.id)).toBe(true);
});

test("sync keeps hand-verified facts, updates prices, keeps skipped rows and removes absent models", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "models-dev-hubris-sync-"));
  const modelsDir = path.join(root, "providers/hubris/models");
  for (const dir of ["openai", "anthropic"]) await mkdir(path.join(modelsDir, dir), { recursive: true });
  await writeFile(path.join(modelsDir, "openai/gpt-6-luna.toml"), LUNA_HAND);
  await copyFile(
    path.join(REPO, "providers/hubris/models/anthropic/claude-sonnet-5.5.toml"),
    path.join(modelsDir, "anthropic/claude-sonnet-5.5.toml"),
  );
  await copyFile(path.join(REPO, "providers/hubris/provider.toml"), path.join(root, "providers/hubris/provider.toml"));
  for (const lab of ["anthropic/claude-sonnet-5-5", "openai/gpt-6-luna", "deepseek/deepseek-v4-pro"]) {
    await mkdir(path.join(root, "models", path.dirname(lab)), { recursive: true });
    await copyFile(path.join(REPO, `models/${lab}.toml`), path.join(root, `models/${lab}.toml`));
  }
  let data: HubrisModel[] = [luna(), model(), deepseek()];
  const provider = { ...hubris, modelsDir, fetchModels: async () => response(data) };
  const lunaFile = Bun.file(path.join(modelsDir, "openai/gpt-6-luna.toml"));
  const sonnetFile = Bun.file(path.join(modelsDir, "anthropic/claude-sonnet-5.5.toml"));
  const deepseekFile = Bun.file(path.join(modelsDir, "deepseek/deepseek-v4-pro.toml"));
  try {
    const first = await syncProvider(provider, { openIssues: false });
    expect(first.created).toBe(1);

    const lunaDoc = Bun.TOML.parse(await lunaFile.text()) as any;
    expect(lunaDoc.capabilities.cache).toEqual({ implicit: true, explicit: { ttl: ["30m"] } });
    expect(lunaDoc.capabilities.reasoning).toEqual({ supported: true, effort: ["none", "low", "medium", "high", "xhigh", "max"] });
    expect(lunaDoc.capabilities.temperature).toBe(false);
    expect(lunaDoc.capabilities.top_p).toBe(false);
    expect(lunaDoc.api.responses.capabilities.tools.freeform).toEqual(["text", "lark", "regex"]);
    expect(lunaDoc.cost.text.input.price).toBe(rubToUsd(12.62, FX.usd_rub));
    expect(lunaDoc.cost.web_search.price).toBe(Math.round((1.26 * 1000 / FX.usd_rub) * 100) / 100);
    expect(await lunaFile.text()).toStartWith("# Generated by bun models:sync hubris");
    const lunaHeader = (await lunaFile.text()).split("\nschema = 2")[0]!;
    expect(lunaHeader).toContain("# tools.freeform on [api.responses] only: live 2026-11-21");
    expect(lunaHeader).toContain("# Cache: automatic, plus OpenAI explicit breakpoints on /v1/responses (live 2026-11-30).");
    expect(lunaHeader).not.toContain("providers/openrouter");
    expect(lunaHeader).not.toContain("82.1911");
    expect(lunaHeader.match(/^# RUB\/MTok:/gm)).toHaveLength(1);

    const sonnetDoc = Bun.TOML.parse(await sonnetFile.text()) as any;
    expect(sonnetDoc.capabilities.cache).toEqual({ explicit: { ttl: ["5m", "1h"] } });
    expect(sonnetDoc.cost.text.input.cache.write).toEqual({ "5m": rubToUsd(315.59, FX.usd_rub), "1h": rubToUsd(504.95, FX.usd_rub) });

    const deepseekDoc = Bun.TOML.parse(await deepseekFile.text()) as any;
    expect(deepseekDoc.capabilities.cache).toEqual({ implicit: true });

    const second = await syncProvider(provider, { openIssues: false });
    expect(second).toMatchObject({ created: 0, updated: 0, deleted: 0 });

    // Present but skipped (reasoning controls the module cannot publish): the file stays.
    const before = await lunaFile.text();
    data = [{ ...luna(), reasoning: { mandatory: false, supported_efforts: ["bogus"] } }, model(), deepseek()];
    expect((await syncProvider(provider, { openIssues: false })).deleted).toBe(0);
    expect(await lunaFile.text()).toBe(before);

    // Absent from the response: the file goes.
    data = [luna(), model()];
    expect((await syncProvider(provider, { openIssues: false })).deleted).toBe(1);
    expect(await deepseekFile.exists()).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a 90%-of-context output cap is a placeholder: the lab's output is used, a real cap is kept", () => {
  const deepseek = (overrides: Parameters<typeof model>[0]) => translate(model({
    id: "deepseek/deepseek-v4-pro",
    owned_by: "deepseek",
    context_length: 1_000_000,
    reasoning: { mandatory: false, supported_efforts: ["none", "high", "max"] },
    ...overrides,
  })) as unknown as { model: { limit?: { output?: number } } };
  // 900_000 = floor(1_000_000 × 9 / 10): inherited from the lab (384_000).
  expect(deepseek({ max_completion_tokens: 900_000 }).model.limit?.output).toBeUndefined();
  expect(deepseek({ max_completion_tokens: 128_000 }).model.limit?.output).toBe(128_000);
});

test("top_p is turned off only when supported_parameters omit it and the lab allows it", () => {
  const deepseek = (supported_parameters: string[]) => translate(model({
    id: "deepseek/deepseek-v4-pro",
    owned_by: "deepseek",
    supported_parameters,
    reasoning: { mandatory: false, supported_efforts: ["none", "high", "max"] },
  })) as { v2Set: Record<string, unknown> };
  expect(deepseek(["tools", "reasoning", "temperature"]).v2Set["capabilities.top_p"]).toBe(false);
  expect(deepseek(["tools", "reasoning", "temperature", "top_p"]).v2Set["capabilities.top_p"]).toBeUndefined();
  // The Sonnet lab already has top_p = false.
  const sonnet = translate(model()) as { v2Set: Record<string, unknown> };
  expect(sonnet.v2Set["capabilities.top_p"]).toBeUndefined();
});

test("a model with no output limit anywhere takes its context as output, as other aggregator syncs do", () => {
  const out = translate(model({
    id: "sakana/fugu-ultra",
    owned_by: "sakana",
    max_completion_tokens: null,
    context_length: 1_000_000,
    reasoning: { mandatory: true, supported_efforts: ["low", "medium", "high"] },
  })) as unknown as { model: { limit?: { output?: number } } };
  expect(out.model.limit?.output).toBe(1_000_000);
});

test("input that differs from the lab is written as the lab's exact MIME types, PDF as application/pdf", () => {
  const out = translate(model({
    id: "openai/gpt-5.4-pro",
    owned_by: "openai",
    input_modalities: ["text", "image", "file"],
    reasoning: { mandatory: true, supported_efforts: ["medium", "high", "xhigh"] },
  })) as unknown as { v2Set: Record<string, unknown> };
  expect(out.v2Set["modalities.input"]).toEqual(["text", "image/jpeg", "image/png", "image/gif", "image/webp", "application/pdf"]);
});

test("image and audio output models keep the lab's exact MIME types on both sides", () => {
  for (const m of [
    model({ id: "openai/gpt-audio", owned_by: "openai", input_modalities: ["text", "audio"], output_modalities: ["text", "audio"], reasoning: undefined, pricing: { input_cache_write_rub_per_million: undefined, input_cache_write_1h_rub_per_million: undefined } }),
    model({ id: "google/gemini-2.5-flash-image", owned_by: "google", input_modalities: ["image", "text"], output_modalities: ["image", "text"], reasoning: undefined, pricing: { input_cache_write_rub_per_million: undefined, input_cache_write_1h_rub_per_million: undefined } }),
  ]) {
    const out = translate(m) as unknown as { model: { modalities?: unknown }; v2Set: Record<string, unknown> } | undefined;
    expect(out).toBeDefined();
    const written = [out!.v2Set["modalities.input"], out!.v2Set["modalities.output"], (out!.model.modalities as { input?: unknown; output?: unknown } | undefined)?.output]
      .filter((v): v is string[] => Array.isArray(v)).flat();
    if (out!.model.modalities !== undefined) {
      expect(written.filter((v) => v === "audio" || v === "image" || v === "pdf")).toEqual([]);
      // The output keeps the non-text kind the model produces.
      const output = (out!.v2Set["modalities.output"] ?? (out!.model.modalities as { output?: string[] }).output ?? []) as string[];
      expect(output.some((v) => v !== "text")).toBe(true);
    }
  }
});

async function sonnetCatalog() {
  const root = await mkdtemp(path.join(tmpdir(), "models-dev-hubris-sync-"));
  const modelsDir = path.join(root, "providers/hubris/models");
  await mkdir(path.join(modelsDir, "anthropic"), { recursive: true });
  await copyFile(
    path.join(REPO, "providers/hubris/models/anthropic/claude-sonnet-5.5.toml"),
    path.join(modelsDir, "anthropic/claude-sonnet-5.5.toml"),
  );
  await copyFile(path.join(REPO, "providers/hubris/provider.toml"), path.join(root, "providers/hubris/provider.toml"));
  await mkdir(path.join(root, "models/anthropic"), { recursive: true });
  await copyFile(path.join(REPO, "models/anthropic/claude-sonnet-5-5.toml"), path.join(root, "models/anthropic/claude-sonnet-5-5.toml"));
  return { root, modelsDir, file: Bun.file(path.join(modelsDir, "anthropic/claude-sonnet-5.5.toml")) };
}

test("an existing file stays when its row turns free or stops being priced per token", async () => {
  const { root, modelsDir, file } = await sonnetCatalog();
  try {
    for (const row of [model({ pricing: { unit: "unit" } }), model({ pricing: { is_free: true } })]) {
      const before = await file.text();
      const provider = { ...hubris, modelsDir, fetchModels: async () => response([row]) };
      expect((await syncProvider(provider, { openIssues: false })).deleted).toBe(0);
      expect(await file.text()).toBe(before);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an existing file still gets new prices when its row has no reasoning object", async () => {
  const { root, modelsDir, file } = await sonnetCatalog();
  try {
    const row = { ...model({ pricing: { input_rub_per_million: 260 } }), reasoning: undefined };
    const provider = { ...hubris, modelsDir, fetchModels: async () => response([row]) };
    expect((await syncProvider(provider, { openIssues: false })).updated).toBe(1);
    const doc = Bun.TOML.parse(await file.text()) as any;
    expect(doc.cost.text.input.price).toBe(rubToUsd(260, FX.usd_rub));
    expect(doc.capabilities.reasoning).toEqual({ supported: true, effort: ["low", "medium", "high", "xhigh", "max"] });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a web search price the catalogue no longer lists is removed from an existing file", async () => {
  const { root, modelsDir, file } = await sonnetCatalog();
  try {
    const provider = { ...hubris, modelsDir, fetchModels: async () => response([model()]) };
    await syncProvider(provider, { openIssues: false });
    expect((Bun.TOML.parse(await file.text()) as any).cost.web_search?.price).toBeDefined();
    const withoutSearch = { ...hubris, modelsDir, fetchModels: async () => response([model({ pricing: { web_search_rub_per_request: undefined } })]) };
    await syncProvider(withoutSearch, { openIssues: false });
    expect((Bun.TOML.parse(await file.text()) as any).cost.web_search).toBeUndefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a broken response changes and deletes nothing, and the sonnet file keeps its reasoning", async () => {
  const { root, modelsDir, file } = await sonnetCatalog();
  try {
    await syncProvider({ ...hubris, modelsDir, fetchModels: async () => response([model()]) }, { openIssues: false });
    const before = await file.text();
    expect((Bun.TOML.parse(before) as any).capabilities.reasoning).toEqual({ supported: true, effort: ["low", "medium", "high", "xhigh", "max"] });
    const { fx: _fx, ...noFx } = response([model()]);
    expect(syncProvider({ ...hubris, modelsDir, fetchModels: async () => noFx }, { openIssues: false })).rejects.toThrow();
    expect(syncProvider({ ...hubris, modelsDir, fetchModels: async () => ({ object: "list", data: [model()], fx: FX }) }, { openIssues: false })).rejects.toThrow();
    expect(await file.text()).toBe(before);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("one row with a zero limit is skipped instead of failing the whole run", () => {
  const rows = hubris.parseModels(response([
    model(),
    model({ id: "openai/gpt-6-luna", owned_by: "openai", context_length: 0 }),
    model({ id: "deepseek/deepseek-v4-pro", owned_by: "deepseek", max_completion_tokens: 0 }),
  ]));
  const zeroContext = rows.find((r) => r.id === "openai/gpt-6-luna")!;
  expect(hubris.translateModel(zeroContext, context as never)).toBeUndefined();
  const zeroOutput = rows.find((r) => r.id === "deepseek/deepseek-v4-pro")!;
  const out = hubris.translateModel(zeroOutput, context as never) as unknown as { model: { limit?: { output?: number } } };
  expect(out.model.limit?.output).not.toBe(0);
});
