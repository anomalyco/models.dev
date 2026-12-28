import { expect, test } from "bun:test";

import { syncProviderMatrix } from "../src/sync/index.js";
import { hips, parseHipsModels } from "../src/sync/providers/hips.js";

function catalog(models: Array<Record<string, unknown>>) {
  const filler = Array.from({ length: 10 }, (_, index) => ({ id: `filler-${index}`, type: "language", status: "live" }));
  const price = (kind: string, amount_micros: number) => ({ model: "qwen3.6-35b-a3b", kind, pool: "certified", plan: null, batch: false, scheduled: false, amount_micros });
  return {
    data: {
      models: [...models, ...filler],
      prices: [
        price("language_input", 49_000),
        price("language_input_cached", 4_900),
        price("language_output", 686_000),
        { ...price("language_output", 1), pool: "community" },
      ],
    },
  };
}

const model = {
  id: "qwen3.6-35b-a3b",
  type: "language",
  status: "live",
  modalities: { input: ["text", "image"] },
  limits: { context_tokens: 262_144, max_output_tokens: 32_768 },
  pools: [{ pool: "certified", supported_parameters: ["reasoning_effort", "tools"] }],
  tool_calls: { state: "validated" },
  reasoning_effort: "on_off",
};

const context = { existing: () => undefined, authored: () => undefined };

test("HIPS sync writes the Certified price and a documented toggle", () => {
  expect(syncProviderMatrix().include.some((provider) => provider.provider === "hips")).toBe(true);
  const result = hips.translateModel(parseHipsModels(catalog([model]))[0]!, context)!;
  expect(result.v2.cost).toEqual({ text: { input: { price: 0.049, cache: { read: 0.0049 } }, output: { price: 0.686 } } });
  expect(result.v2.capabilities).toMatchObject({ reasoning: { supported: true, toggle: true } });
  expect(result.header).toContain(`# Toggle: reasoning_effort = "none"`);
});

test("HIPS sync skips proprietary, nsfw and preview models and rejects a truncated catalog", () => {
  for (const extra of [{ license: { id: "proprietary" } }, { tags: ["nsfw"] }, { status: "preview" }]) {
    const [parsed] = parseHipsModels(catalog([{ ...model, ...extra }]));
    expect(hips.translateModel(parsed!, context)).toBeUndefined();
    expect(hips.missingModelID(parsed!)).toBeUndefined();
  }
  expect(() => parseHipsModels({ data: { models: [model], prices: catalog([]).data.prices } })).toThrow("undersized");
});
