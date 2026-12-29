import { afterAll, beforeAll, expect, setSystemTime, test } from "bun:test";

import { syncProviderMatrix } from "../src/sync/index.js";
import {
  assertNotCutOff,
  eurouter,
  eurouterBaseModel,
  EUR_TO_USD,
  type EUrouterModel,
  EUrouterResponse,
  fetchEUrouterModels,
} from "../src/sync/providers/eurouter.js";

beforeAll(() => { setSystemTime(new Date("2026-12-29T00:00:00Z")); });
afterAll(() => { setSystemTime(); });

function model(overrides: Partial<EUrouterModel> = {}): EUrouterModel {
  return {
    id: "claude-opus-5-5",
    canonical_slug: "anthropic/claude-opus-5-5",
    hugging_face_id: "",
    name: "Claude Opus 5.5",
    description: "A model.",
    context_length: 1_000_000,
    architecture: { input_modalities: ["text", "image", "file"], output_modalities: ["text"] },
    top_provider: { max_completion_tokens: 128_000 },
    supported_parameters: ["tools", "reasoning_effort"],
    supported_api_endpoints: ["chat.completions", "messages", "responses"],
    reasoning: { mandatory: false, supported_efforts: ["high", "none", "low"] },
    pricing: { currency: "USD", discount: 1, prompt: "0.000005", completion: "0.000025", input_cache_read: "0.0000005" },
    ...overrides,
  } as EUrouterModel;
}

function sync(overrides: Partial<EUrouterModel> = {}, file?: Record<string, unknown>) {
  return translate(model(overrides), file);
}

function translate(row: EUrouterModel, file?: Record<string, unknown>) {
  return eurouter.translateModel(row, { existing: () => undefined, authored: () => undefined, v2: () => file });
}

function response(...data: EUrouterModel[]) {
  return { object: "list", data };
}

test("EUrouter is registered and reads its public catalog without a key", async () => {
  expect(syncProviderMatrix().include.some((entry) => entry.provider === "eurouter")).toBe(true);
  let request: Request | undefined;
  await fetchEUrouterModels((async (input: string, init?: RequestInit) => {
    request = new Request(input, init);
    return Response.json(response(model()));
  }) as unknown as typeof fetch);
  expect(request!.url).toBe("https://api.eurouter.ai/v1/models");
  expect(request!.headers.get("authorization")).toBeNull();
  const down = (async () => new Response("", { status: 503 })) as unknown as typeof fetch;
  await expect(fetchEUrouterModels(down)).rejects.toThrow("503");
});

test("an empty, duplicate or cut-off catalog stops the sync before any file is removed", () => {
  expect(() => EUrouterResponse.parse(response())).toThrow("empty catalog");
  expect(() => EUrouterResponse.parse(response(model(), model()))).toThrow("duplicate model IDs");
  expect(() => assertNotCutOff(80, 170)).toThrow("cut off");
  expect(() => assertNotCutOff(130, 170)).toThrow("cut off");
  expect(() => assertNotCutOff(150, 170)).not.toThrow();
  expect(() => assertNotCutOff(1, 0)).not.toThrow();
});

test("models resolve to their lab entry by slug, lab spelling, alias or a unique weights link", () => {
  expect(eurouterBaseModel(model())).toBe("anthropic/claude-opus-5-5");
  expect(eurouterBaseModel(model({ id: "glm-5.2", canonical_slug: "zhipu/glm-5.2" }))).toBe("zhipuai/glm-5.2");
  expect(eurouterBaseModel(model({ id: "claude-haiku-4.5", canonical_slug: "anthropic/claude-haiku-4.5" })))
    .toBe("anthropic/claude-haiku-4-5");
  expect(eurouterBaseModel(model({ id: "gemma-4", canonical_slug: "google/gemma-4", hugging_face_id: "google/gemma-4-31B-it" })))
    .toBe("google/gemma-4-31b-it");
  expect(eurouterBaseModel(model({ id: "x", canonical_slug: "acme/unknown" }))).toBeUndefined();
});

