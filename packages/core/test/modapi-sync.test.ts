import { expect, test } from "bun:test";
import { modapi } from "../src/sync/providers/modapi.js";

// Exercise the same translateModel entry point used by models:sync.
let sample = {
  row: {
    model_name: "example",
    enable_groups: ["Tier_6"],
    billing_expr: 'len <= 100 ? tier("short", p * 2 + c * 4 + cr * 0.2) : tier("long", p * 4 + c * 8 + cr * 0.4)',
  },
  factor: 0.5,
};

function translate(capabilities: Record<string, unknown>) {
  const input = { price: 99, cache: { read: 12 } };
  const file = { capabilities, cost: { text: { input } } };
  const result = modapi.translateModel(sample, {
    existing: () => ({}),
    authored: () => ({}),
    v2: () => file,
  });
  if (!result?.v2) throw new Error("Expected a price update");
  expect(file.cost.text.input.price).toBe(99);
  return result.v2.cost.text;
}

test("an undeclared or disabled cache does not acquire catalog prices in either context band", () => {
  for (const capabilities of [{}, { cache: false }]) {
    const text = translate(capabilities);
    expect(text.input).toEqual({
      price: 1,
      overrides: [{ when: { context: { gt: 100 } }, price: 2 }],
    });
    expect(text.output.price).toBe(2);
    expect(text.output.overrides[0].price).toBe(4);
  }
});

test("declared cache modes receive updated prices in both context bands", () => {
  for (const cache of [{ implicit: true }, { explicit: true }, { explicit: { ttl: ["5m"] } }]) {
    const { input } = translate({ cache });
    expect(input.cache).toEqual({ read: 0.1 });
    expect(input.overrides).toEqual([{ when: { context: { gt: 100 } }, price: 2, cache: { read: 0.2 } }]);
  }
});

test("a 12-hour cache write is published beside the 30-minute write", () => {
  const previous = sample;
  sample = { ...previous, row: { ...previous.row, billing_expr: 'tier("all", p * 2 + c * 4 + cr * 0.2 + cc * 2.5 + cc12h * 5)' } };
  try {
    const { input } = translate({ cache: { explicit: true } });
    expect(input.cache).toEqual({ read: 0.1, write: { "30m": 1.25, "12h": 2.5 } });
  } finally {
    sample = previous;
  }
});
