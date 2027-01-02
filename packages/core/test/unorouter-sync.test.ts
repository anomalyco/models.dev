import { expect, test } from "bun:test";

import { syncProviderMatrix } from "../src/sync/index.js";
import { MissingReasoningOptionsError } from "../src/sync/missing-reasoning-options.js";
import {
  CatalogResponse,
  fetchUnoRouterModels,
  isChatModel,
  PricingResponse,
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
    enable_groups: ["standard"],
    tags: "Text,Tools",
    metadata: chat,
    online: true,
    ...overrides,
  };
}

// Groups as the host lists them: a price multiplier per group.
const groupRatio = { standard: 1, cheap: 0.25, free: 0 };

const filler = Array.from({ length: 20 }, (_, index) => row({ model_name: `filler-${index}` }));

/** Both endpoints as the host serves them, with 20 filler rows so the truncation guards pass. */
function parse(rows: Array<Record<string, unknown>>, context: Record<string, number> = {}) {
  const all = [...rows, ...filler];
  return unorouter.parseModels({
    catalog: { data: all.map((item) => ({ id: item.model_name, context_length: context[item.model_name as string] })) },
    pricing: { data: all, group_ratio: groupRatio },
  }).filter((model) => !model.model_name.startsWith("filler-"));
}

function model(overrides: Record<string, unknown> = {}, context?: number): UnoRouterModel {
  const [parsed] = parse([row(overrides)], context === undefined ? {} : { [(overrides.model_name as string) ?? "deepseek-v3-0324"]: context });
  if (parsed === undefined) throw new Error("expected a parsed model");
  return parsed;
}

const none = { existing: () => undefined, authored: () => undefined };
const filed = (existing: Record<string, unknown> = { base_model: "deepseek/deepseek-v3-0324" }) =>
  ({ existing: () => existing, authored: () => existing }) as never;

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
  expect(() => PricingResponse.parse({ group_ratio: groupRatio, data: filler.slice(0, 5) })).toThrow("truncated pricing list");
  expect(() => PricingResponse.parse({ group_ratio: groupRatio, data: [...filler, filler[0]] })).toThrow("duplicate pricing rows");
  expect(() => PricingResponse.parse({ group_ratio: groupRatio, data: [...filler.slice(1), row({ model_ratio: "1" })] })).toThrow();
  expect(() => PricingResponse.parse({ data: filler })).toThrow();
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

test("a malformed free or offline row is dropped before its metadata is read", () => {
  for (const metadata of ["{not json", "{}", null]) {
    expect(parse([row(), row({ model_name: "gpt-4.1:free", model_ratio: 0, metadata })]).map((item) => item.model_name)).toEqual(["deepseek-v3-0324"]);
    expect(parse([row({ model_name: "gpt-4.1", model_ratio: 0, metadata })])).toEqual([]);
    expect(parse([row({ online: false, metadata })])).toEqual([]);
  }
});