test("a chat model only states what differs from its lab", () => {
  const synced = sync()!;
  expect(synced.id).toBe("claude-opus-5-5");
  expect(synced.v2).toEqual({
    schema: 2,
    base_model: "anthropic/claude-opus-5-5",
    capabilities: {
      cache: { explicit: { ttl: ["5m"], max_breakpoints: 4 } },
      reasoning: { supported: true, effort: ["none", "low", "high"] },
    },
    api: {
      "chat-completions": {},
      responses: { sdk: { aisdk: "@ai-sdk/openai", opencodeai: "@opencode/ai/providers/openai-compatible/responses" } },
      messages: { sdk: { aisdk: "@ai-sdk/anthropic", opencodeai: "@opencode/ai/providers/anthropic-compatible" } },
    },
    cost: { text: { input: { price: 5, cache: { read: 0.5 } }, output: { price: 25 } } },
  });
  expect(synced.header).toContain("reasoning_effort = none|low|high");
});

test("models without a lab entry, an API or published levels are skipped and reported with the reason", () => {
  const rows = [
    model({ id: "x", canonical_slug: "acme/unknown" }),
    model({ id: "ocr", supported_api_endpoints: ["ocr"] }),
    model({ id: "no-levels", reasoning: undefined }),
    model({ id: "no-switch", supported_parameters: ["tools"], reasoning: { mandatory: false, supported_efforts: [] } }),
    model({ id: "silent", supported_parameters: ["tools"], reasoning: undefined }),
    model({ id: "unsendable", supported_parameters: ["tools"], reasoning: { mandatory: false, supported_efforts: ["none"] } }),
    model(),
  ];
  expect(rows.map((row) => translate(row)?.id)).toEqual([undefined, undefined, undefined, undefined, undefined, undefined, "claude-opus-5-5"]);
  expect(eurouter.sourceNotices(rows)).toEqual([
    "EUrouter models without a lab entry: x",
    "EUrouter models without an API this catalog covers: ocr",
    "EUrouter models without published reasoning levels: no-levels, no-switch, silent, unsendable",
  ]);
  expect(eurouter.missingModelID(rows[2]!)).toBe("no-levels");
});

test("reasoning is a toggle when only none is published, and has no control when the model always thinks", () => {
  const capabilities = (overrides: Partial<EUrouterModel>) => (sync(overrides)!.v2 as any).capabilities.reasoning;
  expect(capabilities({ reasoning: { mandatory: false, supported_efforts: ["none"] } })).toEqual({ supported: true, toggle: true });
  expect(capabilities({ supported_parameters: ["tools"], reasoning: { mandatory: true, supported_efforts: [] } })).toEqual({ supported: true });
  expect(capabilities({ reasoning: { mandatory: true, supported_efforts: [] } })).toEqual({ supported: true });
});

test("EUR prices convert at the fixed rate, discounts apply, and long prompts keep their tier", () => {
  const cost = (sync({
    pricing: {
      currency: "EUR", discount: 0.5, prompt: "0.000002", completion: "0.000004",
      overrides: [{ min_prompt_tokens: 200_000, prompt: "0.000004", completion: "0.000008" }],
    },
  })!.v2 as any).cost;
  expect(cost.text.input).toEqual({ price: EUR_TO_USD, overrides: [{ when: { context: { gt: 200_000 } }, price: 2 * EUR_TO_USD }] });
  expect(cost.text.output).toEqual({ price: 2 * EUR_TO_USD, overrides: [{ when: { context: { gt: 200_000 } }, price: 4 * EUR_TO_USD }] });
});

test("limits never exceed the lab's, and modalities list both sides when one differs", () => {
  const v2 = sync({
    context_length: 2_000_000,
    top_provider: { max_completion_tokens: 64_000 },
    architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
  })!.v2 as any;
  expect(v2.limit).toEqual({ output: 64_000 });
  expect(v2.modalities.input).toContain("image/png");
  expect(v2.modalities.input).not.toContain("application/pdf");
  expect(v2.modalities.output).toEqual(["text"]);
});

test("models that share a lab entry keep their own name", () => {
  const rows = eurouter.parseModels(response(
    model({ id: "glm-5.2", canonical_slug: "zhipu/glm-5.2", name: "GLM-5.2" }),
    model({ id: "glm-5.2-honey", canonical_slug: "zhipu/glm-5.2-honey", hugging_face_id: "zai-org/GLM-5.2", name: "GLM 5.2 Honey" }),
  ));
  const [plain, honey] = rows.map((row) => translate(row)!.v2 as any);
  expect(plain.name).toBeUndefined();
  expect(honey).toMatchObject({ base_model: "zhipuai/glm-5.2", name: "GLM 5.2 Honey", description: "A model." });
});

