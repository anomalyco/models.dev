import { expect, test } from "bun:test";

import type { ExistingModel } from "../src/sync/index.js";
import { buildDropRouterModel, droprouter, DropRouterResponse, type DropRouterModel } from "../src/sync/providers/droprouter.js";

function droprouterModel(overrides: Partial<DropRouterModel> = {}): DropRouterModel {
  return {
    id: "glm-5.4",
    kind: "text",
    status: "live",
    pricing: { input_per_million: 0.336, output_per_million: 1.056, cached_input_per_million: 0.06239521 },
    ...overrides,
  };
}

function authored(overrides: Record<string, unknown> = {}): ExistingModel {
  return {
    limit: { context: 1_000_000, output: 128_000 },
    cost: { input: 0.3, output: 1, cache_read: 0.05 },
    ...overrides,
  } as ExistingModel;
}

test("takes prices from the endpoint and keeps hand-authored fields", () => {
  expect(buildDropRouterModel(droprouterModel(), authored())).toMatchObject({
    limit: { context: 1_000_000, output: 128_000 },
    cost: { input: 0.336, output: 1.056, cache_read: 0.0623952 },
  });
});

test("adds no cache price to a file that has none", () => {
  const built = buildDropRouterModel(droprouterModel(), authored({ cost: { input: 0.3, output: 1 } }));

  expect(built.cost?.cache_read).toBeUndefined();
});

test("keeps the authored price when the endpoint states none", () => {
  const built = buildDropRouterModel(droprouterModel({ pricing: {} }), authored());

  expect(built.cost).toEqual({ input: 0.3, output: 1, cache_read: 0.05 });
});

test("reads only live text models", () => {
  const parsed = droprouter.parseModels({
    object: "list",
    data: [droprouterModel(), droprouterModel({ id: "image", kind: "image" }), droprouterModel({ id: "off", status: "down" })],
  });

  expect(parsed.map((model) => model.id)).toEqual(["glm-5.4"]);
});

test("skips models the catalog does not carry", () => {
  const none = { existing: () => undefined, authored: () => undefined };

  expect(droprouter.translateModel(droprouterModel(), none)).toBeUndefined();
});

test("rejects an empty model list", () => {
  expect(() => DropRouterResponse.parse({ object: "list", data: [] })).toThrow();
});
