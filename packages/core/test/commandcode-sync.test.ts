import { expect, test } from "bun:test";

import type { ExistingModel } from "../src/sync/index.js";
import {
  buildCommandCodeModel,
  commandcode,
  commandCodeCost,
  commandCodeNotices,
  decodeTurboStream,
  parseCommandCodeModels,
  tierBoundary,
  type CommandCodePricing,
} from "../src/sync/providers/commandcode.js";

// Minimal turbo-stream encoder (plain data and null only), the inverse of what the page sends.
function encode(value: unknown): string {
  const table: unknown[] = [];
  const strings = new Map<string, number>();
  const put = (item: unknown): number => {
    if (item === null) return -5;
    if (typeof item === "string" && strings.has(item)) return strings.get(item)!;
    const index = table.push(undefined) - 1;
    if (typeof item === "string") strings.set(item, index);
    if (Array.isArray(item)) table[index] = item.map(put);
    else if (typeof item === "object") {
      const entry: Record<string, number> = {};
      for (const [key, child] of Object.entries(item as object)) entry[`_${put(key)}`] = put(child);
      table[index] = entry;
    } else table[index] = item;
    return index;
  };
  put(value);
  return JSON.stringify(table);
}

function pricing(overrides: Partial<CommandCodePricing> = {}): CommandCodePricing {
  return {
    apiId: "claude-sonnet-5-5",
    contextWindow: 1_000_000,
    tiers: [{ rates: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 } }],
    timeOfDay: null,
    scheduledChange: null,
    ...overrides,
  };
}

function payload(models: CommandCodePricing[], ids = models.map((model) => model.apiId)) {
  return {
    pricing: encode({ root: { data: { orgs: [] } }, "routes/models/index": { data: { user: null, models } } }),
    catalog: { object: "list", data: ids.map((id) => ({ id, supported_endpoints: ["/chat/completions"] })) },
  };
}

const many = (count: number) => Array.from({ length: count }, (_, index) => pricing({ apiId: `lab/model-${index}` }));

const authored = {
  base_model: "anthropic/claude-sonnet-5-5",
  reasoning_options: [{ type: "effort", values: ["low", "high"] }],
  cost: { input: 9, output: 9, cache_read: 9, input_audio: 3 },
} as ExistingModel;

test("decodes turbo-stream objects, arrays, shared strings, null and dates", () => {
  expect(decodeTurboStream(encode({ a: ["x", "x", 1.5, null], b: { c: true } }))).toEqual({
    a: ["x", "x", 1.5, null],
    b: { c: true },
  });
  expect(decodeTurboStream(JSON.stringify([{ _1: 2 }, "at", ["D", 0]]))).toEqual({ at: "1970-01-01T00:00:00.000Z" });
});

test("decodes turbo-stream 2.4's negative-index constants", () => {
  // Wire values from turbo-stream 2.4 dist/utils.js. The live payload sends `"user": null` as -5 and missing fields
  // (e.g. `cacheWriteCost`) as -7, with no literal nulls in the table.
  const keys = ["nan", "negInf", "negZero", "nul", "posInf", "undef"];
  const table = [Object.fromEntries(keys.map((_, index) => [`_${index + 1}`, -(index + 2)])), ...keys];
  const decoded = decodeTurboStream(JSON.stringify(table)) as Record<string, unknown>;
  expect(decoded.nan).toBeNaN();
  expect(decoded.negInf).toBe(Number.NEGATIVE_INFINITY);
  expect(Object.is(decoded.negZero, -0)).toBe(true);
  expect(decoded.nul).toBeNull();
  expect(decoded.posInf).toBe(Number.POSITIVE_INFINITY);
  expect("undef" in decoded && decoded.undef === undefined).toBe(true);
  // A hole isn't a value; React Router's decoder rejects it too.
  expect(() => decodeTurboStream(JSON.stringify([{ _1: -1 }, "hole"]))).toThrow("special value");
});

test("rejects turbo-stream entries it can't read", () => {
  expect(() => decodeTurboStream(JSON.stringify([{ _1: 2 }, "models", ["P", 3]]))).toThrow("Unsupported");
  expect(() => decodeTurboStream(JSON.stringify([{ _1: -42 }, "x"]))).toThrow("special value");
  expect(() => decodeTurboStream("{}")).toThrow();
});

test("uses the billed rates, not the undiscounted list rates", () => {
  const discounted = pricing({
    tiers: [
      {
        context: "≤ 512K",
        rates: { input: 0.3, output: 1.2, cacheRead: 0.06 },
        listRates: { input: 0.6, output: 2.4 },
      },
    ],
  } as Partial<CommandCodePricing>);
  expect(commandCodeCost(discounted)).toEqual({
    input: 0.3,
    output: 1.2,
    cache_read: 0.06,
    cache_write: undefined,
    tiers: undefined,
  });
});