test("speech, transcription and embedding models use their own API and unit prices", () => {
  const speech = sync({
    id: "kokoro-82m", canonical_slug: "hexgrad/kokoro-82m", context_length: null,
    architecture: { input_modalities: ["text"], output_modalities: ["audio"] },
    supported_api_endpoints: ["audio.speech"], pricing: { currency: "USD", prompt: "0", completion: "0", audio_char: "0.000001" },
  })!.v2 as any;
  expect(speech.api).toEqual({ speech: { sdk: { aisdk: "@ai-sdk/openai", opencodeai: "@opencode/ai/providers/openai-compatible/speech" } } });
  expect(speech.cost).toEqual({ text: { input: { unit: "character", price: 1 } } });

  const embedding = sync({
    id: "bge-m3", canonical_slug: "baai/bge-m3", context_length: 8192,
    architecture: { input_modalities: ["text"], output_modalities: ["embedding"] },
    supported_api_endpoints: ["embeddings"], pricing: { currency: "USD", prompt: "0.00000002", completion: "0.00000002" },
  })!.v2 as any;
  expect(embedding.cost).toEqual({ text: { input: { price: 0.02 } } });
});

test("a chat model that also bills audio keeps its token prices", () => {
  const cost = (sync({ pricing: { currency: "USD", prompt: "0.0000001", completion: "0.0000003", audio: "0.00005" } })!.v2 as any).cost;
  expect(cost).toEqual({
    text: { input: { price: 0.1 }, output: { price: 0.3 } },
    audio: { input: { unit: "second", price: 0.00005 } },
  });
});

test("an image model without a tariff table uses its price per output image", () => {
  const image = sync({
    id: "black-forest-labs/flux.1-schnell", canonical_slug: "black-forest-labs/flux.1-schnell", hugging_face_id: "black-forest-labs/FLUX.1-schnell", context_length: null,
    architecture: { input_modalities: ["text"], output_modalities: ["image"] },
    supported_api_endpoints: ["images.generations"], pricing: { currency: "USD", prompt: "0", completion: "0", image_output: "0.0005" },
  })!.v2 as any;
  expect(image.cost).toEqual({ image: { output: { unit: "image", price: 0.0005 } } });
});

test("a price per request is reported and written in the file header, because no cost field can hold it", () => {
  const row = model({ pricing: { currency: "EUR", prompt: "0", completion: "0", request: "0.02" } });
  const synced = translate(row)!;
  expect((synced.v2 as any).cost).toBeUndefined();
  expect(synced.header).toContain("0.02 EUR per request");
  expect(eurouter.sourceNotices([row])).toEqual(["EUrouter models priced per request, listed without a cost: claude-opus-5-5"]);
});

test("a model with cache prices lists its cache kind: markers on Claude, automatic elsewhere", () => {
  const cache = (overrides: Partial<EUrouterModel>) => (sync(overrides)!.v2 as any).capabilities.cache;
  const pricing = { currency: "USD" as const, prompt: "0.000001", completion: "0.000002" };
  expect(cache({})).toEqual({ explicit: { ttl: ["5m"], max_breakpoints: 4 } });
  const glm = { id: "glm-5.2", canonical_slug: "zhipu/glm-5.2" };
  expect(cache({ ...glm, pricing: { ...pricing, input_cache_read: "0.0000001" } })).toEqual({ implicit: true });
  expect(cache({ ...glm, pricing })).toBeUndefined();
});

test("a sync keeps what the catalog doesn't state and replaces what it does", () => {
  const v2 = sync({}, {
    schema: 2,
    base_model: "anthropic/claude-opus-5-5",
    status: "beta",
    experimental: { modes: { fast: { body: { speed: "fast" } } } },
    modalities: { input: ["text"], output: ["text"] },
    limit: { context: 1 },
    capabilities: {
      cache: { explicit: { ttl: ["5m", "1h"] } },
      service_tier: ["fast"],
      system_updates: true,
      structured_output: true,
      tools: { supported: false, strict: true },
      reasoning: { supported: true, effort: ["max"] },
    },
    api: { messages: { capabilities: { effort_updates: true } }, embeddings: {} },
    cost: { text: { input: { price: 99 } }, multipliers: [{ when: { service_tier: { equals: "fast" } }, factor: 2 }] },
  })!.v2 as any;
  expect(v2.status).toBe("beta");
  expect(v2.experimental).toEqual({ modes: { fast: { body: { speed: "fast" } } } });
  expect(v2.modalities).toBeUndefined();
  expect(v2.limit).toBeUndefined();
  expect(v2.capabilities).toEqual({
    cache: { explicit: { ttl: ["5m", "1h"] } },
    service_tier: ["fast"],
    system_updates: true,
    tools: { strict: true },
    reasoning: { supported: true, effort: ["none", "low", "high"] },
  });
  expect(Object.keys(v2.api)).toEqual(["chat-completions", "responses", "messages"]);
  expect(v2.api.messages.capabilities).toEqual({ effort_updates: true });
  expect(v2.cost.text.input.price).toBe(5);
  expect(v2.cost.multipliers).toHaveLength(1);
});