test("models without a file are not created and only reported in the notices", () => {
  expect(unorouter.skipCreates).toBe(true);
  expect(unorouter.trackMissingModels).toBe(false);
  const added = model({ model_name: "gpt-6.2-sol" });
  expect(unorouter.translateModel(added, none)).toBeUndefined();
  expect(unorouter.sourceID!(added)).toBe("gpt-6.2-sol");
  expect(unorouter.skippedNotice!(["gpt-6.2-sol"])).toEqual([
    "UnoRouter models without a file (add by hand with researched controls): gpt-6.2-sol",
  ]);
  expect(unorouter.skippedNotice!([])).toEqual([]);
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

test("a model is priced from the ratios, with implicit cache and a smaller context", () => {
  const translated = unorouter.translateModel(model({ create_cache_ratio: 1.25 }, 128_000), filed());
  if (translated === undefined || !("model" in translated)) throw new Error("expected a synced model");
  expect(translated.model).toMatchObject({
    base_model: "deepseek/deepseek-v3-0324",
    cost: { input: 0.24, output: 0.9, cache_read: 0.135, cache_write: 0.3 },
    limit: { context: 128_000 },
  });
  const cache = translated.v2Set?.["capabilities.cache"] as (current: unknown) => unknown;
  expect(cache(undefined)).toEqual({ implicit: true });
  expect(cache({ explicit: true })).toEqual({ explicit: true });
});

test("prices follow the cheapest priced group, at 3 significant digits", () => {
  const cost = (overrides: Record<string, unknown>) => {
    const translated = unorouter.translateModel(model(overrides), filed());
    if (translated === undefined || !("model" in translated)) throw new Error("expected a synced model");
    return (translated.model as { cost?: unknown }).cost;
  };
  expect(cost({ enable_groups: ["standard", "cheap", "free", "unlisted"], create_cache_ratio: 1.25 })).toEqual({
    input: 0.06,
    output: 0.225,
    cache_read: 0.0338,
    cache_write: 0.075,
  });
  expect(cost({ model_ratio: 0.61728, completion_ratio: 1, cache_ratio: 0 })).toEqual({ input: 1.23, output: 1.23 });
  expect(cost({ model_ratio: 0.61739, completion_ratio: 1, cache_ratio: 0 })).toEqual({ input: 1.23, output: 1.23 });
});

test("a row without a priced group keeps its authored file and is listed", () => {
  for (const enable_groups of [[], null, ["free"], ["unlisted"]]) {
    const unpriced = model({ enable_groups });
    expect(unorouter.translateModel(unpriced, filed())).toBeUndefined();
    expect(unorouter.sourceID!(unpriced)).toBeUndefined();
    expect(unorouter.sourceNotices!([unpriced])).toEqual([
      "UnoRouter models without a priced group, files left as authored: deepseek-v3-0324",
    ]);
  }
  expect(unorouter.sourceNotices!([model()])).toEqual([]);
});

test("a cache ratio of 0 quotes no cache price and drops the sync's own cache kind", () => {
  const translated = unorouter.translateModel(model({ cache_ratio: 0 }), filed());
  if (translated === undefined || !("model" in translated)) throw new Error("expected a synced model");
  const cost = (translated.model as { cost?: { cache_read?: number; cache_write?: number } }).cost;
  expect(cost?.cache_read).toBeUndefined();
  expect(cost?.cache_write).toBeUndefined();
  const cache = translated.v2Set?.["capabilities.cache"] as (current: unknown) => unknown;
  expect(cache({ implicit: true })).toBeUndefined();
  expect(cache({ explicit: true })).toEqual({ explicit: true });
  // A cache write price alone still marks the model as caching.
  const writeOnly = unorouter.translateModel(model({ cache_ratio: 0, create_cache_ratio: 1.25 }), filed());
  if (writeOnly === undefined || !("model" in writeOnly)) throw new Error("expected a synced model");
  expect((writeOnly.v2Set?.["capabilities.cache"] as (current: unknown) => unknown)(undefined)).toEqual({ implicit: true });
});

test("the Deprecated tag sets the status and its removal clears it", () => {
  const tagged = unorouter.translateModel(model({ tags: "Text,Deprecated" }), filed());
  if (tagged === undefined || !("model" in tagged)) throw new Error("expected a synced model");
  expect((tagged.model as { status?: string }).status).toBe("deprecated");
  const existing = { base_model: "deepseek/deepseek-v3-0324", status: "deprecated" as const };
  const cleared = unorouter.translateModel(model(), { existing: () => existing, authored: () => existing } as never);
  if (cleared === undefined || !("model" in cleared)) throw new Error("expected a synced model");
  expect((cleared.model as { status?: string }).status).toBeUndefined();
});

test("a reasoning model without researched controls waits for them", () => {
  const gpt = model({ model_name: "gpt-5.5", model_ratio: 2.5, completion_ratio: 6 });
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

test("an authored supported = false is kept over the lab's reasoning, and the file still syncs", () => {
  const existing = { base_model: "openai/gpt-5.5", reasoning: false, cost: { input: 1, output: 2 } };
  const translated = unorouter.translateModel(model({ model_name: "gpt-5.5", model_ratio: 2.5, completion_ratio: 6 }), {
    existing: () => existing,
    authored: () => existing,
    v2: () => ({ schema: 2, capabilities: { reasoning: { supported: false } } }),
    header: () => undefined,
  } as never);
  if (translated === undefined || !("model" in translated)) throw new Error("expected a synced model");
  expect(translated.model).toMatchObject({ base_model: "openai/gpt-5.5", reasoning: false, cost: { input: 5, output: 30 } });
  expect(translated.v2Set).not.toHaveProperty("capabilities.reasoning");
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
