import { expect, test } from "bun:test";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { syncProvider, type ExistingModel } from "../src/sync/index.js";
import { MissingReasoningOptionsError } from "../src/sync/missing-reasoning-options.js";
import {
  beatapi,
  BeatApiPricingResponse,
  buildBeatApiModel,
  buildBeatApiV2Set,
  parseBeatApiGroupCost,
  parseBeatApiModels,
  type BeatApiPricingGroup,
} from "../src/sync/providers/beatapi.js";
import fixture from "./fixtures/beatapi-pricing.json";

const REPO_ROOT = path.join(import.meta.dirname, "..", "..", "..");

function groupById(id: string): BeatApiPricingGroup {
  const found = parseBeatApiModels(fixture).find((group) => group.model === id);
  if (found === undefined) throw new Error(`Missing fixture group: ${id}`);
  return found;
}

function authored(overrides: Record<string, unknown> = {}): ExistingModel {
  return {
    base_model: "anthropic/claude-opus-5-5",
    reasoning_options: [{ type: "effort", values: ["low", "medium", "high", "xhigh", "max"] }],
    cost: { input: 99, output: 99 },
    ...overrides,
  } as ExistingModel;
}

test("parseBeatApiModels filters to text models and rejects non-text categories", () => {
  const parsed = parseBeatApiModels(fixture);
  const ids = parsed.map((group) => group.model);

  expect(ids).toContain("claude-opus-5-5");
  expect(ids).toContain("gpt-6.3-astra");
  expect(ids).not.toContain("Nano Banana");
});

test("parseBeatApiGroupCost parses 5m/1h cache writes and long-context tiers", () => {
  const haiku = parseBeatApiGroupCost(groupById("claude-haiku-5-5"));
  expect(haiku).toEqual({
    input: 0.035,
    output: 0.175,
    cacheRead: 0.0035,
    cacheWrite: 0.04375,
    cacheWrite1h: 0.07,
    tiers: [
      {
        size: 100_000,
        input: 0.175,
        output: 0.875,
        cacheRead: 0.0175,
        cacheWrite: 0.21875,
        cacheWrite1h: 0.35,
      },
    ],
  });

  const astra = parseBeatApiGroupCost(groupById("gpt-6.3-astra"));
  expect(astra).toEqual({
    input: 2,
    output: 10,
    cacheRead: 0.1,
    cacheWrite: 2.5,
    tiers: [
      {
        size: 272_000,
        input: 4,
        output: 15,
        cacheRead: 0.2,
        cacheWrite: 5,
      },
    ],
  });

  const grok = parseBeatApiGroupCost(groupById("grok-4.7"));
  expect(grok).toEqual({
    input: 0.7,
    output: 2.1,
    cacheRead: 0.175,
    tiers: [
      {
        size: 200_000,
        input: 1.4,
        output: 4.2,
        cacheRead: 0.35,
      },
    ],
  });
});

test("buildBeatApiModel preserves hand-authored base_model, reasoning controls and limits", () => {
  const parsed = parseBeatApiGroupCost(groupById("claude-opus-5-5"));
  const existing = authored({ limit: { output: 128_000 } });
  const built = buildBeatApiModel(parsed, existing);

  expect(built).toMatchObject({
    base_model: "anthropic/claude-opus-5-5",
    reasoning_options: [{ type: "effort", values: ["low", "medium", "high", "xhigh", "max"] }],
    limit: { output: 128_000 },
    cost: {
      input: 1.4,
      output: 7,
      cache_read: 0.07,
      cache_write: 1.75,
    },
  });

  const v2Set = buildBeatApiV2Set(parsed);
  expect(v2Set).toEqual({
    "cost.text.input.cache.write": { "5m": 1.75, "1h": 2.8 },
  });
});