test("a sync keeps a file's own lab entry", () => {
  expect((sync({}, { base_model: "anthropic/claude-opus-5" })!.v2 as any).base_model).toBe("anthropic/claude-opus-5");
});

test("a synced file translates to itself on the next run", () => {
  const first = sync()!.v2;
  expect(sync({}, first)!.v2).toEqual(first);
});

test("levels that can't be stated, or that no parameter sends, skip the model and are reported", () => {
  const rows = [
    model({ id: "new-level", reasoning: { mandatory: false, supported_efforts: ["low", "ultra"] } }),
    model({ id: "no-parameter", supported_parameters: ["tools"], reasoning: { mandatory: false, supported_efforts: ["low", "high"] } }),
    model({ id: "off-only", supported_parameters: ["tools"], reasoning: { mandatory: false, supported_efforts: ["none"] } }),
  ];
  expect(rows.map((row) => translate(row)?.id)).toEqual([undefined, undefined, undefined]);
  expect(eurouter.sourceNotices(rows)).toEqual([
    "EUrouter models without published reasoning levels: no-parameter, off-only",
    "EUrouter models without reasoning levels this catalog can state: new-level",
  ]);
});

test("an image tariff that varies by size is reported and written in the file header", () => {
  const row = model({
    id: "black-forest-labs/flux.1-schnell", canonical_slug: "black-forest-labs/flux.1-schnell", hugging_face_id: "black-forest-labs/FLUX.1-schnell", context_length: null,
    architecture: { input_modalities: ["text"], output_modalities: ["image"] }, supported_api_endpoints: ["images.generations"],
    pricing: { currency: "USD", usage_prices: [{ unit: "image", tiers: [{ price: "0.01" }] }, { unit: "image", tiers: [{ price: "0.02" }] }] },
  });
  const synced = translate(row)!;
  expect((synced.v2 as any).cost).toBeUndefined();
  expect(synced.header).toContain("Price: varies by image size or quality");
  expect(eurouter.sourceNotices([row])).toEqual(["EUrouter image models with several prices, listed without a cost: black-forest-labs/flux.1-schnell"]);
});

test("a decision model turns off the sampling settings its lab lists", () => {
  const clef: Partial<EUrouterModel> = {
    id: "clef-2", canonical_slug: "cloudflare/clef-2", architecture: { input_modalities: ["text"], output_modalities: ["decision"] },
    supported_parameters: [], supported_api_endpoints: ["decisions"], reasoning: undefined, pricing: { currency: "USD", prompt: "0.00000024", completion: "0" },
  };
  const v2 = sync(clef)!.v2 as any;
  expect(v2.capabilities).toMatchObject({ temperature: false, top_p: false, top_k: false });
  expect((sync()!.v2 as any).capabilities.temperature).toBeUndefined();
  expect(JSON.stringify(sync(clef, v2)!.v2)).toBe(JSON.stringify(v2));
});

test("a cache kind the sync wrote goes when the cache price goes, and authored details stay", () => {
  const cache = (authored: unknown) => (sync(
    { pricing: { currency: "USD", prompt: "0.000005", completion: "0.000025" } },
    { base_model: "anthropic/claude-opus-5-5", capabilities: { cache: authored } },
  )!.v2 as any).capabilities.cache;
  expect(cache({ implicit: true })).toBeUndefined();
  expect(cache({ explicit: { ttl: ["5m"], max_breakpoints: 4 } })).toBeUndefined();
  expect(cache({ explicit: { ttl: ["5m"], max_breakpoints: 4, min_tokens: 512 } })).toEqual({ explicit: { ttl: ["5m"], max_breakpoints: 4, min_tokens: 512 } });
  expect(cache(false)).toBe(false);
});

