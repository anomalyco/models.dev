import { expect, test } from "bun:test";

import type { ExistingModel } from "../src/sync/index.js";
import { buildNodecodeModel, nodecodeEntries, parseNodecodePricing } from "../src/sync/providers/nodecode.js";

const pricingDoc = [
  "## What a call costs",
  "",
  "| Model | Cached input | Input | Output |",
  "| --- | --- | --- | --- |",
  "| Cyber v1 | 0.009 | 0.33 | 1.32 |",
  "| Decide v1 | 0.04 | 0.04 | Free |",
  "| Image v1 | 0.04 an image | | |",
  "",
  "Every weekend, from Saturday 00:00 to Monday 00:00 Amsterdam time, every token costs 50% less.",
].join("\n");

const sampleModels = (mult = 1) => [
  {
    id: "nodecode-cyber-v1",
    object: "model" as const,
    owned_by: "nodecode",
    name: "Cyber v1 (security model)",
    kind: "chat",
    context_length: 1_048_576,
    max_output_tokens: 131_072,
    pricing: {
      input_per_million: 0.33 * mult,
      cached_input_per_million: 0.009 * mult,
      output_per_million: 1.32 * mult,
      currency: "usd",
      long_context: { over_tokens: 262_144, cached_input_times: 4 },
    },
  },
  {
    id: "nodecode-decide-v1",
    object: "model" as const,
    owned_by: "nodecode",
    name: "Decide v1 (classifier model)",
    kind: "chat",
    context_length: 32_768,
    max_output_tokens: 8_192,
    pricing: { input_per_million: 0.04 * mult, cached_input_per_million: 0.04 * mult, output_per_million: 0 },
  },
  {
    id: "nodecode-image-v1",
    object: "model" as const,
    owned_by: "nodecode",
    name: "Image v1 (image model)",
    kind: "image",
    context_length: null,
    max_output_tokens: null,
    pricing: { per_image: 0.04 * mult, currency: "usd" },
  },
];

test("Nodecode parses weekday prices from pricing.md and skips image rows", () => {
  const prices = parseNodecodePricing(pricingDoc);
  expect(prices.get("cyber v1")).toEqual({ input: 0.33, output: 1.32, cacheRead: 0.009 });
  expect(prices.get("decide v1")).toEqual({ input: 0.04, output: 0, cacheRead: 0.04 });
  expect(prices.has("image v1")).toBe(false);
});

test("Nodecode accepts both weekday (1x) and weekend (0.5x) live API prices and filters non-chat/classifier models", () => {
  for (const mult of [1, 0.5]) {
    const entries = nodecodeEntries(sampleModels(mult), pricingDoc);
    expect(entries).toEqual([
      {
        id: "nodecode-cyber-v1",
        limit: { context: 1_048_576, output: 131_072 },
        price: { input: 0.33, output: 1.32, cacheRead: 0.009 },
      },
    ]);
  }
});

test("Nodecode refuses live /v1/models prices that match neither weekday nor weekend rates", () => {
  expect(() => nodecodeEntries(sampleModels(0.75), pricingDoc)).toThrow(/pricing mismatch/);
});

test("Nodecode build updates only limits and base prices, preserving authored fields", () => {
  const [entry] = nodecodeEntries(sampleModels(1), pricingDoc);
  const authored = {
    id: "nodecode-cyber-v1",
    base_model: "deepseek/deepseek-v4.1-flash-1017",
    name: "Cyber v1",
    cost: { input: 0.5, output: 2.0, cache_read: 0.01 },
    limit: { context: 128_000, output: 8_192 },
  } as unknown as ExistingModel;
  const built = buildNodecodeModel(entry!, authored) as unknown as ExistingModel;
  expect(built.cost).toEqual({ input: 0.33, output: 1.32, cache_read: 0.009 });
  expect(built.limit).toEqual({ context: 1_048_576, output: 131_072 });
  expect((built as Record<string, unknown>).name).toBe("Cyber v1");
});
