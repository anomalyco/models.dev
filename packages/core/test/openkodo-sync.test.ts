import { expect, test } from "bun:test";

import { syncProviderMatrix } from "../src/sync/index.js";
import {
  buildOpenKodoModel,
  catalogID,
  fetchOpenKodoModels,
  openkodo,
  retiredModelIDs,
  type OpenKodoModel,
} from "../src/sync/providers/openkodo.js";
import { modelMetadata } from "../src/sync/providers/openrouter.js";

// One catalog row with OpenKodo's defaults: a served chat model priced at $2/$10 per 1M tokens.
function model(overrides: Partial<OpenKodoModel> = {}): OpenKodoModel {
  return {
    code: "gpt-6.2-sol",
    provider: "openai",
    kind: "chat",
    is_active: true,
    context_window: 1_048_576,
    max_output: 131_072,
    input_price_micros_per_mtok: 2_000_000,
    output_price_micros_per_mtok: 10_000_000,
    ...overrides,
  };
}

// Rows addressing `openai/<code>` for each code, to drive the retirement guards.
function rows(codes: string[], overrides: Partial<OpenKodoModel> = {}) {
  return codes.map((code) => model({ code, ...overrides }));
}

// `factorBaseModel` drops limits that equal the lab's, so a base_model file's published limit is
// the lab's values plus whatever the file states itself.
function publishedLimit(synced: { limit?: unknown }, baseModel: string) {
  const inherited = modelMetadata(baseModel).limit as Record<string, number>;
  return { ...inherited, ...(synced.limit as Record<string, number> | undefined) };
}

test("OpenKodo is registered for scheduled sync and fetches its public catalog without credentials", async () => {
  expect(syncProviderMatrix().include.some((entry) => entry.provider === openkodo.id)).toBe(true);
  let request: Request | undefined;
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    request = input instanceof Request ? new Request(input, init) : new Request(input.toString(), init);
    return Response.json({ models: [model()] });
  }) as unknown as typeof fetch;
  await fetchOpenKodoModels(fetcher);
  expect(request!.url).toBe("https://api.openkodo.dev/api/public/models");
  expect(request!.headers.get("authorization")).toBeNull();

  const unavailable = (async () => new Response("Unavailable", { status: 503 })) as unknown as typeof fetch;
  await expect(fetchOpenKodoModels(unavailable)).rejects.toThrow(/OpenKodo models request failed: 503/);
});

test("a catalog with fewer usable rows than the floor fails before any write", () => {
  const usable = (count: number) => Array.from({ length: count }, (_, index) => model({ code: `gpt-6.2-sol-${index}` }));
  expect(() => openkodo.parseModels({ models: usable(9) })).toThrow("usable models");
  expect(openkodo.parseModels({ models: usable(10) })).toHaveLength(10);
});

test("video, inactive, wallet-only and unmapped rows pad the list without counting as usable", () => {
  const unusable = [
    // A video row bills per second, not per token, and addresses no chat file.
    model({ code: "sora-3", kind: "video" }),
    // Inactive rows are no longer served.
    model({ code: "gpt-retired", is_active: false }),
    // A video model OpenKodo tags `chat`, priced only outside the public plans.
    model({ code: "veo-4", wallet_only: true }),
    // No lab directory means no file to update.
    model({ code: "mystery-chat", provider: "other" }),
  ];
  const ten = Array.from({ length: 10 }, (_, index) => model({ code: `gpt-6.2-sol-${index}` }));
  // The ten usable rows carry the catalog and the four others ride along untouched.
  expect(openkodo.parseModels({ models: [...ten, ...unusable] })).toHaveLength(14);
});

test("prices use the off-peak base rate and omit an unpublished cache write", () => {
  const { model: synced } = buildOpenKodoModel(
    model({
      input_price_micros_per_mtok: 1_320_000,
      offpeak_input_price_micros_per_mtok: 660_000,
      output_price_micros_per_mtok: 3_960_000,
      offpeak_output_price_micros_per_mtok: 1_980_000,
      cached_input_price_micros_per_mtok: 44_000,
      offpeak_cached_input_price_micros_per_mtok: 22_000,
      // The catalog states 0 for a host that publishes no cache-write rate.
      cache_write_price_micros_per_mtok: 0,
    }),
    { cost: { input: 2, output: 10 } },
    "openai/gpt-6.2-sol",
  );
  const cost = synced.cost!;
  expect(cost.input).toBe(0.66);
  expect(cost.output).toBe(1.98);
  expect(cost.cache_read).toBe(0.022);
  expect("cache_write" in cost).toBe(false);
});

