import { expect, test } from "bun:test";

import type { ExistingModel } from "../src/sync/index.js";
import {
  buildUnrestrictedModel,
  RETIRED_ALIASES,
  unrestricted,
  UnrestrictedResponse,
  withRetiredAliases,
  type UnrestrictedModel,
} from "../src/sync/providers/unrestricted.js";

function unrestrictedModel(overrides: Partial<UnrestrictedModel> = {}): UnrestrictedModel {
  return {
    id: "qwen4-35b-a3b-uncensored",
    object: "model",
    pricing: { input: 0.05, cached_input: 0.01, output: 0.16 },
    ...overrides,
  };
}

function authored(overrides: Record<string, unknown> = {}): ExistingModel {
  return {
    name: "Qwen4 35B-A3B Abliterated",
    limit: { context: 1_048_576, output: 65_536 },
    cost: { input: 0.04, output: 0.12, cache_read: 0.008 },
    ...overrides,
  } as ExistingModel;
}

test("takes input, output and cached-input prices from the endpoint", () => {
  const built = buildUnrestrictedModel(unrestrictedModel(), authored());

  expect(built).toMatchObject({ cost: { input: 0.05, output: 0.16, cache_read: 0.01 } });
});

test("adds no cache price to a file that has none", () => {
  const built = buildUnrestrictedModel(unrestrictedModel(), authored({ cost: { input: 0.04, output: 0.12 } }));

  expect(built.cost?.cache_read).toBeUndefined();
});

test("drops a cache price the endpoint no longer states", () => {
  const built = buildUnrestrictedModel(
    unrestrictedModel({ pricing: { input: 0.05, output: 0.16 } }),
    authored(),
  );

  expect(built.cost?.cache_read).toBeUndefined();
});

test("keeps hand-authored fields", () => {
  const built = buildUnrestrictedModel(unrestrictedModel(), authored());

  expect(built).toMatchObject({ name: "Qwen4 35B-A3B Abliterated", limit: { context: 1_048_576, output: 65_536 } });
});

test("skips models the catalog does not carry", () => {
  const none = { existing: () => undefined, authored: () => undefined };

  expect(unrestricted.translateModel(unrestrictedModel(), none)).toBeUndefined();
});

test("rejects an empty model list", () => {
  expect(() => UnrestrictedResponse.parse({ object: "list", data: [] })).toThrow();
});

test("keeps a deprecated status when repricing", () => {
  const built = buildUnrestrictedModel(unrestrictedModel(), authored({ status: "deprecated" }));

  expect(built).toMatchObject({ status: "deprecated", cost: { input: 0.05, output: 0.16, cache_read: 0.01 } });
});

test("prices a retired alias as its successor", () => {
  const models = withRetiredAliases([
    unrestrictedModel(),
    unrestrictedModel({ id: "deepseek-v4.1-flash-1214-uncensored", pricing: { input: 0.43, cached_input: 0.072, output: 1.485 } }),
  ]);

  expect(models.map((model) => model.id)).toEqual([
    "qwen4-35b-a3b-uncensored",
    "deepseek-v4.1-flash-1214-uncensored",
    "qwen3.8-27b-uncensored",
    "deepseek-v4.1-flash-uncensored",
  ]);
  expect(models[2]?.pricing).toEqual({ input: 0.05, cached_input: 0.01, output: 0.16 });
  expect(models[3]?.pricing).toEqual({ input: 0.43, cached_input: 0.072, output: 1.485 });
});

test("adds no alias row when the successor is not listed", () => {
  const models = withRetiredAliases([unrestrictedModel({ id: "glm-5.3-flash-uncensored" })]);

  expect(models.map((model) => model.id)).toEqual(["glm-5.3-flash-uncensored"]);
});

test("leaves an alias id alone when the endpoint lists it itself", () => {
  const alias = Object.keys(RETIRED_ALIASES)[0]!;
  const listed = unrestrictedModel({ id: alias, pricing: { input: 0.5, cached_input: 0.05, output: 1 } });
  const models = withRetiredAliases([unrestrictedModel(), listed]);

  expect(models.filter((model) => model.id === alias)).toEqual([listed]);
});

test("parseModels appends the retired aliases", () => {
  const parsed = unrestricted.parseModels({ object: "list", data: [unrestrictedModel()] });

  expect(parsed.map((model) => model.id)).toEqual(["qwen4-35b-a3b-uncensored", "qwen3.8-27b-uncensored"]);
});
