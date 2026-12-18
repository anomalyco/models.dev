import { expect, test } from "bun:test";

import type { ExistingModel } from "../src/sync/index.js";
import { AnironResponse, buildAnironModel } from "../src/sync/providers/aniron.js";

test("Aniron refuses an empty catalog", () => {
  expect(() => AnironResponse.parse({ models: [] })).toThrow();
});

test("Aniron updates prices and caps limits at the lab value, keeping hand-authored fields", () => {
  const authored = {
    base_model: "deepseek/deepseek-v4-pro",
    capabilities: { reasoning: { supported: true } },
    cost: { input: 1, output: 1, cache_read: 0.5 },
  } as unknown as ExistingModel;
  const built = buildAnironModel(
    { name: "aniron/deepseek-v4-pro", inputPerMTok: 1.368422, outputPerMTok: 2.736843, cacheReadInputPerMTok: 0.105265, contextWindow: 1_048_576, maxOutput: 131_072 },
    authored,
  ) as unknown as ExistingModel;
  expect(built.cost).toMatchObject({ input: 1.368422, output: 2.736843, cache_read: 0.105265 });
  expect(built.limit?.output).toBe(131_072);
  expect(built.limit?.context).toBeUndefined(); // 1,048,576 is above the lab's 1,000,000, so the lab's stays
  expect(built.base_model).toBe("deepseek/deepseek-v4-pro");
});
