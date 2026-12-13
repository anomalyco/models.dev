import { expect, test } from "bun:test";

import type { ExistingModel } from "../src/sync/index.js";
import { groups, providers } from "../src/sync/index.js";
import {
  catalogPrices,
  fetchIronlaneModels,
  type IronlaneCuration,
  type IronlaneModel,
  translateIronlaneModel,
} from "../src/sync/providers/ironlane.js";
import { modelMetadata } from "../src/sync/providers/openrouter.js";

const ID = "example/chat-model";

const routes: IronlaneCuration = {
  routes: { [ID]: "DigitalOcean" },
  skip: { "example/alias": "same lab model as example/chat-model" },
};

function catalogModel(overrides: Partial<IronlaneModel> = {}): IronlaneModel {
  return {
    apiModelId: ID,
    slug: "example-chat-model",
    contextWindow: 131_072,
    maxOutputTokens: 32_768,
    isFree: false,
    providers: [
      {
        name: "DigitalOcean",
        isPreferred: true,
        isFree: false,
        prices: [
          price("input", "text", "prompt", 50_000_000),
          price("input", "text", "cached_prompt", 15_000_000),
          price("output", "text", "completion", 160_000_000),
        ],
      },
      { name: "GMI", isPreferred: false, isFree: false, prices: [] },
    ],
    ...overrides,
  };
}

function price(scope: string, modality: string, type: string, priceMicroCents: number, unit = "token", unitScale = 1_000_000) {
  return { scope, modality, type, unit, unitScale, priceMicroCents, conditions: null };
}

// A standalone file (no base_model), so these assert the module's decisions rather than how
// factorBaseModel diffs against a lab file.
function authored(overrides: Record<string, unknown> = {}): ExistingModel {
  return {
    name: "Example Chat",
    reasoning: true,
    reasoning_options: [],
    tool_call: true,
    open_weights: true,
    release_date: "2026-01-01",
    last_updated: "2026-01-01",
    modalities: { input: ["text"], output: ["text"] },
    cost: { input: 0.5, output: 1.6, cache_read: 0.15 },
    limit: { context: 131_072, output: 32_768 },
    ...overrides,
  } as ExistingModel;
}

function v2Doc(overrides: Record<string, unknown> = {}) {
  return {
    schema: 2,
    capabilities: { reasoning: { supported: true }, cache: { implicit: true } },
    cost: { text: { input: { price: 0.5, cache: { read: 0.15 } }, output: { price: 1.6 } } },
    ...overrides,
  };
}

function context(model: ExistingModel | undefined, doc: Record<string, unknown> | undefined) {
  return {
    existing: (id: string) => (id === ID ? model : undefined),
    authored: (id: string) => (id === ID ? model : undefined),
    v2: (id: string) => (id === ID ? doc : undefined),
  };
}

function translated(model: IronlaneModel, existing = authored(), doc: Record<string, unknown> = v2Doc()) {
  const result = translateIronlaneModel(model, context(existing, doc), routes);
  if (result === undefined || !("model" in result)) throw new Error("expected a translated model");
  return result as { id: string; model: Record<string, unknown>; v2Set?: Record<string, unknown>; notices?: string[] };
}

test("is registered in the aggregators group", () => {
  expect(providers.ironlane).toBeDefined();
  expect(groups.aggregators).toContain("ironlane");
});

test("takes the default provider's prices, per 1M tokens", () => {
  const result = translated(catalogModel({
    providers: [{
      name: "DigitalOcean",
      isPreferred: true,
      prices: [
        price("input", "text", "prompt", 60_000_000),
        price("input", "text", "cached_prompt", 20_000_000),
        price("output", "text", "completion", 180_000_000),
      ],
    }],
  }));

  expect(result.model.cost).toMatchObject({ input: 0.6, output: 1.8, cache_read: 0.2 });
  expect(result.v2Set).toEqual({
    "cost.text.input.price": 0.6,
    "cost.text.input.cache.read": 0.2,
    "cost.text.output.price": 1.8,
  });
  expect(result.notices).toBeUndefined();
});

test("keeps hand-authored capabilities and reasoning controls", () => {
  const result = translated(catalogModel());

  expect(result.model).toMatchObject({ reasoning: true, reasoning_options: [], tool_call: true, modalities: { input: ["text"], output: ["text"] } });
});

test("a model whose default provider changed keeps its file unchanged, with a notice", () => {
  const existing = authored();
  const result = translated(catalogModel({
    providers: [
      { name: "DigitalOcean", isPreferred: false, prices: [] },
      { name: "GMI", isPreferred: true, prices: [price("input", "text", "prompt", 1), price("output", "text", "completion", 1)] },
    ],
  }), existing);

  expect(result.model).toBe(existing);
  expect(result.v2Set).toBeUndefined();
  expect(result.notices?.[0]).toContain("default provider changed from DigitalOcean to GMI");
});

test("a model with no curated route keeps its file unchanged, with a notice", () => {
  const existing = authored();
  const result = translateIronlaneModel(catalogModel(), context(existing, v2Doc()), { routes: {}, skip: {} });

  expect(result).toMatchObject({ model: existing, notices: [expect.stringContaining("no serving route")] });
});