test("an exchange rate over 90 days old is reported while models are priced in EUR", () => {
  const eur = model({ pricing: { currency: "EUR", prompt: "0.000002", completion: "0.000004" } });
  try {
    setSystemTime(new Date("2027-03-28T00:00:00Z"));
    expect(eurouter.sourceNotices([eur])).toEqual([]);
    setSystemTime(new Date("2027-03-29T00:00:00Z"));
    expect(eurouter.sourceNotices([eur])).toEqual(["EUrouter's EUR prices use the ECB rate of 2026-12-28, over 90 days old: update EUR_TO_USD"]);
    expect(eurouter.sourceNotices([model()])).toEqual([]);
  } finally {
    setSystemTime(new Date("2026-12-29T00:00:00Z"));
  }
});

test("an input the catalog lists and the lab lacks is stated", () => {
  const v2 = sync({
    id: "codestral", canonical_slug: "mistral/codestral", supported_parameters: ["tools"], reasoning: undefined,
    architecture: { input_modalities: ["text", "file"], output_modalities: ["text"] },
  })!.v2 as any;
  expect(v2.modalities).toEqual({ input: ["text", "application/pdf"], output: ["text"] });
});

test("GPT-5 and later say in their header why they list no custom tool formats", () => {
  const header = (id: string) => sync({ id, canonical_slug: `openai/${id}` })!.header;
  expect(header("gpt-5.4")).toContain("Custom tools: not supported");
  expect(header("gpt-4.1")).not.toContain("Custom tools");
});

test("a retirement date deprecates a model, and clearing it lifts that but keeps other statuses", () => {
  const status = (expiration_date: string | null | undefined, authored?: string) =>
    (sync({ expiration_date } as Partial<EUrouterModel>, authored === undefined ? undefined : { base_model: "anthropic/claude-opus-5-5", status: authored })!.v2 as any).status;
  expect(status("2027-01-04")).toBe("deprecated");
  expect(status("2027-01-04", "beta")).toBe("deprecated");
  expect(status(null, "deprecated")).toBeUndefined();
  expect(status(null, "beta")).toBe("beta");
  expect(status(undefined, "deprecated")).toBe("deprecated");
  expect(sync({ expiration_date: "2027-01-04" } as Partial<EUrouterModel>)!.header).toContain("lists expiration_date 2027-01-04");
  expect(sync()!.header).not.toContain("expiration_date");
});

test("a name and description the sync no longer writes leave the file", () => {
  const v2 = sync({}, { base_model: "anthropic/claude-opus-5-5", name: "Old Name", description: "Old text.", status: "beta" })!.v2 as any;
  expect(v2.name).toBeUndefined();
  expect(v2.description).toBeUndefined();
  expect(v2.status).toBe("beta");
});

test("the header of a switch-only model says how to turn thinking on, because the default differs per host", () => {
  const header = sync({ reasoning: { mandatory: false, supported_efforts: ["none"] } })!.header!;
  expect(header).toContain('Toggle: reasoning_effort = "none" turns thinking off, "high" turns it on.');
  expect(header).not.toContain("otherwise");
});

test("a switch checked on every host carries the date, and names a host where it differs", () => {
  const header = (id: string) => sync({ id, reasoning: { mandatory: false, supported_efforts: ["none"] } })!.header!;
  expect(header("glm-4.7")).toContain('"high" turns it on (both sent live to every host, 2026-12-29).');
  expect(header("gemma-4")).toContain('2026-12-29; Infercom rejects "none" and thinks only when asked).');
  expect(header("brand-new")).toContain('"high" turns it on.');
});

test("a document lab entry served as a chat model gets the host's limits and sampling", () => {
  const v2 = sync({
    id: "zhipu/glm-ocr", canonical_slug: "zhipu/glm-ocr", hugging_face_id: "zai-org/GLM-OCR", context_length: 8192,
    top_provider: { max_completion_tokens: null }, supported_parameters: ["temperature", "top_p"], reasoning: undefined,
    architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
  } as Partial<EUrouterModel>)!.v2 as any;
  expect(v2.limit).toEqual({ context: 8192, output: 8192 });
  expect(v2.base_model_omit).toEqual(["limit.image", "limit.pdf"]);
  expect(v2.v2_only).toBe(false);
  expect(v2.capabilities).toMatchObject({ temperature: true, top_p: true });
});

test("a decision model states that its answers are free, so its input price is published", () => {
  const cost = (sync({
    id: "clef-2", canonical_slug: "cloudflare/clef-2", architecture: { input_modalities: ["text"], output_modalities: ["decision"] },
    supported_parameters: [], supported_api_endpoints: ["decisions"], reasoning: undefined, pricing: { currency: "USD", prompt: "0.00000024", completion: "0" },
  } as Partial<EUrouterModel>)!.v2 as any).cost;
  expect(cost.text.output).toEqual({ price: 0 });
});

