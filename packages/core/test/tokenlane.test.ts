import { expect, test } from "bun:test";
import { parseTokenlane, tokenlane } from "../src/sync/providers/tokenlane.js";

const usd = {
  currency: "USD", prompt: "0.0000007", completion: "0.0000022", input_cache_read: "0.00000013",
  exchange_rate: { per_eur: "1.0754", as_of: "2026-12-14T15:00:00Z" },
};
const row = {
  reasoning: { supported_efforts: ["high", "low"], default_effort: "low", default_enabled: true, mandatory: false },
  id: "lab/model", canonical_slug: "lab/model", context_length: 4096,
  top_provider: { max_completion_tokens: 512 },
  pricing: { currency: "EUR", prompt: "0.000001", completion: "0.000005", original: usd },
};
const catalog = { data: [row], total_count: 1, links: { next: null } };
const context = {
  existing: () => undefined, authored: () => undefined,
  v2: () => ({
    capabilities: { reasoning: { effort: ["none", "low", "high"], default: { type: "effort", value: "low" } } },
    base_model: row.id, limit: { context: 1024 }, modalities: { input: ["text"], output: ["text"] } }),
  header: () => "# Keep this note.\n# Prices use pricing.original in USD per million tokens.\n",
};

test("uses original USD rates, keeps the mapping and refreshes the limits", () => {
  const [source] = parseTokenlane(catalog);
  const result = tokenlane.translateModel(source!, context);
  expect(result?.v2).toMatchObject({
    base_model: row.id, limit: { context: 4096, output: 512 }, modalities: context.v2().modalities,
    cost: { text: { input: { price: 0.7, cache: { read: 0.13 } }, output: { price: 2.2 } } },
  });
  expect(tokenlane.translateModel(source!, { ...context, v2: () => undefined })).toBeUndefined();
});

test("uses the shared quote for EUR rows without inventing a cache price", () => {
  const eur = { ...row, id: "lab/eur", canonical_slug: "lab/eur", pricing: { ...row.pricing, original: undefined } };
  const [, source] = parseTokenlane({ ...catalog, data: [row, eur], total_count: 2 });
  const result = tokenlane.translateModel(source!, context);
  expect(result?.v2.cost.text).toEqual({ input: { price: 1.0754 }, output: { price: 5.377 } });
  expect(result?.header).toContain("# Keep this note.\n# EUR prices × 1.0754");
});

test("dates the catalog snapshot when a price changes, not on every sync", () => {
  const [source] = parseTokenlane(catalog);
  const header = "# https://api.tokenlane.de/v1/models (2026-12-15) — lab/model\n" + context.header();
  const current = { ...source!, retrieved: "2026-12-21" };
  const first = tokenlane.translateModel(current, { ...context, header: () => header })!;
  expect(first.header).toBe(header.replace("2026-12-15", "2026-12-21 UTC"));
  const saved = { ...context, header: () => first.header, v2: () => first.v2 };
  const next = { ...current, retrieved: "2026-12-22" };
  expect(tokenlane.translateModel(next, saved)?.header).toBe(first.header);
  const pricing = { ...row.pricing, original: { ...usd, input_cache_read: "0.00000012" } };
  const changed = tokenlane.translateModel({ ...next, row: { ...row, pricing } }, saved);
  expect(changed?.header).toBe(first.header.replace("2026-12-21", "2026-12-22"));
});

test("refuses partial catalogs, duplicate IDs and alias drift", () => {
  expect(() => parseTokenlane({ ...catalog, links: { next: "page2" } })).toThrow();
  expect(() => parseTokenlane({ ...catalog, data: [row, row], total_count: 2 })).toThrow();
  const [source] = parseTokenlane({ ...catalog, data: [{ ...row, canonical_slug: "lab/new" }] });
  expect(() => tokenlane.translateModel(source!, context)).toThrow("alias");
});

test("rejects a changed default, new level or mandatory reasoning", () => {
  for (const change of [{ default_effort: "high" }, { mandatory: true }, { supported_efforts: ["low", "medium", "high"] }]) {
    const [source] = parseTokenlane({ ...catalog, data: [{ ...row, reasoning: { ...row.reasoning, ...change } }] });
    expect(() => tokenlane.translateModel(source!, context)).toThrow("reasoning");
  }
});

test("a pass-through route keeps reviewed efforts but still checks the default and off switch", () => {
  const translate = (overrides = {}) => {
    const reasoning = { ...row.reasoning, supported_efforts: null, ...overrides };
    const [source] = parseTokenlane({ ...catalog, data: [{ ...row, reasoning }] });
    return tokenlane.translateModel(source!, context);
  };
  expect(translate()?.v2).toMatchObject({
    capabilities: context.v2().capabilities,
    cost: { text: { input: { price: 0.7 } } },
  });
  expect(() => translate({ mandatory: true })).toThrow("reasoning");
  expect(() => translate({ default_effort: "high" })).toThrow("reasoning");
  expect(() => translate({ supported_efforts: [] })).toThrow();
  expect(() => translate({ supported_efforts: undefined })).toThrow();
});

test("refreshing prices preserves manual rates and clears only a missing cache read price", () => {
  const [source] = parseTokenlane({ ...catalog, data: [{ ...row, pricing: { ...row.pricing, original: { ...usd, input_cache_read: undefined } } }] });
  const input = { cache: { write: 2, read: 1 }, overrides: [{ price: 4 }] };
  const cost = { web_search: { price: 5 }, text: { input, output: { unit: "tokens" } } };
  const result = tokenlane.translateModel(source!, { ...context, v2: () => ({ ...context.v2(), cost }) });
  expect<unknown>(result?.v2.cost).toEqual({
    web_search: { price: 5 },
    text: { input: { price: 0.7, cache: { write: 2 }, overrides: input.overrides }, output: { unit: "tokens", price: 2.2 } },
  });
  expect(input.cache.read).toBe(1);
});

test("reports untracked source IDs and retained local files without empty notices", () => {
  const [source] = parseTokenlane(catalog);
  expect(tokenlane.skippedNotice([tokenlane.sourceID(source!)])[0]).toContain(row.id);
  expect(tokenlane.missingNotice(["retired.toml"])[0]).toContain("retired.toml");
  expect(tokenlane.skippedNotice([])).toEqual([]);
  expect(tokenlane.missingNotice([])).toEqual([]);
});
