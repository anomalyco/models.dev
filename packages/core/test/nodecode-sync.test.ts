import { expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { groups, providers, syncProvider, syncProviderMatrix, type ExistingModel } from "../src/sync/index.js";
import { buildNodecodeModel, nodecode, nodecodeEntries, parseNodecodePricing } from "../src/sync/providers/nodecode.js";

test("Nodecode is registered for scheduled sync and in the direct group", () => {
  expect(syncProviderMatrix().include.some((entry) => entry.provider === nodecode.id)).toBe(true);
  expect(providers.nodecode).toBe(nodecode);
  expect(groups.direct).toContain("nodecode");
});

const pricingDoc = [
  "## What a call costs",
  "",
  "| Model | Cached input | Input | Output |",
  "| --- | --- | --- | --- |",
  "| Cyber v1 | 0.009 | 0.33 | 1.32 |",
  "| Decide v1 | 0.04 | 0.04 | Free |",
  "| Image v1 | 0.04 an image | | |",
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

test("Nodecode parses prices from pricing.md and skips image rows", () => {
  const prices = parseNodecodePricing(pricingDoc);
  expect(prices.get("cyber v1")).toEqual({ input: 0.33, output: 1.32, cacheRead: 0.009 });
  expect(prices.get("decide v1")).toEqual({ input: 0.04, output: 0, cacheRead: 0.04 });
  expect(prices.has("image v1")).toBe(false);
});

test("Nodecode accepts live API prices equal to pricing.md and filters non-chat/classifier models", () => {
  const entries = nodecodeEntries(sampleModels(1), pricingDoc);
  expect(entries).toEqual([
    {
      id: "nodecode-cyber-v1",
      limit: { context: 1_048_576, output: 131_072 },
      price: { input: 0.33, output: 1.32, cacheRead: 0.009 },
      longContext: { overTokens: 262_144, cachedInputTimes: 4 },
    },
  ]);
});

test("Nodecode keeps a chat model's file prices and says why when pricing.md or /v1/models can't check them", () => {
  const renamed = sampleModels(1).map((model) => (model.id === "nodecode-cyber-v1" ? { ...model, name: "Cyber v2 (security model)" } : model));
  const [noRow] = nodecodeEntries(renamed, pricingDoc);
  expect(noRow).toEqual({ id: "nodecode-cyber-v1", limit: { context: 1_048_576, output: 131_072 }, unpriced: 'pricing.md has no row named "cyber v2"' });
  const unpriced = sampleModels(1).map((model) => (model.id === "nodecode-cyber-v1" ? { ...model, pricing: undefined } : model));
  expect(nodecodeEntries(unpriced, pricingDoc)[0]?.unpriced).toBe("/v1/models lists no pricing for it");
  const translated = nodecode.translateModel(noRow!, {
    existing: () => undefined,
    authored: () => ({ id: "nodecode-cyber-v1", cost: { input: 0.33, output: 1.32 } }) as unknown as ExistingModel,
  });
  expect(translated && "notices" in translated ? translated.notices : undefined).toEqual([
    'Nodecode `nodecode-cyber-v1` keeps its file\'s prices: pricing.md has no row named "cyber v2"',
  ]);
});

test("Nodecode refuses a long_context band carrying a price the sync can't apply", () => {
  const band = sampleModels(1).map((model) =>
    model.id === "nodecode-cyber-v1"
      ? { ...model, pricing: { ...model.pricing, long_context: { over_tokens: 262_144, cached_input_times: 4, input_times: 2 } } }
      : model,
  );
  expect(() => nodecodeEntries(band, pricingDoc)).toThrow(/input_times/);
});

test("Nodecode refuses live /v1/models prices that differ from pricing.md, a halved one included", () => {
  for (const mult of [0.5, 0.75, 2]) {
    expect(() => nodecodeEntries(sampleModels(mult), pricingDoc)).toThrow(/pricing mismatch/);
  }
});

test("Nodecode build updates limits, base prices and the long-context band, preserving authored fields", () => {
  const [entry] = nodecodeEntries(sampleModels(1), pricingDoc);
  const authored = {
    id: "nodecode-cyber-v1",
    base_model: "deepseek/deepseek-v4.1-flash-1017",
    name: "Cyber v1",
    cost: { input: 0.5, output: 2.0, cache_read: 0.01 },
    limit: { context: 128_000, output: 8_192 },
  } as unknown as ExistingModel;
  const built = buildNodecodeModel(entry!, authored) as unknown as ExistingModel;
  expect(built.cost).toEqual({
    input: 0.33,
    output: 1.32,
    cache_read: 0.009,
    tiers: [{ tier: { type: "context", size: 262_144 }, input: 0.33, output: 1.32, cache_read: 0.036 }],
  });
  expect(built.limit).toEqual({ context: 1_048_576, output: 131_072 });
  expect((built as Record<string, unknown>).name).toBe("Cyber v1");
});

const repoRoot = path.join(import.meta.dirname, "..", "..", "..");

// A scratch catalog holding the real Cyber v1 file and the lab file its base_model names.
async function cyberCatalog() {
  const root = await mkdtemp(path.join(tmpdir(), "models-dev-nodecode-"));
  const modelsDir = path.join(root, "providers", "nodecode", "models");
  const file = path.join(modelsDir, "nodecode-cyber-v1.toml");
  const source = await readFile(path.join(repoRoot, "providers", "nodecode", "models", "nodecode-cyber-v1.toml"), "utf8");
  const base = /^base_model = "([^"]+)"/m.exec(source)?.[1];
  if (base !== undefined) {
    const lab = path.join("models", `${base}.toml`);
    await mkdir(path.dirname(path.join(root, lab)), { recursive: true });
    await copyFile(path.join(repoRoot, lab), path.join(root, lab));
  }
  await mkdir(modelsDir, { recursive: true });
  await Bun.write(file, source);
  return { modelsDir, file, source };
}

