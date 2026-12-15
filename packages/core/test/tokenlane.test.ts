import { expect, test } from "bun:test";
import { parseTokenlane, tokenlane } from "../src/sync/providers/tokenlane.js";

const usd = {
  currency: "USD", prompt: "0.0000007", completion: "0.0000022", input_cache_read: "0.00000013",
  exchange_rate: { per_eur: "1.0754", as_of: "2026-12-14T15:00:00Z" },
};
const row = {
  id: "lab/model", canonical_slug: "lab/model", context_length: 4096,
  top_provider: { max_completion_tokens: 512 },
  pricing: { currency: "EUR", prompt: "0.000001", completion: "0.000005", original: usd },
};
const catalog = { data: [row], total_count: 1, links: { next: null } };
const context = {
  existing: () => undefined, authored: () => undefined,
  v2: () => ({ base_model: row.id, limit: { context: 1024 }, modalities: { input: ["text"], output: ["text"] } }),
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

test("refuses partial catalogs, duplicate IDs and alias drift", () => {
  expect(() => parseTokenlane({ ...catalog, links: { next: "page2" } })).toThrow();
  expect(() => parseTokenlane({ ...catalog, data: [row, row], total_count: 2 })).toThrow();
  const [source] = parseTokenlane({ ...catalog, data: [{ ...row, canonical_slug: "lab/new" }] });
  expect(() => tokenlane.translateModel(source!, context)).toThrow("alias");
});