test("a context-tier price keeps the file and its authored tiers unchanged, with a notice", () => {
  // The catalog's long-context rate: the same text prices again, from a prompt size up.
  const tier = { field: "prompt_tokens", gte: 128_001 };
  const over = { context: { gte: 128_001 } };
  const existing = authored();
  const doc = v2Doc({
    cost: {
      text: {
        input: { price: 0.5, cache: { read: 0.15 }, overrides: [{ when: over, price: 1, cache: { read: 0.3 } }] },
        output: { price: 1.6, overrides: [{ when: over, price: 3.2 }] },
      },
    },
  });
  const result = translated(catalogModel({
    providers: [{
      name: "DigitalOcean",
      isPreferred: true,
      isFree: false,
      prices: [
        // The base rate moved as well: written alone, it would sit beside stale tiers.
        price("input", "text", "prompt", 60_000_000),
        price("input", "text", "cached_prompt", 15_000_000),
        price("output", "text", "completion", 160_000_000),
        { ...price("input", "text", "prompt", 100_000_000), conditions: tier },
        { ...price("input", "text", "cached_prompt", 30_000_000), conditions: tier },
        { ...price("output", "text", "completion", 320_000_000), conditions: tier },
      ],
    }],
  }), existing, doc);

  expect(result.model).toBe(existing);
  expect(result.v2Set).toBeUndefined();
  expect(result.notices?.[0]).toContain("a conditional price");
});

test("a cached-input price appearing on a file with no cache keeps the file, with a notice", () => {
  const existing = authored({ cost: { input: 0.5, output: 1.6 } });
  const result = translated(
    catalogModel(),
    existing,
    v2Doc({ capabilities: { reasoning: { supported: true } }, cost: { text: { input: { price: 0.5 }, output: { price: 1.6 } } } }),
  );

  expect(result.model).toBe(existing);
  expect(result.notices?.[0]).toContain("priced fields changed");
});

test("a file that says cache = false publishes no cached-input price, whatever the catalog lists", () => {
  const result = translated(
    catalogModel(),
    authored({ cost: { input: 0.5, output: 1.6 } }),
    v2Doc({ capabilities: { reasoning: { supported: true }, cache: false }, cost: { text: { input: { price: 0.5 }, output: { price: 1.6 } } } }),
  );

  expect(result.notices).toBeUndefined();
  expect(result.v2Set).toEqual({ "cost.text.input.price": 0.5, "cost.text.output.price": 1.6 });
  expect((result.model.cost as Record<string, unknown>).cache_read).toBeUndefined();
});

test("a zero price without the catalog's free flags keeps the file", () => {
  const existing = authored();
  const result = translated(catalogModel({
    providers: [{
      name: "DigitalOcean",
      isPreferred: true,
      prices: [price("input", "text", "prompt", 0), price("input", "text", "cached_prompt", 0), price("output", "text", "completion", 0)],
    }],
  }), existing);

  expect(result.model).toBe(existing);
  expect(result.notices?.[0]).toContain("without marking it free");
});

test("a zero price with the free flags is published", () => {
  const result = translated(catalogModel({
    isFree: true,
    providers: [{
      name: "DigitalOcean",
      isPreferred: true,
      isFree: true,
      prices: [price("input", "text", "prompt", 0), price("input", "text", "cached_prompt", 0), price("output", "text", "completion", 0)],
    }],
  }));

  expect(result.model.cost).toMatchObject({ input: 0, output: 0, cache_read: 0 });
});

test("limits only go down: a lower catalog value applies, a higher one doesn't", () => {
  const lower = translated(catalogModel({ contextWindow: 65_536, maxOutputTokens: 8_192 }));
  const higher = translated(catalogModel({ contextWindow: 1_000_000, maxOutputTokens: 1_000_000 }));

  expect(lower.model.limit).toEqual({ context: 65_536, output: 8_192 });
  expect(higher.model.limit).toEqual({ context: 131_072, output: 32_768 });
});

// A base_model file whose exact input list (the serving host's) reads as the lab's in the v1
// view: only cost and limits may be written, so the list must survive as authored.
test("a base_model file keeps its authored overrides; only cost and limits are written", () => {
  const base = "alibaba/qwen3.5-9b";
  const lab = modelMetadata(base).limit as { context: number; output: number };
  const own = {
    base_model: base,
    modalities: { input: ["text", "image/jpeg", "image/png", "image/gif", "image/webp", "video/mp4"], output: ["text"] },
    reasoning: true,
    cost: { input: 0.5, output: 1.6, cache_read: 0.15 },
  } as unknown as ExistingModel;
  const resolved = { ...own, limit: { ...lab } } as unknown as ExistingModel;
  const result = translateIronlaneModel(
    catalogModel({ contextWindow: lab.context * 2, maxOutputTokens: lab.output * 2 }),
    {
      existing: () => resolved,
      authored: () => own,
      v2: () => v2Doc(),
    },
    routes,
  ) as { model: Record<string, unknown> };

  expect(result.model.modalities).toEqual(own.modalities);
  expect(result.model.base_model).toBe(base);
  expect(result.model.limit).toBeUndefined();
});