const cyberFeed = (price: { input: number; cacheRead: number; output: number }, band = true) => ({
  models: {
    object: "list",
    data: [
      {
        ...sampleModels(1)[0]!,
        pricing: {
          input_per_million: price.input,
          cached_input_per_million: price.cacheRead,
          output_per_million: price.output,
          currency: "usd",
          ...(band ? { long_context: { over_tokens: 262_144, cached_input_times: 4 } } : {}),
        },
      },
    ],
  },
  pricing: [
    "| Model | Cached input | Input | Output |",
    "| --- | --- | --- | --- |",
    `| Cyber v1 | ${price.cacheRead} | ${price.input} | ${price.output} |`,
  ].join("\n"),
});

test("Nodecode leaves the real Cyber v1 file unchanged at the prices it already holds", async () => {
  const { modelsDir, file, source } = await cyberCatalog();
  const result = await syncProvider(
    { ...nodecode, modelsDir, fetchModels: async () => cyberFeed({ input: 0.33, cacheRead: 0.009, output: 1.32 }) },
    { openIssues: false },
  );
  expect(result.updated).toBe(0);
  expect(await readFile(file, "utf8")).toBe(source);
});

test("Nodecode moves the real Cyber v1 file's long-context cache band with a base price change", async () => {
  const { modelsDir, file } = await cyberCatalog();
  const result = await syncProvider(
    { ...nodecode, modelsDir, fetchModels: async () => cyberFeed({ input: 0.4, cacheRead: 0.01, output: 1.6 }) },
    { openIssues: false },
  );
  expect(result.updated).toBe(1);
  const text = (Bun.TOML.parse(await readFile(file, "utf8")) as { cost: { text: unknown } }).cost.text;
  expect(text).toEqual({
    input: { price: 0.4, cache: { read: 0.01 }, overrides: [{ when: { context: { gt: 262_144 } }, cache: { read: 0.04 } }] },
    output: { price: 1.6 },
  });
});

test("Nodecode drops the real Cyber v1 file's long-context band when /v1/models stops listing one", async () => {
  const { modelsDir, file } = await cyberCatalog();
  const result = await syncProvider(
    { ...nodecode, modelsDir, fetchModels: async () => cyberFeed({ input: 0.33, cacheRead: 0.009, output: 1.32 }, false) },
    { openIssues: false },
  );
  expect(result.updated).toBe(1);
  const written = await readFile(file, "utf8");
  expect(written).not.toContain("[[cost.text.input.overrides]]");
  expect((Bun.TOML.parse(written) as { cost: { text: unknown } }).cost.text).toEqual({
    input: { price: 0.33, cache: { read: 0.009 } },
    output: { price: 1.32 },
  });
});

test("Nodecode refuses live prices that are not in USD", () => {
  const euro = sampleModels(1).map((model) =>
    model.id === "nodecode-cyber-v1" ? { ...model, pricing: { ...model.pricing, currency: "eur" } } : model,
  );
  expect(() => nodecodeEntries(euro, pricingDoc)).toThrow(/eur, not USD/);
  const upper = sampleModels(1).map((model) =>
    model.id === "nodecode-cyber-v1" ? { ...model, pricing: { ...model.pricing, currency: "USD" } } : model,
  );
  expect(nodecodeEntries(upper, pricingDoc)).toHaveLength(1);
});
