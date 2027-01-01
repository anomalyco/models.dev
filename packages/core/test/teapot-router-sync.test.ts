import { expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { syncProvider, type ExistingModel } from "../src/sync/index.js";
import {
  buildTeapotRouterModel,
  parseTeapotRouterModels,
  teapotRouter,
  teapotRouterPrices,
  withTierCacheWrite,
  type TeapotRouterModel,
} from "../src/sync/providers/teapot-router.js";

// Rows as the endpoint returns them: GPT models bill by expression with a long-context tier, Claude models by ratios.
const ASTRA =
  'len <= 272000 ? tier("standard", p * 8 + c * 40 + cr * 0.4 + cc * 10 + cc12h * 20) : tier("long_context", p * 16 + c * 60 + cr * 0.8 + cc * 20 + cc12h * 40)';

function row(overrides: Partial<TeapotRouterModel> = {}): TeapotRouterModel {
  return {
    model_name: "gpt-6.2-astra",
    model_price: 0,
    model_ratio: 4,
    completion_ratio: 5,
    cache_ratio: 0.05,
    quota_type: 0,
    billing_mode: "tiered_expr",
    billing_expr: ASTRA,
    standard_group: "codex",
    standard_group_ratio: 0.065,
    ...overrides,
  };
}

const claude = (overrides: Partial<TeapotRouterModel> = {}) =>
  row({
    model_name: "claude-opus-5-5",
    model_ratio: 2,
    cache_ratio: 0.05,
    billing_mode: "",
    billing_expr: "",
    standard_group: "claudecode",
    standard_group_ratio: 0.34,
    ...overrides,
  });

const filler = (count: number) =>
  Array.from({ length: count }, (_, index) => claude({ model_name: `claude-filler-${index}` }));

const payload = (models: TeapotRouterModel[] = [row(), claude(), ...filler(11)]) => ({
  configured: true,
  quotaPerUnit: 500_000,
  pricing: models,
});

test("reads per-token prices of both billing modes", () => {
  const [astra, opus] = parseTeapotRouterModels(payload());
  expect(astra!.prices).toEqual({
    input: 0.52,
    output: 2.6,
    cacheRead: 0.026,
    tiers: {
      boundary: 272_000,
      standard: { input: 0.52, output: 2.6, cacheRead: 0.026, cacheWrite: { "30m": 0.65, "12h": 1.3 } },
      longContext: { input: 1.04, output: 3.9, cacheRead: 0.052, cacheWrite: { "30m": 1.3, "12h": 2.6 } },
    },
  });
  expect(opus!.prices).toEqual({ input: 1.36, output: 6.8, cacheRead: 0.068 });
  // The expression's coefficients hold the model ratio, so a row whose ratios disagree with them is refused.
  expect(() => teapotRouterPrices(row({ model_ratio: 5 }), 500_000)).toThrow("bills input at 0.52, its ratios at 0.65");
});

test("drops a long-context tier that prices nothing new", () => {
  const same = 'len <= 272000 ? tier("standard", p * 8 + c * 40 + cr * 0.4 + cc * 10) : tier("long_context", p * 8 + c * 40 + cr * 0.4 + cc * 10)';
  expect(teapotRouterPrices(row({ billing_expr: same }), 500_000)).toEqual({ input: 0.52, output: 2.6, cacheRead: 0.026 });
  const changedWrite =
    'len <= 272000 ? tier("standard", p * 8 + c * 40 + cr * 0.4 + cc * 10) : tier("long_context", p * 8 + c * 40 + cr * 0.4 + cc * 12)';
  expect(teapotRouterPrices(row({ billing_expr: changedWrite }), 500_000)?.tiers?.longContext.cacheWrite).toEqual({ "30m": 0.78 });
});

test("refuses a changed or broken list", () => {
  const changed = (models: TeapotRouterModel[]) => parseTeapotRouterModels(payload(models));
  const broken = (billing_expr: string) => changed([row({ billing_expr }), ...filler(12)]);
  expect(() => parseTeapotRouterModels({ ...payload(), configured: false })).toThrow();
  expect(() => parseTeapotRouterModels(payload(filler(9)))).toThrow("too few models");
  expect(() => changed([row(), row(), ...filler(11)])).toThrow("twice");
  expect(() => broken(ASTRA.replace("tier(\"standard\"", "tier(\"short\""))).toThrow("unreadable billing expression");
  expect(() => broken("p * 8 + c * 40")).toThrow("unreadable billing expression");
  expect(() => broken(ASTRA.replace("p * 8 +", "p * 9 +"))).toThrow("bills input at 0.585, its ratios at 0.52");
  expect(() => broken(ASTRA.replace("c * 40 +", "c * 41 +"))).toThrow("bills output at 2.665, its ratios at 2.6");
  expect(() => broken(ASTRA.replace(" + cr * 0.4", ""))).toThrow("no cr price");
  expect(() => broken(ASTRA.replace("cc * 10 + ", "cc * 10 + x * 1 + "))).toThrow("unreadable billing term");
  expect(() => changed([row({ billing_mode: "tiered" }), ...filler(12)])).toThrow("unknown mode");
  expect(() => changed([row({ billing_mode: "" }), ...filler(12)])).toThrow("unknown mode");
});

test("skips models without a per-token price", () => {
  const models = [
    claude({ model_name: "per-request", quota_type: 1 }),
    claude({ model_name: "priced-per-request", model_price: 0.01 }),
    claude({ model_name: "free", model_ratio: 0 }),
    claude({ model_name: "no-group-ratio", standard_group_ratio: 0 }),
    ...filler(9),
  ];
  const parsed = parseTeapotRouterModels(payload(models));
  expect(parsed.slice(0, 4).map((model) => model.prices)).toEqual([undefined, undefined, undefined, undefined]);
  expect(teapotRouter.sourceID(parsed[0]!)).toBeUndefined();
  expect(teapotRouter.sourceNotices(parsed)).toEqual([
    "4 Teapot Router models have no per-token price and were not synced: `per-request`, `priced-per-request`, `free`, `no-group-ratio`",
  ]);
});

test("a changed price replaces what the list states and keeps the rest hand-authored", () => {
  const authored = {
    base_model: "openai/gpt-6.2-astra",
    reasoning_options: [{ type: "effort", values: ["low"] }],
    cost: { input: 9, output: 9, cache_read: 9, cache_write: 9, tiers: [{ tier: { type: "context", size: 200_000 }, input: 18, output: 18 }] },
  } as ExistingModel;
  const priced = { ...row(), prices: teapotRouterPrices(row(), 500_000) };
  expect(buildTeapotRouterModel(priced.prices!, authored)).toEqual({
    base_model: "openai/gpt-6.2-astra",
    reasoning_options: [{ type: "effort", values: ["low"] }],
    cost: {
      input: 0.52,
      output: 2.6,
      cache_read: 0.026,
      cache_write: 0.65,
      tiers: [{ tier: { type: "context", size: 272_000 }, input: 1.04, output: 3.9, cache_read: 0.052, cache_write: 1.3 }],
    },
  });
  // Claude bills by ratios, which give no cache write price: that one stays as authored, and a stale tier goes.
  const ratios = teapotRouterPrices(claude(), 500_000)!;
  expect(buildTeapotRouterModel(ratios, authored).cost).toEqual({ input: 1.36, output: 6.8, cache_read: 0.068, cache_write: 9 });
  expect(buildTeapotRouterModel(ratios, { ...authored, cost: { input: 1.36, output: 6.8, cache_read: 0.068, cache_write: 9 } }).cost)
    .toEqual({ input: 1.36, output: 6.8, cache_read: 0.068, cache_write: 9 });
});

test("sets per-lifetime cache writes on the file and on its long-context override", () => {
  const prices = teapotRouterPrices(row(), 500_000)!;
  const context = (v2?: Record<string, unknown>) => ({
    existing: () => undefined,
    authored: () => ({ base_model: "openai/gpt-6.2-astra", cost: { input: 0.52, output: 2.6 } }) as ExistingModel,
    v2: () => v2,
  });
  const translated = teapotRouter.translateModel({ ...row(), prices }, context())!;
  expect(translated.v2Set).toEqual({
    "cost.text.input.cache.write": { "30m": 0.65 },
    "cost.text.input.overrides": expect.any(Function),
  });
  const overrides = translated.v2Set!["cost.text.input.overrides"] as (current: unknown) => unknown;
  const current = [
    { when: { context: { gt: 272_000 } }, price: 1.04, cache: { read: 0.052, write: { "30m": 1.3 } } },
    { when: { service_tier: { equals: "priority" } }, price: 2.08 },
  ];
  expect(overrides(current)).toEqual(current);
  expect(overrides([{ when: { context: { gt: 272_000 } }, price: 1.04, cache: { read: 0.052, write: 1.3 } }]))
    .toEqual([{ when: { context: { gt: 272_000 } }, price: 1.04, cache: { read: 0.052, write: { "30m": 1.3 } } }]);
  expect(withTierCacheWrite(current, 200_000, { "30m": 1 })).toEqual(current);
  // A file that also catalogs Responses can select the 12-hour lifetime, so it gets that write price too.
  const responses = teapotRouter.translateModel({ ...row(), prices }, context({ api: { responses: {} } }))!;
  expect(responses.v2Set!["cost.text.input.cache.write"]).toEqual({ "30m": 0.65, "12h": 1.3 });
  const written = (responses.v2Set!["cost.text.input.overrides"] as (current: unknown) => unknown)(current) as unknown[];
  expect(written[0]).toEqual({
    when: { context: { gt: 272_000 } },
    price: 1.04,
    cache: { read: 0.052, write: { "30m": 1.3, "12h": 2.6 } },
  });
  // A model without a cache write price, and one not in the catalog, need no v2 values.
  expect(teapotRouter.translateModel({ ...claude(), prices: teapotRouterPrices(claude(), 500_000) }, context())!.v2Set).toBeUndefined();
  expect(teapotRouter.translateModel({ ...claude(), prices: undefined }, context())).toBeUndefined();
  expect(teapotRouter.translateModel({ ...claude(), prices: teapotRouterPrices(claude(), 500_000) }, {
    ...context(),
    authored: () => undefined,
  })).toBeUndefined();
});

test("a price change rewrites only the prices and a second run is clean", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "sync-teapot-router-"));
  const modelsDir = path.join(dir, "providers", "teapot-router", "models");
  const file = path.join(modelsDir, "gpt-6.2-astra.toml");
  const catalog = (file: string) => path.resolve(import.meta.dirname, `../../../${file}`);
  // The file factors into the lab's model, so the temp catalog root needs it too.
  await mkdir(path.join(dir, "models", "openai"), { recursive: true });
  await copyFile(catalog("models/openai/gpt-6.2-astra.toml"), path.join(dir, "models", "openai", "gpt-6.2-astra.toml"));
  await mkdir(modelsDir, { recursive: true });
  await copyFile(catalog("providers/teapot-router/models/gpt-6.2-astra.toml"), file);
  const before = await readFile(file, "utf8");
  // The input ratio rises from 4 to 5, and with it every price the expression states.
  const [head, bands] = ASTRA.split(" ? ");
  const raised = `${head} ? ${bands!.replace(/ \* (\d+(\.\d+)?)/g, (_, n) => ` * ${Number(n) * 1.25}`)}`;
  const changed = payload([row({ model_ratio: 5, billing_expr: raised }), ...filler(12)]);

  try {
    const provider = { ...teapotRouter, modelsDir, async fetchModels() { return changed; } };
    const first = await syncProvider(provider);
    expect(first).toMatchObject({ created: 0, updated: 1, deleted: 0, unchanged: 0 });
    const after = await readFile(file, "utf8");
    expect(after).toBe(before
      .replace("price = 0.52\n", "price = 0.65\n")
      .replace('read = 0.026, write = { "30m" = 0.65 }', 'read = 0.0325, write = { "30m" = 0.8125 }')
      .replace("price = 1.04\n", "price = 1.3\n")
      .replace('read = 0.052, write = { "30m" = 1.3 }', 'read = 0.065, write = { "30m" = 1.625 }')
      .replace("price = 2.6\n", "price = 3.25\n")
      .replace("price = 3.9\n", "price = 4.875\n"));
    // Models the list doesn't price, and one already in step, are left alone.
    expect(await syncProvider(provider)).toMatchObject({ updated: 0, unchanged: 1 });
    expect(await syncProvider({ ...teapotRouter, modelsDir, async fetchModels() { return payload(); } }))
      .toMatchObject({ updated: 1, unchanged: 0 });
    expect(await readFile(file, "utf8")).toBe(before);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
