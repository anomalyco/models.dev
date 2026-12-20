import { expect, test } from "bun:test";

import { syncProviderMatrix } from "../src/sync/index.js";
import { MissingReasoningOptionsError } from "../src/sync/missing-reasoning-options.js";
import {
  CatalogResponse,
  fetchUnoRouterModels,
  isChatModel,
  PricingResponse,
  unoRouterBaseModel,
  unorouter,
  type UnoRouterModel,
} from "../src/sync/providers/unorouter.js";

const chat = JSON.stringify({ inputModalities: ["text"], outputModalities: ["text"] });

function row(overrides: Record<string, unknown> = {}) {
  return {
    model_name: "deepseek-v3-0324",
    quota_type: 0,
    model_ratio: 0.12,
    completion_ratio: 3.75,
    cache_ratio: 0.5625,
    tags: "Text,Tools",
    metadata: chat,
    online: true,
    ...overrides,
  };
}

const filler = Array.from({ length: 20 }, (_, index) => row({ model_name: `filler-${index}` }));

/** Both endpoints as the host serves them, with 20 filler rows so the truncation guards pass. */
function parse(rows: Array<Record<string, unknown>>, context: Record<string, number> = {}) {
  const all = [...rows, ...filler];
  return unorouter.parseModels({
    catalog: { data: all.map((item) => ({ id: item.model_name, context_length: context[item.model_name as string] })) },
    pricing: { data: all },
  }).filter((model) => !model.model_name.startsWith("filler-"));
}

function model(overrides: Record<string, unknown> = {}, context?: number): UnoRouterModel {
  const [parsed] = parse([row(overrides)], context === undefined ? {} : { [(overrides.model_name as string) ?? "deepseek-v3-0324"]: context });
  if (parsed === undefined) throw new Error("expected a parsed model");
  return parsed;
}

const none = { existing: () => undefined, authored: () => undefined };

test("UnoRouter is registered for scheduled sync and reads both public endpoints without credentials", async () => {
  expect(syncProviderMatrix().include.some((entry) => entry.provider === unorouter.id)).toBe(true);
  const requests: Request[] = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    requests.push(new Request(input.toString(), init));
    return Response.json({ data: [] });
  }) as unknown as typeof fetch;
  await fetchUnoRouterModels(fetcher);
  expect(requests.map((request) => request.url).sort()).toEqual([
    "https://api.unorouter.com/api/pricing",
    "https://api.unorouter.com/v1/models",
  ]);
  expect(requests.every((request) => request.headers.get("authorization") === null)).toBe(true);

  const unavailable = (async () => new Response("Unavailable", { status: 503 })) as unknown as typeof fetch;
  expect(fetchUnoRouterModels(unavailable)).rejects.toThrow("503");
});

test("truncated, duplicate and malformed lists fail before any writes", () => {
  const ids = filler.map((item) => ({ id: item.model_name }));
  expect(() => CatalogResponse.parse({ data: ids.slice(0, 5) })).toThrow("truncated catalog");
  expect(() => CatalogResponse.parse({ data: [...ids, ids[0]] })).toThrow("duplicate model IDs");
  expect(() => PricingResponse.parse({ data: filler.slice(0, 5) })).toThrow("truncated pricing list");
  expect(() => PricingResponse.parse({ data: [...filler, filler[0]] })).toThrow("duplicate pricing rows");
  expect(() => PricingResponse.parse({ data: [...filler.slice(1), row({ model_ratio: "1" })] })).toThrow();
  // A served per-token row whose modalities can't be read fails the run rather than dropping its file.
  expect(() => parse([row({ metadata: "{}" })])).toThrow("unreadable metadata");
  expect(() => parse([row({ metadata: null })])).toThrow("unreadable metadata");
});

test("only paid text-output rows sync; free rows, offline rows and generators are left alone", () => {
  expect(parse([row()]).map((item) => item.model_name)).toEqual(["deepseek-v3-0324"]);
  expect(parse([row({ model_name: "gpt-4.1:free" })])).toEqual([]);
  expect(parse([row({ model_name: "gpt-4.1", model_ratio: 0 })])).toEqual([]);
  expect(parse([row({ online: false })])).toEqual([]);
  const image = model({ model_name: "flux-2", metadata: JSON.stringify({ inputModalities: ["text"], outputModalities: ["image"] }) });
  expect(isChatModel(image)).toBe(false);
  expect(unorouter.sourceID!(image)).toBeUndefined();
  expect(unorouter.translateModel(image, none)).toBeUndefined();
  const perRequest = model({ model_name: "gpt-image-2", quota_type: 1, metadata: null });
  expect(isChatModel(perRequest)).toBe(false);
});

test("bare IDs resolve to lab files; or- routes get no file", () => {
  expect(unoRouterBaseModel("deepseek-v3-0324")).toBe("deepseek/deepseek-v3-0324");
  expect(unoRouterBaseModel("claude-opus-5.5")).toBe("anthropic/claude-opus-5-5");
  const route = model({ model_name: "or-deepseek-v3-0324" });
  expect(unorouter.sourceID!(route)).toBeUndefined();
  expect(unorouter.translateModel(route, none)).toBeUndefined();
});