test("the long-context band lands as a context price tier", () => {
  const { model: synced } = buildOpenKodoModel(
    model({
      high_rate_threshold_tokens: 272_000,
      high_input_price_micros_per_mtok: 4_000_000,
      high_output_price_micros_per_mtok: 15_000_000,
      high_cached_input_price_micros_per_mtok: 200_000,
      high_cache_write_price_micros_per_mtok: 5_000_000,
    }),
    { cost: { input: 2, output: 10 } },
    "openai/gpt-6.2-sol",
  );
  expect(synced.cost?.tiers).toEqual([
    { tier: { type: "context", size: 272_000 }, input: 4, output: 15, cache_read: 0.2, cache_write: 5 },
  ]);
});

test("catalog limits are clamped to the lab and each change prints exactly one notice", () => {
  const base = "openai/gpt-6.2-sol";
  // The catalog's window exceeds the lab's; a stale authored context makes the clamp a change.
  // The output already publishes the lab cap, so it is not a change and prints nothing.
  const capped = buildOpenKodoModel(
    model({ context_window: 1_052_672 }),
    { base_model: base, limit: { context: 1_000_000, output: 128_000 }, cost: { input: 2, output: 10 } },
    base,
  );
  expect(capped.notices).toEqual([`OpenKodo ${base}: context capped at 1050000 (catalog lists 1052672).`]);
  expect(publishedLimit(capped.model, base)).toMatchObject({ context: 1_050_000, output: 128_000 });

  // The lab's output cap is below the catalog's: one notice for the lab clamp.
  const outputCapped = buildOpenKodoModel(
    model({ context_window: 1_052_672, max_output: 131_072 }),
    { base_model: base, limit: { context: 1_000_000, output: 131_072 }, cost: { input: 2, output: 10 } },
    base,
  );
  expect(outputCapped.notices).toEqual([
    `OpenKodo ${base}: context capped at 1050000 (catalog lists 1052672).`,
    `OpenKodo ${base}: output capped at 128000 (catalog lists 131072).`,
  ]);
  expect(publishedLimit(outputCapped.model, base)).toMatchObject({ context: 1_050_000, output: 128_000 });

  // A window smaller than the output cap binds below the lab clamp: one notice, naming the
  // context, quoting only the value that gets published.
  const small = buildOpenKodoModel(
    model({ context_window: 100_000, max_output: 131_072 }),
    { base_model: base, limit: { context: 100_000, output: 131_072 }, cost: { input: 2, output: 10 } },
    base,
  );
  expect(small.notices).toEqual([
    `OpenKodo ${base}: output capped at 100000 by the context (catalog lists 131072).`,
  ]);
  expect(publishedLimit(small.model, base)).toMatchObject({ context: 100_000, output: 100_000 });
});

test("a clamp that matches the inherited lab limit is not a change and prints no notice", () => {
  const base = "openai/gpt-6.2-sol";
  // No authored `[limit]`: the file inherits context 1,050,000 and output 128,000, the exact
  // values the catalog's larger window and output cap are clamped to.
  const inherited = buildOpenKodoModel(
    model({ context_window: 1_052_672, max_output: 131_072 }),
    { base_model: base, cost: { input: 2, output: 10 } },
    base,
  );
  expect(inherited.notices).toEqual([]);
  expect(publishedLimit(inherited.model, base)).toMatchObject({ context: 1_050_000, output: 128_000 });

  // The runner hands over the resolved model, so a file that already states the clamped values
  // (or inherits them) sees no notice either.
  const resolved = buildOpenKodoModel(
    model({ context_window: 1_052_672, max_output: 131_072 }),
    { base_model: base, limit: { context: 1_050_000, output: 128_000 }, cost: { input: 2, output: 10 } },
    base,
  );
  expect(resolved.notices).toEqual([]);
});

test("the reasoning price follows the output price only where the file publishes one", () => {
  const priced = buildOpenKodoModel(
    model({ output_price_micros_per_mtok: 3_960_000, offpeak_output_price_micros_per_mtok: 1_980_000 }),
    { cost: { input: 2, output: 10, reasoning: 10 } },
    "openai/gpt-6.2-sol",
  );
  expect(priced.model.cost).toMatchObject({ output: 1.98, reasoning: 1.98 });

  const unpriced = buildOpenKodoModel(
    model({ output_price_micros_per_mtok: 3_960_000 }),
    { cost: { input: 2, output: 10 } },
    "openai/gpt-6.2-sol",
  );
  expect("reasoning" in unpriced.model.cost!).toBe(false);
});

test("catalog IDs normalize any path a glob or a notice hands over", () => {
  // A Windows glob result and a posix one both become the catalog's slash form.
  expect(catalogID("deepseek\\deepseek-v4-pro-0813.toml")).toBe("deepseek/deepseek-v4-pro-0813");
  expect(catalogID("openai/gpt-6.2-sol.toml")).toBe("openai/gpt-6.2-sol");
  // An ID already in catalog form is left alone.
  expect(catalogID("openai/gpt-6.2-sol")).toBe("openai/gpt-6.2-sol");
});

