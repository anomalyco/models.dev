import { expect, test } from "bun:test";

import { contextBound, groupRows, niuron, peakCondition, priceModel, type NiuronRow } from "../src/sync/providers/niuron.js";

function row(overrides: Partial<NiuronRow> = {}): NiuronRow {
  return {
    id: "00000000-0000-0000-0000-000000000000",
    model: "gpt-6.1-sol",
    provider: "openai",
    input_per_million: 2,
    output_per_million: 10,
    cached_input_per_million: 0.1,
    cache_write_per_million: 2.5,
    ...overrides,
  };
}

const PEAK = {
  timezone: "UTC" as const,
  weekdays: [1, 2, 3, 4, 5],
  windows: [["01:00", "04:00"], ["06:00", "10:00"]] as [string, string][],
  offpeak_dates: ["2026-10-01"],
  offpeak_dates_timezone: "Asia/Shanghai",
};

const file = () => ({
  schema: 2,
  base_model: "openai/gpt-6.1-sol",
  capabilities: { cache: { implicit: { min_tokens: 1_024 } }, reasoning: { supported: true, effort: ["low", "high"] } },
  cost: {
    text: {
      input: { price: 1, cache: { read: 0.05, write: 1 } },
      output: { price: 5 },
    },
  },
});

test("replaces prices and keeps hand-authored fields", () => {
  const priced = priceModel(row(), file());
  expect(priced.capabilities).toEqual(file().capabilities);
  expect(priced.base_model).toBe("openai/gpt-6.1-sol");
  expect(priced.cost).toEqual({
    text: { input: { price: 2, cache: { read: 0.1, write: 2.5 } }, output: { price: 10 } },
  });
});

test("removes a cache price the card no longer lists", () => {
  const priced = priceModel(row({ cache_write_per_million: undefined }), file());
  expect(priced.cost.text.input.cache).toEqual({ read: 0.1 });
});

test("keeps the file's cache TTL keys", () => {
  const authored = file();
  (authored.cost.text.input.cache as Record<string, unknown>).write = { "5m": 1 };
  expect(priceModel(row(), authored).cost.text.input.cache.write).toEqual({ "5m": 2.5 });
});

test("writes long-context tiers and replaces old ones, keeping other overrides", () => {
  const authored = file() as any;
  authored.cost.text.input.overrides = [
    { when: { context: { gt: 128_000 } }, price: 9 },
    { when: { service_tier: { equals: "flex" } }, price: 0.5 },
  ];
  const priced = priceModel(row({
    long_context: { min_prompt_tokens: 272_001, input_per_million: 4, output_per_million: 15, cached_input_per_million: 0.2, cache_write_per_million: 5 },
  }), authored);
  expect(priced.cost.text.input.overrides).toEqual([
    { when: { service_tier: { equals: "flex" } }, price: 0.5 },
    { when: { context: { gt: 272_000 } }, price: 4, cache: { read: 0.2, write: 5 } },
  ]);
  expect(priced.cost.text.output.overrides).toEqual([{ when: { context: { gt: 272_000 } }, price: 15 }]);
});

test("words a tier as the catalog does", () => {
  expect(contextBound(100_001)).toEqual({ gt: 100_000 });
  expect(contextBound(200_000)).toEqual({ gte: 200_000 });
});

test("writes off-peak base prices with a peak multiplier", () => {
  const authored = file() as any;
  authored.cost.multipliers = [
    { when: { utc_hours: { gte: "00:00" } }, factor: 3 },
    { when: { service_tier: { equals: "priority" } }, factor: 2 },
  ];
  const priced = priceModel(row({
    input_per_million: 1.32,
    output_per_million: 3.96,
    cached_input_per_million: 0.044,
    cache_write_per_million: undefined,
    off_peak: { factor: 0.5, peak_schedule: PEAK },
  }), authored);
  expect(priced.cost.text.input).toEqual({ price: 0.66, cache: { read: 0.022 } });
  expect(priced.cost.text.output).toEqual({ price: 1.98 });
  expect(priced.cost.multipliers).toEqual([
    { when: { service_tier: { equals: "priority" } }, factor: 2 },
    {
      when: {
        utc_days: { in: ["mon", "tue", "wed", "thu", "fri"] },
        not: { holiday: { equals: "CN" } },
        any: [
          { all: [{ utc_hours: { gte: "01:00" } }, { utc_hours: { lt: "04:00" } }] },
          { all: [{ utc_hours: { gte: "06:00" } }, { utc_hours: { lt: "10:00" } }] },
        ],
      },
      factor: 2,
    },
  ]);
});

test("removes a peak multiplier the card no longer lists", () => {
  const authored = file() as any;
  authored.cost.multipliers = [{ when: { utc_hours: { gte: "01:00" } }, factor: 2 }];
  expect(priceModel(row(), authored).cost.multipliers).toBeUndefined();
});

test("leaves off-peak dates in an unknown calendar to the file", () => {
  expect(peakCondition({ ...PEAK, offpeak_dates_timezone: "Europe/Paris" })).toBeUndefined();
  const model = { id: "x", rows: [row({ off_peak: { factor: 0.5, peak_schedule: { ...PEAK, offpeak_dates_timezone: "Europe/Paris" } } })], conflict: false };
  const v2 = (_id: string) => file();
  expect(niuron.translateModel(model, { existing: () => undefined, authored: () => undefined, v2 })).toEqual({ id: "x", v2: file() });
  expect(niuron.sourceNotices!([model])[0]).toContain("no holiday calendar");
});

test("groups upstream rows and flags differing prices", () => {
  const grouped = groupRows([
    row({ model: "gpt-oss-120b", provider: "cerebras", input_per_million: 0.35 }),
    row({ model: "gpt-oss-120b", provider: "groq", input_per_million: 0.15 }),
    row({ model: "same", provider: "a" }),
    row({ model: "same", provider: "b", id: "other" }),
  ]);
  expect(grouped.map((model) => [model.id, model.conflict])).toEqual([["gpt-oss-120b", true], ["same", false]]);
});

test("only prices models that already have a file, and keeps conflicting ones as authored", () => {
  const files: Record<string, any> = { "gpt-6.1-sol": file() };
  const context = { existing: () => undefined, authored: () => undefined, v2: (id: string) => files[id] };
  expect(niuron.translateModel({ id: "gpt-4o", rows: [row({ model: "gpt-4o" })], conflict: false }, context)).toBeUndefined();
  expect(niuron.translateModel({ id: "gpt-6.1-sol", rows: [row(), row({ input_per_million: 9 })], conflict: true }, context))
    .toEqual({ id: "gpt-6.1-sol", v2: file() });
  expect((niuron.translateModel({ id: "gpt-6.1-sol", rows: [row()], conflict: false }, context) as any).v2.cost.text.input.price).toBe(2);
});

test("rejects a truncated card", () => {
  expect(() => niuron.parseModels({ currency: "USD", as_of: "", topup_fee_percent: 5, models: [row()] })).toThrow("truncated");
});