test("translateModel throws MissingReasoningOptionsError when a cataloged reasoning model lacks controls", () => {
  const model = groupById("claude-opus-5-5");

  expect(() =>
    beatapi.translateModel(model, {
      authored: () => ({ base_model: "anthropic/claude-opus-5-5", cost: { input: 1.4, output: 7 } } as ExistingModel),
      existing: () => ({ base_model: "anthropic/claude-opus-5-5", reasoning: true } as ExistingModel),
    }),
  ).toThrow(MissingReasoningOptionsError);
});

test("translateModel fails closed by throwing on malformed pricing rows instead of returning undefined", () => {
  const broken: BeatApiPricingGroup = {
    model: "claude-opus-5-5",
    category: "text",
    specs: [{ id: "claude-opus-5-5-input", spec: "Input · per 1M tokens", beatapiUsd: 1.4 }],
  };

  expect(() =>
    beatapi.translateModel(broken, {
      authored: () => authored(),
      existing: () => authored({ reasoning: true }),
    }),
  ).toThrow(/missing base input or output pricing/i);

  const unknownLongContext: BeatApiPricingGroup = {
    model: "claude-opus-5-5",
    category: "text",
    specs: [
      { id: "claude-opus-5-5-input", spec: "Input · per 1M tokens", beatapiUsd: 1.4 },
      { id: "claude-opus-5-5-output", spec: "Output · per 1M tokens", beatapiUsd: 7 },
      { id: "claude-opus-5-5-long-context-input", spec: "Input · long_context", beatapiUsd: 2.8 },
    ],
  };

  expect(() =>
    beatapi.translateModel(unknownLongContext, {
      authored: () => authored(),
      existing: () => authored({ reasoning: true }),
    }),
  ).toThrow(/Unknown long-context threshold/i);
});

test("parseBeatApiModels rejects non-USD, empty, or duplicate inventories", () => {
  expect(() =>
    BeatApiPricingResponse.parse({
      data: { currency: "EUR", groups: fixture.data.groups },
    }),
  ).toThrow();

  expect(() =>
    parseBeatApiModels({
      data: { currency: "USD", groups: [{ model: "Nano Banana", category: "image", specs: [{ id: "nb-1", spec: "1 image", beatapiUsd: 0.015 }] }] },
    }),
  ).toThrow(/no text models/i);

  const dupGroup = groupById("claude-opus-5-5");
  expect(() =>
    parseBeatApiModels({
      data: { currency: "USD", groups: [dupGroup, dupGroup] },
    }),
  ).toThrow(/Duplicate BeatAPI model ID/i);
});

test("sourceID skips moderation-only text entries and reports uncataloged chat models", () => {
  expect(beatapi.sourceID(groupById("beat-moderation-2.0"))).toBeUndefined();
  expect(beatapi.sourceID(groupById("claude-opus-5"))).toBe("claude-opus-5");
});