test("a host context smaller than the lab window keeps the lab's input cap and omits nothing", () => {
  // Hy4: the host serves 1,000,000 tokens, below the lab's 1,048,576 window, so the file states
  // the smaller context and inherits the lab's 983,040 input cap. The catalog's 65,536-token
  // output equals the lab's, so nothing about the limit changes.
  const base = "tencent/hy4";
  const { model: synced, notices } = buildOpenKodoModel(
    model({ code: "hy4", provider: "tencent", context_window: 1_000_000, max_output: 65_536 }),
    { base_model: base, limit: { context: 1_000_000, input: 983_040, output: 65_536 }, cost: { input: 0.83, output: 2.5 } },
    base,
  );
  expect(notices).toEqual([]);
  // Only the smaller context is restated; input and output stay inherited from the lab.
  expect(synced.limit).toEqual({ context: 1_000_000 });
  expect(publishedLimit(synced, base)).toMatchObject({ context: 1_000_000, input: 983_040, output: 65_536 });
  // `fitInputToContext` has nothing to drop: the input cap fits the host's context.
  expect("base_model_omit" in synced && synced.base_model_omit !== undefined).toBe(false);
});

test("retirement returns nothing while every local file is addressed", () => {
  const local = ["openai/model-1", "openai/model-2", "openai/model-3", "zhipuai/glm-5.3", "deepseek/deepseek-v4-pro", "tencent/hy4"];
  // `glm` is the catalog slug for the `zhipuai` lab directory.
  const addressed = [
    model({ code: "model-1" }),
    model({ code: "model-2" }),
    model({ code: "model-3" }),
    model({ code: "glm-5.3", provider: "glm" }),
    model({ code: "deepseek-v4-pro", provider: "deepseek" }),
    model({ code: "hy4", provider: "tencent" }),
  ];
  expect(retiredModelIDs(addressed, local)).toEqual([]);
});

test("a truncated catalog refuses to retire anything", () => {
  const local = ["openai/model-1", "openai/model-2", "openai/model-3", "openai/model-4", "openai/model-5", "openai/model-6"];
  expect(() => retiredModelIDs(rows(["model-1", "model-2", "model-3"]), local)).toThrow("truncated");
});

test("retiring more than a third of the files refuses to run", () => {
  const local = ["openai/model-1", "openai/model-2", "openai/model-3", "openai/model-4", "openai/model-5", "openai/model-6"];
  // Six usable rows, but four of the local files have no row: a filtered catalog, not a shrink.
  const catalog = rows(["model-1", "model-2", "model-9", "model-10", "model-11", "model-12"]);
  expect(() => retiredModelIDs(catalog, local)).toThrow("a third");
});

test("retiring down past the file floor refuses to run", () => {
  const local = ["openai/model-1", "openai/model-2", "openai/model-3", "openai/model-4", "openai/model-5", "openai/model-6"];
  const catalog = rows(["model-1", "model-2", "model-3", "model-4", "model-9", "model-10"]);
  expect(() => retiredModelIDs(catalog, local)).toThrow("leaving fewer than 5");
});

test("a local scan below the file floor fails before any comparison", () => {
  // An empty (or short) scan means the run is outside the repo root: protect nothing, delete
  // nothing, and say why.
  expect(() => retiredModelIDs(rows(["model-1", "model-2", "model-3", "model-4", "model-5", "model-6"]), []))
    .toThrow("expected at least 5");
});

test("paths compare case-insensitively, as the runner does for collisions", () => {
  const local = ["openai/Model-1", "openai/model-2", "openai/model-3", "openai/model-4", "openai/model-5", "openai/model-6"];
  // The row's code differs in case from the local path; the file is still addressed.
  const catalog = rows(["model-1", "model-2", "model-3", "model-4", "model-5", "model-6"]);
  expect(retiredModelIDs(catalog, local)).toEqual([]);
});

test("an inactive row still protects the file it names", () => {
  const local = ["openai/model-1", "openai/model-2", "openai/model-3", "openai/model-4", "openai/model-5", "openai/model-6"];
  // model-1 is no longer served, but its row still addresses the file: nothing is retired. The
  // extra row keeps the usable count at the local count so only the retirement is under test.
  const catalog = [
    model({ code: "model-1", is_active: false }),
    ...rows(["model-2", "model-3", "model-4", "model-5", "model-6", "model-9"]),
  ];
  expect(retiredModelIDs(catalog, local)).toEqual([]);
});