test("a base_model file writes a lowered limit against the lab's", () => {
  const base = "alibaba/qwen3.5-9b";
  const lab = modelMetadata(base).limit as { context: number; output: number };
  const own = { base_model: base, reasoning: true, cost: { input: 0.5, output: 1.6, cache_read: 0.15 } } as unknown as ExistingModel;
  const result = translateIronlaneModel(
    catalogModel({ contextWindow: 32_768, maxOutputTokens: lab.output * 2 }),
    { existing: () => ({ ...own, limit: { ...lab } }) as unknown as ExistingModel, authored: () => own, v2: () => v2Doc() },
    routes,
  ) as { model: Record<string, unknown> };

  // Output equals the lab's, so it is inherited; the runner caps it at the context.
  expect(result.model.limit).toEqual({ context: 32_768 });
});

test("media prices with no v1 form are set on the v2 file", () => {
  const existing = authored({ cost: undefined, limit: undefined });
  const result = translated(
    catalogModel({ providers: [{ name: "DigitalOcean", isPreferred: true, prices: [price("input", "audio", "prompt", 1_000_000, "second", 60)] }] }),
    existing,
    { schema: 2, v2_only: true, cost: { audio: { input: { unit: "minute", price: 0.006 } } } },
  );

  expect(result.model).toBe(existing);
  expect(result.v2Set).toEqual({ "cost.audio.input.price": 0.01 });
});

test("a skipped or unknown id is not translated, so the runner reports it", () => {
  expect(translateIronlaneModel(catalogModel({ apiModelId: "example/alias" }), context(undefined, undefined), routes)).toBeUndefined();
  expect(translateIronlaneModel(catalogModel({ apiModelId: "example/new" }), context(undefined, undefined), routes)).toBeUndefined();
});

test("an unmapped or conditional catalog price is refused", () => {
  expect(catalogPrices([price("input", "video", "prompt", 1, "second", 1)])).toContain("unmapped");
  expect(catalogPrices([{ ...price("input", "text", "prompt", 1), conditions: { tier: "batch" } }])).toContain("conditional");
});

function fakeCatalog(pages: { slug: string }[][], total: number) {
  return (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/models") {
      const index = Number(url.searchParams.get("cursor") ?? "0");
      const headers = new Headers({ "x-total-count": String(total) });
      if (index + 1 < pages.length) headers.set("x-next-cursor", String(index + 1));
      return new Response(JSON.stringify(pages[index]), { headers });
    }
    return new Response(JSON.stringify({ slug: url.pathname.split("/").pop() }));
  }) as typeof fetch;
}

const slugs = (count: number, from = 0) => Array.from({ length: count }, (_, i) => ({ slug: `m-${from + i}` }));

test("fetches every page and each model's own page", async () => {
  const models = await fetchIronlaneModels(fakeCatalog([slugs(100), slugs(50, 100)], 150));

  expect(models).toHaveLength(150);
  expect(models[149]).toEqual({ slug: "m-149" });
});

test("a listing that disagrees with X-Total-Count fails before any write", async () => {
  await expect(fetchIronlaneModels(fakeCatalog([slugs(100)], 150))).rejects.toThrow("X-Total-Count");
});

test("a listing too short to tell from a truncated response fails before any write", async () => {
  await expect(fetchIronlaneModels(fakeCatalog([slugs(20)], 20))).rejects.toThrow("truncated");
});

/** fakeCatalog, with the first `failures` requests for one model's page answered `status`. */
function flakyModelPage(slug: string, status: number, failures: number) {
  const catalog = fakeCatalog([slugs(100)], 100);
  const calls = { count: 0 };
  const fetcher = (async (input: string | URL | Request) => {
    if (new URL(String(input)).pathname === `/api/models/${slug}`) {
      calls.count += 1;
      if (calls.count <= failures) return new Response("busy", { status, headers: { "retry-after": "2" } });
    }
    return catalog(input);
  }) as typeof fetch;
  return { fetcher, calls };
}

test("a model page answering 503 twice is fetched on the third try, after the Retry-After waits", async () => {
  const { fetcher, calls } = flakyModelPage("m-7", 503, 2);
  const waits: number[] = [];

  const models = await fetchIronlaneModels(fetcher, async (ms) => void waits.push(ms));

  expect(models).toHaveLength(100);
  expect(models[7]).toEqual({ slug: "m-7" });
  expect(calls.count).toBe(3);
  expect(waits).toEqual([2_000, 2_000]);
});

test("a model page still answering 503 after two retries fails the run before any write", async () => {
  const { fetcher, calls } = flakyModelPage("m-7", 503, 3);

  await expect(fetchIronlaneModels(fetcher, async () => {})).rejects.toThrow("m-7 failed: 503");
  expect(calls.count).toBe(3);
});

test("a model page answering 404 is not retried", async () => {
  const { fetcher, calls } = flakyModelPage("m-7", 404, 1);

  await expect(fetchIronlaneModels(fetcher, async () => {})).rejects.toThrow("m-7 failed: 404");
  expect(calls.count).toBe(1);
});