test("an authored base_model_omit and v2_only stay in the file", () => {
  const row = model();
  const file = { ...(translate(row)!.v2 as object), base_model_omit: ["limit.pdf"], v2_only: false };
  const v2 = eurouter.translateModel(row, { v2: () => file } as any)!.v2 as any;
  expect(v2.base_model_omit).toContain("limit.pdf");
  expect(v2.v2_only).toBe(false);
});

test("a model its host already reroutes says so, and carries no switch test", () => {
  const header = (id: string) => sync({ id, reasoning: { mandatory: false, supported_efforts: ["none"] } })!.header!;
  const retired = (id: string) => sync({ id, expiration_date: "2027-01-04", reasoning: { mandatory: false, supported_efforts: ["none"] } })!.header!;
  expect(retired("glm-5.1")).toContain("Retired: Tensorix");
  expect(retired("glm-5.1")).toContain("(both sent live to the newer model that answers now, 2026-12-29)");
  expect(retired("minimax-m2.5")).toContain("Retired: GreenPT answers this ID with minimax-m3");
  expect(header("minimax-m2.5")).not.toContain("Retired:");
  expect(retired("glm-5.2-honey")).toContain("Retired: GreenPT");
  expect(retired("glm-5.2")).toContain("Retired: Tensorix and GreenPT");
  expect(header("glm-5.1")).not.toContain("Retired:");
});

test("max is published for the Responses API only on the GPT models that take it there", () => {
  const efforts = ["none", "low", "medium", "high", "xhigh"];
  const gpt = { id: "gpt-6-sol", canonical_slug: "openai/gpt-6-sol", reasoning: { mandatory: false, supported_efforts: efforts } };
  const v2 = sync(gpt)!.v2 as any;
  expect(v2.capabilities.reasoning.effort).toEqual(efforts);
  expect(v2.api.responses.capabilities.reasoning).toEqual({ supported: true, effort: [...efforts, "max"] });
  expect(v2.api["chat-completions"].capabilities).toBeUndefined();
  const authored = { ...v2, api: { ...v2.api, responses: { ...v2.api.responses, capabilities: { ...v2.api.responses.capabilities, effort_updates: true } } } };
  expect((sync(gpt, authored)!.v2 as any).api.responses.capabilities).toEqual({ reasoning: { supported: true, effort: [...efforts, "max"] }, effort_updates: true });
  const everywhere = { ...gpt, reasoning: { mandatory: false, supported_efforts: [...efforts, "max"] } };
  expect((sync(everywhere, authored)!.v2 as any).api.responses.capabilities).toEqual({ effort_updates: true });
  expect((sync(everywhere, v2)!.v2 as any).api.responses.capabilities).toBeUndefined();
  expect((sync({ ...gpt, id: "gpt-5.4", canonical_slug: "openai/gpt-5.4" })!.v2 as any).api.responses.capabilities).toBeUndefined();
});

test("sampling follows the catalog when a parameter goes", () => {
  const kimi = { id: "kimi-k3", canonical_slug: "moonshotai/kimi-k3", reasoning: { mandatory: false, supported_efforts: ["none", "high"] } };
  const first = sync({ ...kimi, supported_parameters: ["temperature", "top_p", "reasoning_effort"] })!.v2 as any;
  expect(first.capabilities).toMatchObject({ temperature: true, top_p: true });
  const next = sync({ ...kimi, supported_parameters: ["reasoning_effort"] }, first)!.v2 as any;
  expect(next.capabilities.temperature).toBeUndefined();
  expect(next.capabilities.top_p).toBeUndefined();
});

test("a host that answers with another model is named only while the catalog lists it", () => {
  const header = (...slugs: string[]) => sync({ id: "kimi-k3", providers: slugs.map((slug) => ({ slug })) } as Partial<EUrouterModel>)!.header!;
  expect(header("nebul", "greenpt")).toContain("GreenPT is still listed");
  expect(header("nebul")).not.toContain("GreenPT");
});

test("a model that syncs through its file's own base_model is not reported as skipped", () => {
  const row = model({ canonical_slug: "acme/unknown", hugging_face_id: "" });
  expect(translate(row, { base_model: "anthropic/claude-opus-5-5" })?.id).toBe("claude-opus-5-5");
  expect(eurouter.sourceNotices([row])).toEqual([]);
});
