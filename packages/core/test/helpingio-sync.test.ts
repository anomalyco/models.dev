import { expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { syncProvider } from "../src/sync/index.js";
import { buildHelpingioModel, helpingio, HelpingioModel, HelpingioResponse } from "../src/sync/providers/helpingio.js";

const NOW = new Date("2026-12-16T00:00:00Z");

const lab = {
  modalities: { input: ["text", "image/png"], output: ["text"] },
  capabilities: { reasoning: { supported: true } },
  limit: { context: 1_000_000, output: 64_000 },
};

const model = (fields: Record<string, unknown> = {}) =>
  HelpingioModel.parse({
    id: "anthropic/claude-sonnet-5-5",
    name: "Claude Sonnet 5.5",
    context_window: 1_000_000,
    max_output_tokens: 64_000,
    reasoning_efforts: ["low", "medium", "high"],
    input_types: ["text", "image/png"],
    structured_output: true,
    pricing: {
      unit: "credits_per_million_tokens",
      entries: [{
        conditions: {},
        prices: { input: "3", output: "15", cache_read: "0.3", cache_write: "3.75", cache_write_1h: "6" },
      }],
    },
    ...fields,
  });

const entries = (...list: Array<Record<string, unknown>>) => ({
  pricing: { unit: "credits_per_million_tokens", entries: list },
});

test("writes only what differs from the lab file", () => {
  const { v2 } = buildHelpingioModel(model(), lab, NOW);
  expect(v2).toEqual({
    schema: 2,
    base_model: "anthropic/claude-sonnet-5-5",
    capabilities: {
      reasoning: { supported: true, effort: ["low", "medium", "high"] },
      structured_output: true,
      cache: { implicit: { ttl: ["5m", "1h"] } },
    },
    cost: {
      text: {
        input: { price: 3, cache: { read: 0.3, write: { "5m": 3.75, "1h": 6 } } },
        output: { price: 15 },
      },
    },
  });
});

test("states limits and input types that differ from the lab file", () => {
  const { v2 } = buildHelpingioModel(
    model({ max_output_tokens: 32_000, input_types: ["text", "image/png", "application/pdf"] }),
    lab,
    NOW,
  );
  expect(v2.limit).toEqual({ output: 32_000 });
  expect(v2.modalities).toEqual({ input: ["text", "image/png", "application/pdf"], output: ["text"] });
});

test("a long-prompt price becomes a context override", () => {
  const { v2 } = buildHelpingioModel(
    model(entries(
      { conditions: {}, prices: { input: "5", output: "30", cache_read: "0.5" } },
      { conditions: { prompt_tokens_above: 272_000 }, prices: { input: "10", output: "45", cache_read: "1" } },
    )),
    lab,
    NOW,
  );
  expect(v2.cost).toEqual({
    text: {
      input: {
        price: 5,
        cache: { read: 0.5 },
        overrides: [{ when: { context: { gt: 272_000 } }, price: 10, cache: { read: 1 } }],
      },
      output: { price: 30, overrides: [{ when: { context: { gt: 272_000 } }, price: 45 }] },
    },
  });
});

test("a scheduled price change becomes a dated multiplier", () => {
  const synced = buildHelpingioModel(
    model(entries(
      { conditions: {}, effective_until: "2027-01-01T00:00:00Z", prices: { input: "0.75", output: "3.75", cache_read: "0.075" } },
      { conditions: {}, effective_from: "2027-01-01T00:00:00Z", prices: { input: "1.5", output: "7.5", cache_read: "0.15" } },
    )),
    lab,
    NOW,
  );
  expect((synced.v2.cost as { multipliers: unknown }).multipliers)
    .toEqual([{ when: { date: { gte: "2027-01-01" } }, factor: 2 }]);
  expect(synced.header).toContain("# From 2027-01-01 every price is multiplied by 2");
});

test("refuses a scheduled change that is not one factor", () => {
  const uneven = model(entries(
    { conditions: {}, effective_until: "2027-01-01T00:00:00Z", prices: { input: "1", output: "4" } },
    { conditions: {}, effective_from: "2027-01-01T00:00:00Z", prices: { input: "2", output: "6" } },
  ));
  expect(() => buildHelpingioModel(uneven, lab, NOW)).toThrow("not one factor");
});

test("a cached token billed at the input price is no cache", () => {
  const { v2 } = buildHelpingioModel(
    model(entries({ conditions: {}, prices: { input: "30", output: "180", cache_read: "30" } })),
    lab,
    NOW,
  );
  expect((v2.capabilities as { cache: unknown }).cache).toBe(false);
  expect((v2.cost as { text: { input: unknown } }).text.input).toEqual({ price: 30 });
});

test("none alone is reasoning off", () => {
  const off = buildHelpingioModel(model({ reasoning_efforts: ["none"] }), lab, NOW);
  expect((off.v2.capabilities as { reasoning: unknown }).reasoning).toEqual({ supported: false });
  expect(off.header).toContain("# Reasoning: off on this endpoint.");
  const plain = { ...lab, capabilities: { reasoning: { supported: false } } };
  const unchanged = buildHelpingioModel(model({ reasoning_efforts: ["none"] }), plain, NOW);
  expect((unchanged.v2.capabilities as { reasoning?: unknown }).reasoning).toBeUndefined();
  expect(unchanged.header).not.toContain("# Reasoning");
});

test("a model is deprecated only once it is no longer served", () => {
  const upcoming = buildHelpingioModel(model({ available_until: "2027-01-14T00:00:00Z" }), lab, NOW);
  expect(upcoming.v2.status).toBeUndefined();
  expect(upcoming.header).toContain("# Shutdown: GET /models states it stops being served on 2027-01-14.");
  const past = buildHelpingioModel(model({ available_until: "2026-12-01T00:00:00Z" }), lab, NOW);
  expect(past.v2.status).toBe("deprecated");
});

test("rejects a price that is not a plain decimal", () => {
  const bad = entries({ conditions: {}, prices: { input: "free", output: "15" } });
  expect(HelpingioModel.safeParse({ ...model(), ...bad }).success).toBe(false);
});

test("refuses a list too short to tell a dropped model from a truncated one", () => {
  expect(() => helpingio.parseModels({ models: [model()] })).toThrow("below the 20 needed");
  expect(() => helpingio.parseModels({ models: [] })).toThrow("below the 20 needed");
});

test("reads lab files from the catalog root it is given", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "helpingio-sync-"));
  try {
    const modelsDir = path.join(root, "providers/helpingio/models");
    await mkdir(modelsDir, { recursive: true });
    await copyFile("providers/helpingio/provider.toml", path.join(root, "providers/helpingio/provider.toml"));
    // This root's lab file states a smaller output limit than the repository's, and has no openai lab files.
    await mkdir(path.join(root, "models/anthropic"), { recursive: true });
    const lab = await Bun.file("models/anthropic/claude-sonnet-5-5.toml").text();
    await writeFile(path.join(root, "models/anthropic/claude-sonnet-5-5.toml"), lab.replace(/^output = [\d_]+$/m, "output = 32_000"));
    const provider = {
      ...helpingio,
      modelsDir,
      fetchModels: async () => ({ models: [model({ max_output_tokens: 32_000 }), model({ id: "openai/gpt-5.5" })] }),
      parseModels: (raw: unknown) => HelpingioResponse.parse(raw).models,
    };
    const result = await syncProvider(provider, { openIssues: false, dir: root });
    expect(result.created).toBe(1);
    expect(await readdir(modelsDir)).toEqual(["anthropic"]);
    const content = await Bun.file(path.join(modelsDir, "anthropic/claude-sonnet-5-5.toml")).text();
    expect(content).toContain('base_model = "anthropic/claude-sonnet-5-5"');
    expect(content).not.toContain("[limit]");
    expect((await syncProvider(provider, { openIssues: false, dir: root })).unchanged).toBe(1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
