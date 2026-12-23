import { expect, test } from "bun:test";

import type { ExistingModel } from "../src/sync/index.js";
import {
  blackthorn,
  BlackthornResponse,
  buildBlackthornModel,
  type BlackthornModel,
} from "../src/sync/providers/blackthorn.js";

function sourceModel(overrides: Partial<BlackthornModel> = {}): BlackthornModel {
  return {
    id: "qwen4-35b-a3b-bllm",
    context_length: 262_144,
    max_completion_tokens: 65_536,
    pricing: { unit: "1M tokens", usd: { input: 0.5, cached: 0.05, output: 2 } },
    ...overrides,
  };
}

const authored = {
  base_model: "alibaba/qwen4-35b-a3b",
  name: "Qwen4 35B A3B Abliterated",
  structured_output: false,
  reasoning_options: [{ type: "effort", values: ["none", "low", "high", "xhigh"] }],
  cost: { input: 0.6, output: 3, cache_read: 0.06 },
  limit: { context: 131_072, output: 32_768 },
} as ExistingModel;

test("Blackthorn sync takes prices and limits from the catalog", () => {
  const built = buildBlackthornModel(sourceModel(), authored);
  expect(built.cost).toEqual({ input: 0.5, output: 2, cache_read: 0.05 });
  expect(built.limit).toEqual({ context: 262_144, output: 65_536 });
});

test("Blackthorn sync keeps hand-authored fields", () => {
  const { cost: _cost, limit: _limit, ...kept } = authored;
  expect(buildBlackthornModel(sourceModel(), authored)).toMatchObject(kept);
});

test("Blackthorn sync drops a cached price the catalog no longer lists", () => {
  const source = sourceModel({ pricing: { unit: "1M tokens", usd: { input: 0.5, output: 2 } } });
  expect(buildBlackthornModel(source, authored).cost?.cache_read).toBeUndefined();
});

test("Blackthorn sync doesn't create models without a local file", () => {
  const context = { existing: () => undefined, authored: () => undefined };
  expect(blackthorn.translateModel(sourceModel(), context)).toBeUndefined();
  expect(blackthorn.sourceID(sourceModel())).toBe("qwen4-35b-a3b-bllm");
});

test("Blackthorn sync rejects empty, duplicate and differently priced lists", () => {
  const list = (data: unknown[]) => BlackthornResponse.safeParse({ object: "list", data }).success;
  expect(list([sourceModel()])).toBe(true);
  expect(list([])).toBe(false);
  expect(list([sourceModel(), sourceModel()])).toBe(false);
  expect(list([{ ...sourceModel(), pricing: { unit: "1K tokens", usd: { input: 0.5, output: 2 } } }])).toBe(false);
});