test("maps tier labels to decimal context tiers where each band starts", () => {
  expect(tierBoundary("≤ 256K", "m")).toEqual({ op: "le", size: 256_000 });
  expect(tierBoundary("> 1M", "m")).toEqual({ op: "gt", size: 1_000_000 });
  expect(() => tierBoundary("up to 256K", "m")).toThrow("unreadable");

  const flash = pricing({
    tiers: [
      { context: "≤ 32K", rates: { input: 0.03, output: 0.13 } },
      { context: "≤ 256K", rates: { input: 0.1, output: 0.4 } },
      { context: "> 256K", rates: { input: 0.2, output: 0.8, cacheRead: 0.04 } },
    ],
  });
  expect(commandCodeCost(flash).tiers).toEqual([
    { tier: { type: "context", size: 32_000 }, input: 0.1, output: 0.4, cache_read: undefined, cache_write: undefined },
    { tier: { type: "context", size: 256_000 }, input: 0.2, output: 0.8, cache_read: 0.04, cache_write: undefined },
  ]);
});

test("drops tiers with unchanged rates or past the context window", () => {
  const same = { input: 0.3, output: 1.2 };
  const flat = pricing({
    tiers: [
      { context: "≤ 512K", rates: same },
      { context: "> 512K", rates: same },
    ],
  });
  expect(commandCodeCost(flat).tiers).toBeUndefined();

  const unreachable = pricing({
    contextWindow: 200_000,
    tiers: [
      { context: "≤ 256K", rates: { input: 0.5, output: 3 } },
      { context: "> 256K", rates: { input: 2, output: 6 } },
    ],
  });
  expect(commandCodeCost(unreachable).tiers).toBeUndefined();
});

test("rejects tier labels out of order", () => {
  const rates = { input: 1, output: 2 };
  const bad = pricing({
    tiers: [
      { context: "≤ 256K", rates },
      { context: "> 128K", rates: { input: 2, output: 4 } },
    ],
  });
  expect(() => commandCodeCost(bad)).toThrow("out of order");
});

test("updates prices only and keeps authored fields", () => {
  expect(buildCommandCodeModel(pricing(), authored)).toMatchObject({
    base_model: "anthropic/claude-sonnet-5-5",
    reasoning_options: [{ type: "effort", values: ["low", "high"] }],
    cost: { input: 2, output: 10, cache_read: 0.2, cache_write: 2.5, input_audio: 3 },
  });
  expect(buildCommandCodeModel(pricing(), { base_model: "a/b" } as ExistingModel).cost).toBeUndefined();
});

test("checks time-of-day prices against the authored multiplier", () => {
  const offPeak = { input: 0.66, output: 1.98, cacheRead: 0.022 };
  const deepseek = pricing({
    apiId: "deepseek/deepseek-v4-pro",
    tiers: [{ rates: offPeak }],
    timeOfDay: { peak: { input: 1.32, output: 3.96, cacheRead: 0.044 }, offPeak },
  });
  const multiplier = (factor: number) => [{ when: { utc_hours: { gte: "01:00" } }, factor }];
  expect(commandCodeNotices(deepseek, multiplier(2))).toEqual([]);
  expect(commandCodeNotices(deepseek, multiplier(3))[0]).toContain("peak is now 2x");
  expect(commandCodeNotices(deepseek, undefined)[0]).toContain("no time-of-day multiplier");
});

test("reports future price changes without applying them", () => {
  const now = new Date("2026-12-01T00:00:00Z");
  const change = (effective: string) => pricing({ scheduledChange: { effective, note: "new rates" } });
  expect(commandCodeNotices(change("2026-08-16T16:00:00Z"), undefined, now)).toEqual([]);
  expect(commandCodeNotices(change("2027-01-01T00:00:00Z"), undefined, now)[0]).toContain("scheduled for 2027-01-01");
  expect(commandCodeCost(change("2027-01-01T00:00:00Z")).input).toBe(2);
});

test("joins served IDs with prices and keeps unpriced IDs for the report", () => {
  const models = parseCommandCodeModels(payload(many(80), [...many(80).map((model) => model.apiId), "lab/unpriced"]));
  expect(models).toHaveLength(81);
  expect(models.at(-1)).toEqual({ id: "lab/unpriced", pricing: undefined });
  expect(commandcode.sourceID(models.at(-1)!)).toBeUndefined();
  // Served but unpriced keeps the existing file instead of reporting it as dropped.
  expect(commandcode.missingModelID(models.at(-1)!)).toBe("lab/unpriced");
  expect(commandcode.missingModelID(models[0]!)).toBeUndefined();
  expect(commandcode.sourceNotices(models)[0]).toContain("`lab/unpriced`");
});

test("leaves out priced IDs the API doesn't serve", () => {
  const models = parseCommandCodeModels(
    payload(
      [...many(80), pricing({ apiId: "typesafe/jev" })],
      many(80).map((m) => m.apiId),
    ),
  );
  expect(models.map((model) => model.id)).not.toContain("typesafe/jev");
});

test("fails on a short or reshaped response", () => {
  expect(() => parseCommandCodeModels(payload(many(10)))).toThrow();
  const reshaped = payload(many(80));
  expect(() =>
    parseCommandCodeModels({ ...reshaped, pricing: encode({ "routes/models": { data: { models: many(80) } } }) }),
  ).toThrow();
  expect(() => parseCommandCodeModels({ ...reshaped, catalog: { data: [] } })).toThrow();
});

test("never creates or deletes files", () => {
  expect(commandcode).toMatchObject({ skipCreates: true, deleteMissing: false, trackMissingModels: false });
});