test("files missing from the lists are kept and reported", () => {
  expect(unorouter.deleteMissing).toBe(false);
  expect(unorouter.missingNotice!(["deepseek-v4-flash:free.toml"])).toEqual([
    "Kept, though absent from UnoRouter's lists or out of scope: deepseek-v4-flash:free.toml",
  ]);
  expect(unorouter.missingNotice!([])).toEqual([]);
});

test("a new model is priced from the ratios, with implicit cache and a smaller context", () => {
  const translated = unorouter.translateModel(model({ create_cache_ratio: 1.25 }, 128_000), none);
  if (translated === undefined || !("model" in translated)) throw new Error("expected a created model");
  expect(translated.model).toMatchObject({
    base_model: "deepseek/deepseek-v3-0324",
    cost: { input: 0.24, output: 0.9, cache_read: 0.135, cache_write: 0.3 },
    limit: { context: 128_000 },
  });
  expect(translated.header).toContain("bun models:sync unorouter");
  const cache = translated.v2Set?.["capabilities.cache"] as (current: unknown) => unknown;
  expect(cache(undefined)).toEqual({ implicit: true });
  expect(cache({ explicit: true })).toEqual({ explicit: true });
});

test("a cache ratio of 0 quotes no cache price and drops the sync's own cache kind", () => {
  const translated = unorouter.translateModel(model({ cache_ratio: 0 }), none);
  if (translated === undefined || !("model" in translated)) throw new Error("expected a created model");
  const cost = (translated.model as { cost?: { cache_read?: number; cache_write?: number } }).cost;
  expect(cost?.cache_read).toBeUndefined();
  expect(cost?.cache_write).toBeUndefined();
  const cache = translated.v2Set?.["capabilities.cache"] as (current: unknown) => unknown;
  expect(cache({ implicit: true })).toBeUndefined();
  expect(cache({ explicit: true })).toEqual({ explicit: true });
  // A cache write price alone still marks the model as caching.
  const writeOnly = unorouter.translateModel(model({ cache_ratio: 0, create_cache_ratio: 1.25 }), none);
  if (writeOnly === undefined || !("model" in writeOnly)) throw new Error("expected a created model");
  expect((writeOnly.v2Set?.["capabilities.cache"] as (current: unknown) => unknown)(undefined)).toEqual({ implicit: true });
});

test("the Deprecated tag sets the status and its removal clears it", () => {
  const tagged = unorouter.translateModel(model({ tags: "Text,Deprecated" }), none);
  if (tagged === undefined || !("model" in tagged)) throw new Error("expected a created model");
  expect((tagged.model as { status?: string }).status).toBe("deprecated");
  expect(tagged.header).toContain("# Deprecated:");
  const existing = { base_model: "deepseek/deepseek-v3-0324", status: "deprecated" as const };
  const cleared = unorouter.translateModel(model(), { existing: () => existing, authored: () => existing } as never);
  if (cleared === undefined || !("model" in cleared)) throw new Error("expected a synced model");
  expect((cleared.model as { status?: string }).status).toBeUndefined();
});

test("a reasoning model without researched controls waits for them", () => {
  const gpt = model({ model_name: "gpt-5.5", model_ratio: 2.5, completion_ratio: 6 });
  expect(() => unorouter.translateModel(gpt, none)).toThrow(MissingReasoningOptionsError);
  const existing = { base_model: "openai/gpt-5.5", reasoning: true };
  const bare = { schema: 2, capabilities: { reasoning: { supported: true } } };
  const context = (v2: unknown, header?: string) =>
    ({ existing: () => existing, authored: () => existing, v2: () => v2, header: () => header }) as never;
  expect(() => unorouter.translateModel(gpt, context(bare))).toThrow(MissingReasoningOptionsError);

  for (const researched of [
    context({ schema: 2, capabilities: { reasoning: { supported: true, effort: ["low", "high"] } } }),
    context(bare, "# Always on: no request field turns thinking off.\n"),
  ]) {
    const translated = unorouter.translateModel(gpt, researched);
    if (translated === undefined || !("model" in translated)) throw new Error("expected a synced model");
    expect(translated.model).toMatchObject({ cost: { input: 5, output: 30 } });
  }
});

test("an existing file keeps its curated fields; its prices follow the host", () => {
  const existing = {
    base_model: "deepseek/deepseek-v3-0324",
    name: "DeepSeek V3 0324 Turbo",
    limit: { output: 8_192 },
    reasoning: false,
    cost: { input: 1, output: 2, cache_write: 2.5 },
  };
  const modalities = { input: ["text", "image/png"], output: ["text"] };
  const translated = unorouter.translateModel(model(), {
    existing: () => ({ ...existing, modalities: { input: ["text", "image"], output: ["text"] } }),
    authored: () => existing,
    v2: () => ({ schema: 2, modalities }),
  } as never);
  if (translated === undefined || !("model" in translated)) throw new Error("expected a synced model");
  expect(translated.model).toMatchObject({
    name: "DeepSeek V3 0324 Turbo",
    limit: { output: 8_192 },
    cost: { input: 0.24, output: 0.9, cache_read: 0.135 },
  });
  // The host lists no cache write ratio for this row, so the file's old write price goes.
  expect((translated.model as { cost?: { cache_write?: number } }).cost?.cache_write).toBeUndefined();
  expect(translated.v2Set?.modalities).toEqual(modalities);
});