test("end-to-end sync updates prices, preserves headers/controls/base_model, and is idempotent on second run", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "beatapi-sync-test-"));
  try {
    await cp(path.join(REPO_ROOT, "models"), path.join(dir, "models"), { recursive: true });
    await cp(path.join(REPO_ROOT, "providers", "beatapi"), path.join(dir, "providers", "beatapi"), { recursive: true });

    const modelsDir = path.join(dir, "providers", "beatapi", "models");
    const haikuPath = path.join(modelsDir, "claude-haiku-5-5.toml");
    const originalHaiku = await readFile(haikuPath, "utf8");

    // Mutate a price to verify sync updates both v1 cost and v2 1h cache write TTLs while preserving headers & controls.
    const staleHaiku = originalHaiku
      .replace("price = 0.035", "price = 0.09")
      .replace('"1h" = 0.07', '"1h" = 0.18')
      .replace('"1h" = 0.35', '"1h" = 0.9');
    await writeFile(haikuPath, staleHaiku);

    const provider = {
      ...beatapi,
      modelsDir,
      async fetchModels() {
        return fixture;
      },
    };

    const first = await syncProvider(provider, { dir });
    expect(first.created).toBe(0);
    expect(first.deleted).toBe(0);
    expect(first.updated).toBe(1);
    expect(first.unchanged).toBe(13);

    const updatedHaiku = await readFile(haikuPath, "utf8");
    expect(updatedHaiku).toContain("# Toggle: thinking.type = adaptive|disabled");
    expect(updatedHaiku).toContain('base_model = "anthropic/claude-haiku-5-5"');
    expect(updatedHaiku).toContain('reasoning = { supported = true, toggle = true, effort = ["low", "medium", "high", "xhigh", "max"] }');
    expect(updatedHaiku).toContain("price = 0.035");
    expect(updatedHaiku).toContain('write = { "5m" = 0.04375, "1h" = 0.07 }');
    expect(updatedHaiku).toContain('write = { "5m" = 0.21875, "1h" = 0.35 }');

    // Second run must be completely clean (zero diff).
    const second = await syncProvider(provider, { dir });
    expect(second.status).toBe("unchanged");
    expect(second.created).toBe(0);
    expect(second.updated).toBe(0);
    expect(second.deleted).toBe(0);
    expect(second.unchanged).toBe(14);

    // Malformed upstream row for a cataloged model must keep the file and delete nothing.
    const brokenFixture = structuredClone(fixture);
    const opus = brokenFixture.data.groups.find((g) => g.model === "claude-opus-5-5")!;
    opus.specs = opus.specs.filter((s) => !s.id.endsWith("-output"));

    const failClosed = await syncProvider(
      {
        ...beatapi,
        modelsDir,
        async fetchModels() {
          return brokenFixture;
        },
      },
      { dir },
    );
    expect(failClosed.deleted).toBe(0);
    expect(failClosed.notices.some((notice) => notice.includes("claude-opus-5-5"))).toBe(true);
    expect(await readFile(path.join(modelsDir, "claude-opus-5-5.toml"), "utf8")).toContain("price = 1.4");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("tier cache-write downgrades 5m/1h map to scalar when 1h is removed and clears write when cache-write is removed", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "beatapi-sync-tier-drop-"));
  try {
    await cp(path.join(REPO_ROOT, "models"), path.join(dir, "models"), { recursive: true });
    await cp(path.join(REPO_ROOT, "providers", "beatapi"), path.join(dir, "providers", "beatapi"), { recursive: true });

    const modelsDir = path.join(dir, "providers", "beatapi", "models");
    const haikuPath = path.join(modelsDir, "claude-haiku-5-5.toml");

    // Step 1: upstream drops long-context-cache-write-1h while keeping 5m cache-write.
    const withoutTier1h = structuredClone(fixture);
    const haikuNo1h = withoutTier1h.data.groups.find((g) => g.model === "claude-haiku-5-5")!;
    haikuNo1h.specs = haikuNo1h.specs.filter((s) => s.id !== "claude-haiku-5-5-long-context-cache-write-1h");

    const step1 = await syncProvider(
      { ...beatapi, modelsDir, async fetchModels() { return withoutTier1h; } },
      { dir },
    );
    expect(step1.updated).toBe(1);
    const afterNo1h = await readFile(haikuPath, "utf8");
    expect(afterNo1h).toContain('write = { "5m" = 0.04375, "1h" = 0.07 }');
    expect(afterNo1h).toContain("cache = { read = 0.0175, write = 0.21875 }");
    expect(afterNo1h).not.toContain('"1h" = 0.35');

    // Step 2: upstream also drops long-context-cache-write completely.
    const withoutTierWrite = structuredClone(withoutTier1h);
    const haikuNoWrite = withoutTierWrite.data.groups.find((g) => g.model === "claude-haiku-5-5")!;
    haikuNoWrite.specs = haikuNoWrite.specs.filter((s) => s.id !== "claude-haiku-5-5-long-context-cache-write");

    const step2 = await syncProvider(
      { ...beatapi, modelsDir, async fetchModels() { return withoutTierWrite; } },
      { dir },
    );
    expect(step2.updated).toBe(1);
    const afterNoWrite = await readFile(haikuPath, "utf8");
    expect(afterNoWrite).toContain("cache = { read = 0.0175 }");
    expect(afterNoWrite).not.toContain("0.21875");

    // Step 3: repeat sync must be idempotent (0 diff).
    const step3 = await syncProvider(
      { ...beatapi, modelsDir, async fetchModels() { return withoutTierWrite; } },
      { dir },
    );
    expect(step3.status).toBe("unchanged");
    expect(step3.updated).toBe(0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("buildBeatApiModel and end-to-end sync preserve hand-authored cost subfields while clearing removed synced cost fields", async () => {
  const opusParsed = parseBeatApiGroupCost(groupById("claude-opus-5-5"));
  const withoutCacheFields = { ...opusParsed, cacheRead: undefined, cacheWrite: undefined, cacheWrite1h: undefined };

  // Unit check: hand-authored cost subfields (reasoning, input_audio, output_audio) survive while removed synced fields (cache_read, cache_write, tiers) are cleared.
  const built = buildBeatApiModel(
    withoutCacheFields,
    authored({
      cost: {
        input: 99,
        output: 99,
        reasoning: 0.99,
        input_audio: 3.5,
        output_audio: 6.25,
        cache_read: 0.5,
        cache_write: 2.5,
        tiers: [{ tier: { type: "context", size: 200_000 }, input: 10, output: 20 }],
      },
    }),
  );

  expect(built.cost).toEqual({
    input: 1.4,
    output: 7,
    reasoning: 0.99,
    input_audio: 3.5,
    output_audio: 6.25,
  });
  expect(built.cost).not.toHaveProperty("cache_read");
  expect(built.cost).not.toHaveProperty("cache_write");
  expect(built.cost).not.toHaveProperty("tiers");

  // Multi-tier reordering + tier-level hand-authored subfields & cache_read removal.
  const reorderedBuilt = buildBeatApiModel(
    {
      input: 1,
      output: 5,
      tiers: [
        { size: 100_000, input: 2, output: 8 },
        { size: 272_000, input: 4, output: 12, cacheRead: 0.2 },
      ],
    },
    authored({
      cost: {
        input: 99,
        output: 99,
        reasoning: 0.5,
        output_audio: 7.5,
        tiers: [
          {
            tier: { type: "context", size: 272_000 },
            input: 40,
            output: 120,
            reasoning: 2.2,
            output_audio: 8.8,
            cache_read: 9.9,
            cache_write: 19.9,
          },
          {
            tier: { type: "context", size: 100_000 },
            input: 20,
            output: 80,
            reasoning: 1.1,
            input_audio: 4.4,
            cache_read: 0.5,
            cache_write: 1.5,
          },
        ],
      },
    }),
  );
  expect(reorderedBuilt.cost).toEqual({
    input: 1,
    output: 5,
    reasoning: 0.5,
    output_audio: 7.5,
    tiers: [
      {
        tier: { type: "context", size: 100_000 },
        input: 2,
        output: 8,
        reasoning: 1.1,
        input_audio: 4.4,
      },
      {
        tier: { type: "context", size: 272_000 },
        input: 4,
        output: 12,
        reasoning: 2.2,
        output_audio: 8.8,
        cache_read: 0.2,
      },
    ],
  });
  expect(reorderedBuilt.cost?.tiers?.[0]).not.toHaveProperty("cache_read");
  expect(reorderedBuilt.cost?.tiers?.[0]).not.toHaveProperty("cache_write");
  expect(reorderedBuilt.cost?.tiers?.[1]).not.toHaveProperty("cache_write");

  // Unit check: buildBeatApiV2Set only mutates plain context-only overrides, leaving compound/bounded overrides untouched.
  const haikuNoTierWrite = {
    ...parseBeatApiGroupCost(groupById("claude-haiku-5-5")),
    tiers: [
      {
        size: 100_000,
        input: 0.175,
        output: 0.875,
        cacheRead: 0.0175,
      },
    ],
  };
  const v2Set = buildBeatApiV2Set(haikuNoTierWrite);
  const patchOverrides = v2Set?.["cost.text.input.overrides"] as (current: unknown) => unknown[];
  expect(typeof patchOverrides).toBe("function");

  const compoundRegionOverride = {
    when: { context: { gt: 100_000 }, region: { equals: "eu" } },
    price: 0.9,
    cache: { read: 0.05, write: 0.99 },
  };
  const boundedContextOverride = {
    when: { context: { gt: 100_000, lte: 200_000 } },
    price: 0.8,
    cache: { write: 0.88 },
  };
  const plainContextOverride = {
    when: { context: { gt: 100_000 } },
    price: 0.175,
    cache: { read: 0.0175, write: { "5m": 0.21875, "1h": 0.35 } },
  };
  const patchedOverrides = patchOverrides([
    plainContextOverride,
    compoundRegionOverride,
    boundedContextOverride,
  ]);
  expect(patchedOverrides).toEqual([
    { when: { context: { gt: 100_000 } }, price: 0.175, cache: { read: 0.0175 } },
    compoundRegionOverride,
    boundedContextOverride,
  ]);

  // End-to-end sync check: hand-authored reasoning & audio prices survive, removed cache_read/cache_write are cleared,
  // and compound context+region overrides are preserved untouched.
  const dir = await mkdtemp(path.join(tmpdir(), "beatapi-sync-cost-preserve-"));
  try {
    await cp(path.join(REPO_ROOT, "models"), path.join(dir, "models"), { recursive: true });
    await cp(path.join(REPO_ROOT, "providers", "beatapi"), path.join(dir, "providers", "beatapi"), { recursive: true });

    const modelsDir = path.join(dir, "providers", "beatapi", "models");
    const opusPath = path.join(modelsDir, "claude-opus-5-5.toml");
    const originalOpus = await readFile(opusPath, "utf8");

    // Add hand-authored reasoning output cost, audio output cost, and stale price so sync rewrites cost.
    const withAuthoredCosts =
      originalOpus.replace(
        "[cost.text.output]\nprice = 7",
        "[cost.text.output]\nprice = 9.5\nreasoning = 0.99",
      ) + "\n[cost.audio.output]\nprice = 6.25\n";
    expect(withAuthoredCosts).not.toBe(originalOpus);
    await writeFile(opusPath, withAuthoredCosts);

    // Add a compound context+region override to claude-haiku-5-5.toml.
    const haikuPath = path.join(modelsDir, "claude-haiku-5-5.toml");
    const originalHaiku = await readFile(haikuPath, "utf8");
    const withCompoundOverride = originalHaiku.replace(
      "[cost.text.output]",
      '[[cost.text.input.overrides]]\nwhen = { context = { gt = 100_000 }, region = { equals = "eu" } }\nprice = 0.9\ncache = { read = 0.05, write = 0.99 }\n\n[cost.text.output]',
    );
    expect(withCompoundOverride).not.toBe(originalHaiku);
    await writeFile(haikuPath, withCompoundOverride);

    const mutatedFixture = structuredClone(fixture);
    const opusGroup = mutatedFixture.data.groups.find((g) => g.model === "claude-opus-5-5")!;
    opusGroup.specs = opusGroup.specs.filter(
      (s) =>
        s.id !== "claude-opus-5-5-cached-input" &&
        s.id !== "claude-opus-5-5-cache-write" &&
        s.id !== "claude-opus-5-5-cache-write-1h",
    );
    const haikuGroup = mutatedFixture.data.groups.find((g) => g.model === "claude-haiku-5-5")!;
    haikuGroup.specs = haikuGroup.specs.filter(
      (s) =>
        s.id !== "claude-haiku-5-5-long-context-cached-input" &&
        s.id !== "claude-haiku-5-5-long-context-cache-write" &&
        s.id !== "claude-haiku-5-5-long-context-cache-write-1h",
    );

    const synced = await syncProvider(
      { ...beatapi, modelsDir, async fetchModels() { return mutatedFixture; } },
      { dir },
    );
    expect(synced.updated).toBe(2);
    expect(synced.deleted).toBe(0);

    const updatedOpus = await readFile(opusPath, "utf8");
    expect(updatedOpus).toContain("[cost.text.input]\nprice = 1.4\n\n[cost.text.output]");
    expect(updatedOpus).toContain("price = 7");
    expect(updatedOpus).toContain("reasoning = 0.99");
    expect(updatedOpus).toContain("[cost.audio.output]\nprice = 6.25");
    expect(updatedOpus).not.toContain("0.07");
    expect(updatedOpus).not.toContain("1.75");
    expect(updatedOpus).not.toContain("2.8");

    const updatedHaiku = await readFile(haikuPath, "utf8");
    expect(updatedHaiku).toContain('when = { context = { gt = 100_000 }, region = { equals = "eu" } }');
    expect(updatedHaiku).toContain("price = 0.9");
    expect(updatedHaiku).toContain("cache = { read = 0.05, write = 0.99 }");
    expect(updatedHaiku).not.toContain("0.0175");
    expect(updatedHaiku).not.toContain("0.21875");
    expect(updatedHaiku).not.toContain("0.35");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("end-to-end sync preserves V2 non-text cost sections including audio unit and tier overrides", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "beatapi-sync-v2-audio-preserve-"));
  try {
    await cp(path.join(REPO_ROOT, "models"), path.join(dir, "models"), { recursive: true });
    await cp(path.join(REPO_ROOT, "providers", "beatapi"), path.join(dir, "providers", "beatapi"), { recursive: true });

    const modelsDir = path.join(dir, "providers", "beatapi", "models");
    const opusPath = path.join(modelsDir, "claude-opus-5-5.toml");
    const originalOpus = await readFile(opusPath, "utf8");

    // Mutate text input price so sync rewrites the file, and add V2 audio pricing with non-token unit and overrides.
    const withV2Audio =
      originalOpus.replace("[cost.text.input]\nprice = 1.4", "[cost.text.input]\nprice = 2.9") +
      "\n[cost.audio.input]\n" +
      'unit = "minute"\n' +
      "price = 0.06\n\n" +
      "[[cost.audio.input.overrides]]\n" +
      "when = { context = { gt = 100_000 } }\n" +
      "price = 4.4\n\n" +
      "[cost.audio.output]\n" +
      'unit = "minute"\n' +
      "price = 0.12\n\n" +
      "[[cost.audio.output.overrides]]\n" +
      "when = { context = { gt = 100_000 } }\n" +
      "price = 8.8\n";
    await writeFile(opusPath, withV2Audio);

    const provider = {
      ...beatapi,
      modelsDir,
      async fetchModels() {
        return fixture;
      },
    };

    const first = await syncProvider(provider, { dir });
    expect(first.updated).toBe(1);
    expect(first.deleted).toBe(0);

    const updatedOpus = await readFile(opusPath, "utf8");
    expect(updatedOpus).toContain("[cost.text.input]\nprice = 1.4");
    expect(updatedOpus).toContain('[cost.audio.input]\nunit = "minute"\nprice = 0.06');
    expect(updatedOpus).toContain("[[cost.audio.input.overrides]]\nwhen = { context = { gt = 100_000 } }\nprice = 4.4");
    expect(updatedOpus).toContain('[cost.audio.output]\nunit = "minute"\nprice = 0.12');
    expect(updatedOpus).toContain("[[cost.audio.output.overrides]]\nwhen = { context = { gt = 100_000 } }\nprice = 8.8");

    // Second run must remain completely idempotent (zero diff).
    const second = await syncProvider(provider, { dir });
    expect(second.status).toBe("unchanged");
    expect(second.updated).toBe(0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
