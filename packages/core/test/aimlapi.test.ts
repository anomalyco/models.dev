import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { patchModelV2 } from "../src/model-file-v2.js";
import { preserveStructuredOutput, syncProvider, type ExistingModel } from "../src/sync/index.js";
import { aimlapi, labEffortValues, labLadder, peakMultiplier, regularUnits, resolveLadder } from "../src/sync/providers/aimlapi.js";
import { providerDirForMetadataLab } from "../src/sync/providers/openrouter.js";
import { modelV2ToV1 } from "../src/translate.js";

// The lookup that silently kept the host enum for every GLM id: `base_model`
// names the metadata lab, the ladder lives under the provider directory, and
// for these two they differ.
test("maps a metadata lab to its first-party provider directory", () => {
  expect(providerDirForMetadataLab("zhipuai")).toBe("zai");
  expect(providerDirForMetadataLab("deepseek")).toBe("deepseek");
  expect(providerDirForMetadataLab("no-such-lab")).toBe("no-such-lab");
});

test("a lab split across two provider directories is read from both", () => {
  // Meta's Llama cards live under `llama/`, its Muse cards under `meta/`.
  expect(providerDirForMetadataLab("meta")).toBe("llama");
  expect(labLadder("meta/muse-spark-1.1")).toEqual({
    kind: "effort",
    values: ["minimal", "low", "medium", "high", "xhigh"],
    source: "lab",
  });
  expect(resolveLadder("meta/muse-spark-1.1", "meta/muse-spark-1.1", ["low", "medium", "high"])).toEqual([
    "low",
    "medium",
    "high",
  ]);
});

test("reads the lab ladder through the provider directory, not the model record", () => {
  // `models/zhipuai/*.toml` has no reasoning_options; `providers/zai/models`
  // does. A lookup on the wrong one returns undefined and looks like "no lab
  // ladder", which is a different claim.
  expect(labEffortValues("zhipuai/glm-5.3-flash")).toEqual(["low", "high", "max"]);
  expect(labEffortValues("deepseek/deepseek-v4-pro")).toEqual(["low", "high", "max"]);
});

test("a dated snapshot borrows the ladder of the model it snapshots", () => {
  // There is no `deepseek-v4-pro-0813.toml` in the lab; without the borrow it
  // fell through to the host enum and came out wider than its own base.
  expect(labEffortValues("deepseek/deepseek-v4-pro-0813")).toEqual(labEffortValues("deepseek/deepseek-v4-pro"));
});

test("a lab entry with toggle only and no effort ladder yields undefined", () => {
  expect(labEffortValues("zhipuai/glm-4.7-flash")).toBeUndefined();
});

const HOST = ["none", "low", "medium", "high"] as const;

test("intersects the host enum with the lab ladder and drops the rest", () => {
  // lab low/high/max, host none..high: `medium` goes although the host
  // accepts it — that is the doctrine, and this test pins its cost.
  expect(resolveLadder("deepseek/deepseek-v4-pro", "deepseek/deepseek-v4-pro", HOST)).toEqual(["none", "low", "high"]);
});

test("`none` survives only where measured as a real off switch", () => {
  // Same lab, same host enum; only the measurement differs.
  expect(resolveLadder("deepseek/deepseek-v4-pro", "deepseek/deepseek-v4-pro", HOST)).toContain("none");
  expect(resolveLadder("deepseek/deepseek-v4-flash", "deepseek/deepseek-v4.1-flash-1214", HOST)).toContain("none");
});

test("`none` is kept where the lab itself lists it", () => {
  const host = ["none", "low", "medium", "high"];
  expect(resolveLadder("openai/gpt-5.6-luna", "openai/gpt-5.6-luna", host)).toContain("none");
});

test("a measurement narrows but never widens past the lab", () => {
  // gpt-5.4-pro: lab medium/high/xhigh, host low/medium/high, measured medium/high.
  expect(resolveLadder("openai/gpt-5.4-pro", "openai/gpt-5.4-pro", ["low", "medium", "high"])).toEqual(["medium", "high"]);
});

// The fallthrough the review found: a toggle-only lab must never turn into a
// host-schema L/M/H dump. Either the host field is measured live for that id,
// or the model is unresolved.
test("a toggle-only lab base never yields the host's effort dump", () => {
  const host = ["none", "minimal", "low", "medium", "high"];
  // glm-4.5v: lab toggle-only -> unresolved.
  expect(resolveLadder("z-ai/glm-4.5v", "zhipuai/glm-4.5v", host)).toBeUndefined();
  // qwen3.7-max: lab toggle+budget. The host's effort field measured live
  // (its names select the budget tiers), and it is still unresolved: a
  // toggle/budget baseline has no effort ladder to intersect with.
  expect(resolveLadder("alibaba/qwen3.7-max", "alibaba/qwen3.7-max", host)).toBeUndefined();
  expect(resolveLadder("google/gemini-2.5-flash-lite", "google/gemini-2.5-flash-lite", host)).toBeUndefined();
});

test("an empty intersection is unresolved, not the host enum", () => {
  // lab low/high/max, host offers none of them -> skip, do not republish.
  expect(resolveLadder("deepseek/deepseek-v4-pro", "deepseek/deepseek-v4-pro", ["medium"])).toBeUndefined();
});

test("a base with no lab entry falls back to the OpenRouter peer's ladder, intersected", () => {
  // No `providers/tencent/models/hy4.toml`; OpenRouter lists none/low/high.
  expect(labLadder("tencent/hy4")).toEqual({ kind: "effort", values: ["none", "low", "high"], source: "peer" });
  expect(resolveLadder("tencent/hy4", "tencent/hy4", ["low", "medium", "high"])).toEqual(["low", "high"]);
  // A peer-listed `none` is not taken on trust the way a lab-listed one is.
  expect(resolveLadder("tencent/hy4", "tencent/hy4", ["none", "low", "medium", "high"])).toEqual(["low", "high"]);
  // OpenRouter files Alibaba under `qwen/` (no providers/alibaba/models/qwen3.8-max-prime.toml).
  expect(labLadder("alibaba/qwen3.8-max-prime")).toEqual({ kind: "effort", values: ["minimal", "low", "medium", "high", "xhigh"], source: "peer" });
  // Once Alibaba's own file exists, it wins over the peer.
  expect(labLadder("alibaba/qwen3.8-27b")).toEqual({ kind: "effort", values: ["low", "medium", "xhigh"], source: "lab" });
});

test("a peer that is toggle-only counts as no effort ladder, not as a licence for the host enum", () => {
  // No lab entry for Opus 4.1; OpenRouter's card is toggle-only.
  expect(labLadder("anthropic/claude-opus-4.1")).toEqual({ kind: "no-effort", source: "peer" });
  expect(resolveLadder("anthropic/claude-opus-4.1", "anthropic/claude-opus-4.1", ["low", "medium", "high"])).toBeUndefined();
});

test("a base with neither a lab nor a peer entry is unresolved, not the host enum", () => {
  expect(labLadder("nolab/nothing-here")).toEqual({ kind: "no-entry" });
  expect(resolveLadder("some/model", "nolab/nothing-here", ["low", "high"])).toBeUndefined();
});

test("a wire alias resolves through the measurements of the id it answers as", () => {
  const host = ["none", "low", "medium", "high"];
  // `deepseek-chat` answers `"model": "deepseek-flash"` exactly as
  // `deepseek-v4-flash` does, so the probes run against the latter (`none`
  // switches reasoning off; `medium` is inert) apply to the alias too.
  // Its base is now V4.1 Flash 1214, which has only a peer ladder; `none` survives
  // through the alias's measurement, not the peer's word.
  expect(resolveLadder("deepseek/deepseek-chat", "deepseek/deepseek-v4.1-flash-1214", host)).toEqual(
    resolveLadder("deepseek/deepseek-v4-flash", "deepseek/deepseek-v4.1-flash-1214", host),
  );
  expect(resolveLadder("deepseek/deepseek-chat", "deepseek/deepseek-v4.1-flash-1214", host)).toEqual(["none", "low", "high"]);
});

test("the Flash route's cards on a different base reproduce, host input modalities included", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "sync-aimlapi-deepseek-flash-"));
  const modelsDir = path.join(root, "providers", "aimlapi", "models");
  const cards = path.join(import.meta.dirname, "..", "..", "..", "providers", "aimlapi", "models", "deepseek");
  // deepseek-chat answers as deepseek-v4-flash; both are based on V4.1 Flash 1214.
  const names: Record<string, string> = {
    "deepseek-chat": "DeepSeek Chat (V4.1 Flash)",
    "deepseek-v4-flash": "DeepSeek V4 Flash",
  };
  try {
    await symlink(path.join(import.meta.dirname, "..", "..", "..", "models"), path.join(root, "models"));
    await mkdir(path.join(modelsDir, "deepseek"), { recursive: true });
    const originals: Record<string, string> = {};
    for (const id of Object.keys(names)) {
      originals[id] = await readFile(path.join(cards, `${id}.toml`), "utf8");
      // Start without the modalities block: the sync has to write it.
      await writeFile(
        path.join(modelsDir, "deepseek", `${id}.toml`),
        originals[id]!.replace(/\[modalities\]\ninput = \["text"\]\noutput = \["text"\]\n\n/, ""),
      );
    }
    const regular = { provided: 0.15, cached: 0.003, generated: 0.6 };
    const peak = { provided: 0.3, cached: 0.006, generated: 1.2 };
    const schedule = {
      timezone: "UTC",
      defaultUnits: units(regular),
      rules: [
        { id: "chinese-public-holiday", priority: 100, when: { calendar: { id: "deepseek-cn-public-holidays" } }, units: units(regular) },
        {
          id: "weekday-peak",
          priority: 50,
          when: { weekdays: ["MON", "TUE", "WED", "THU", "FRI"], windows: [{ start: "01:00", end: "04:00" }, { start: "06:00", end: "10:00" }] },
          units: units(peak),
        },
      ],
    };
    const rows = Object.entries(names).map(([id, name]) => {
      const row = catalogRow(`deepseek/${id}`, name, regular, ["none", "low", "high"]);
      return {
        ...row,
        info: { name, contextLength: id === "deepseek-chat" ? 1_048_576 : 1_000_000, outputMax: 384_000 },
        modalities: { input: ["text"], output: ["text"] },
        pricing: { units: units(regular), schedule },
      };
    });
    const run = () => syncProvider({
      ...aimlapi,
      modelsDir,
      async fetchModels() {
        return { data: rows };
      },
    }, {});

    await run();
    for (const id of Object.keys(names)) {
      expect(await readFile(path.join(modelsDir, "deepseek", `${id}.toml`), "utf8")).toBe(originals[id]!);
    }
    expect((await run()).files).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Sync owns updates and removals for models already on disk, but never
// creates: a new model goes through the missing-model issue flow, where its
// lab entry and provider card are authored and reviewed.
test("sync updates and removes existing models without opening backlog issues", () => {
  expect(aimlapi.skipCreates).toBe(true);
  expect(aimlapi.trackMissingModels).toBe(false);
  expect(aimlapi.deleteMissing).toBe(true);
});

test("lifecycle feed removes withdrawn and expired IDs, including aliases, but retains serving models", () => {
  const models = aimlapi.parseModels({
    data: ["withdrawn-alias", "expired", "future-sunset", "superseded-alias", "active"].map((id) => ({
      id,
      type: "openai/chat-completions",
    })),
    deprecations: [
      { id: "withdrawn", aliases: ["withdrawn-alias"], status: "withdrawn", shutdown_at: null },
      { id: "expired", aliases: [], status: "deprecated", shutdown_at: "2000-01-01" },
      { id: "future-sunset", aliases: [], status: "deprecated", shutdown_at: "2999-01-01" },
      { id: "superseded", aliases: ["superseded-alias"], status: "superseded", shutdown_at: null },
    ],
  });
  expect(models.map((model) => model.id)).toEqual(["future-sunset", "superseded-alias", "active"]);
  expect(models[0]?.deprecated).toBe(true);
  expect(models[1]?.deprecated).toBe(false);
  expect(models[2]?.deprecated).toBe(false);
});

test("the actual sync runner never admits aimlapi skips to issues, even with openIssues enabled", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "sync-aimlapi-issues-"));
  try {
    const result = await syncProvider({
      ...aimlapi,
      modelsDir: dir,
      async fetchModels() {
        return {
          data: [
            { id: "acme/unmapped", type: "openai/chat-completions" },
            {
              id: "openai/gpt-4",
              type: "openai/chat-completions",
              pricing: { units: [
                { name: "token", content: "text", origin: "provided", price: 1, per: 1_000_000 },
                { name: "token", content: "text", origin: "generated", price: 2, per: 1_000_000 },
              ] },
            },
          ],
        };
      },
    }, { dryRun: true, openIssues: true });
    expect(result.created).toBe(0);
    expect(result.notices.some((notice) => notice.includes("Would open GitHub issue"))).toBe(false);
    expect(result.notices.some((notice) => notice.includes("acme/unmapped"))).toBe(true);
    expect(result.notices.some((notice) => notice.includes("openai/gpt-4"))).toBe(true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("only chat candidates are reported for the missing-model issue flow", () => {
  const models = aimlapi.parseModels({
    data: [
      {
        id: "acme/chat-1",
        type: "openai/chat-completions",
        info: { name: "Chat 1" },
        modalities: { input: ["text"], output: ["text"] },
      },
      {
        id: "acme/image-1",
        type: "openai/image-generations",
        info: { name: "Image 1" },
        modalities: { input: ["text"], output: ["image"] },
      },
      {
        id: "anthropic/claude-opus-4.8",
        type: "openai/chat-completions",
        info: { name: "Claude Opus 4.8" },
        modalities: { input: ["text"], output: ["text"] },
      },
      {
        id: "anthropic/claude-opus-4-8",
        type: "openai/chat-completions",
        info: { name: "Claude Opus 4.8" },
        modalities: { input: ["text"], output: ["text"] },
      },
      {
        id: "anthropic/claude-opus-4.7-fast",
        type: "openai/chat-completions",
        info: { name: "Claude Opus 4.7 Fast" },
        modalities: { input: ["text"], output: ["text"] },
      },
    ],
  });
  const byID = new Map(models.map((model) => [model.id, model]));
  // A chat candidate a skip cannot fully populate is reported and routed to
  // an issue; intentional ignores (non-chat, alias duplicate, uncallable)
  // are neither, so sync can still delete those files when they go stale.
  expect(aimlapi.sourceID(byID.get("acme/chat-1")!)).toBe("acme/chat-1");
  expect(aimlapi.missingModelID(byID.get("acme/chat-1")!)).toBe("acme/chat-1");  expect(aimlapi.sourceID(byID.get("acme/image-1")!)).toBeUndefined();
  expect(aimlapi.missingModelID(byID.get("acme/image-1")!)).toBeUndefined();
  expect(aimlapi.sourceID(byID.get("anthropic/claude-opus-4-8")!)).toBeUndefined();
  expect(aimlapi.missingModelID(byID.get("anthropic/claude-opus-4-8")!)).toBeUndefined();
  expect(aimlapi.sourceID(byID.get("anthropic/claude-opus-4.7-fast")!)).toBeUndefined();
  expect(aimlapi.missingModelID(byID.get("anthropic/claude-opus-4.7-fast")!)).toBeUndefined();
});

test("a lab-backed model with no card and no statable control is reported, not issued", () => {
  // qwen3.7-max has a lab entry but publishes toggle/budget only, so sync
  // cannot state its thinking control on this host. An issue cannot fix
  // that; the model stays unlisted and is only reported. A candidate with
  // no lab entry at all (acme/chat-1 above) is issued, because an issue
  // can author the entry.
  const [model] = aimlapi.parseModels({
    data: [
      {
        id: "alibaba/qwen3.7-max",
        type: "openai/chat-completions",
        info: { name: "Qwen3.7 Max" },
        modalities: { input: ["text"], output: ["text"] },
      },
    ],
  });
  expect(aimlapi.sourceID(model!)).toBe("alibaba/qwen3.7-max");
  expect(aimlapi.missingModelID(model!)).toBeUndefined();
});

test("the header cites only what a v2 file carries", () => {
  const [model] = aimlapi.parseModels({
    data: [{
      id: "openai/gpt-4o",
      type: "openai/chat-completions",
      info: { name: "GPT-4o", contextLength: 128_000, outputMax: 16_384 },
      modalities: { input: ["text", "image"], output: ["text"] },
      pricing: { units: [
        { name: "token", content: "text", origin: "provided", price: 4, per: 1_000_000 },
        { name: "token", content: "text", origin: "generated", price: 13, per: 1_000_000 },
        { name: "token", content: "text", origin: "cached", price: 1.625, per: 1_000_000 },
      ] },
    }],
  });
  const doc = {
    schema: 2,
    base_model: "openai/gpt-4o",
    capabilities: {
      structured_output: true,
    },
    cost: { text: { input: { price: 3.25, cache: { read: 1.625 } }, output: { price: 13 } } },
  };
  const { id: _id, ...existing } = modelV2ToV1({ ...doc, id: "openai/gpt-4o" });
  const context = {
    existing: () => existing as ExistingModel,
    authored: () => existing as ExistingModel,
    v2: () => doc,
  };

  const translated = aimlapi.translateModel(model!, context) as { header?: string; model: Record<string, any> };
  // Left-out mid-conversation flags are false by default, so they need no source line.
  expect(translated.header).toBeUndefined();
  const cached = aimlapi.translateModel(model!, {
    ...context,
    v2: () => ({ ...doc, capabilities: { ...doc.capabilities, cache: { explicit: { ttl: ["5m", "1h"] } } } }),
  }) as { header?: string };
  expect(cached.header).toContain("# Cache: the chat-completions catalog row prices cache writes at 5m");
  // Model facts and the lab's description stay with the lab.
  for (const fact of ["family", "open_weights", "knowledge", "release_date", "last_updated", "description", "modalities"]) {
    expect(translated.model).not.toHaveProperty(fact);
  }

  // A price change patches the price and keeps the v2-only flags. The engine
  // carries structured_output over before patching, as it does here.
  const synced = preserveStructuredOutput(translated.model as never, existing as ExistingModel);
  const next = patchModelV2(doc, existing as ExistingModel, synced) as Record<string, any>;
  expect(next.cost.text.input.price).toBe(4);
  expect(next.capabilities).toMatchObject(doc.capabilities);

  // No flags in the file, no source lines for them.
  const bare = aimlapi.translateModel(model!, { ...context, v2: () => ({ schema: 2, base_model: "openai/gpt-4o" }) }) as { header?: string };
  expect(bare.header).toBeUndefined();
});

function catalogRow(id: string, name: string, prices: Record<string, number>, reasoningEffort: string[]) {
  return {
    id,
    type: "openai/chat-completions",
    info: { name },
    modalities: { input: ["text", "image"], output: ["text"] },
    reasoningEffort,
    pricing: {
      units: Object.entries(prices).map(([origin, price]) => ({ name: "token", content: "text", origin, price, per: 1_000_000 })),
    },
  };
}

test("cache write prices: one per TTL from the catalog, matched to the file's explicit cache TTLs", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "sync-aimlapi-cache-write-"));
  const modelsDir = path.join(root, "providers", "aimlapi", "models");
  try {
    await symlink(path.join(import.meta.dirname, "..", "..", "..", "models"), path.join(root, "models"));
    await mkdir(path.join(modelsDir, "anthropic"), { recursive: true });
    await mkdir(path.join(modelsDir, "openai"), { recursive: true });
    const claude = path.join(modelsDir, "anthropic", "claude-sonnet-4.6.toml");
    const gpt = path.join(modelsDir, "openai", "gpt-6-sol.toml");
    await writeFile(claude, [
      "schema = 2",
      'base_model = "anthropic/claude-sonnet-4-6"',
      'name = "Claude 4.6 Sonnet"',
      "",
      "[capabilities]",
      'reasoning = { supported = true, effort = ["low", "medium", "high", "max"] }',
      'cache = { explicit = { ttl = ["5m", "1h"] } }',
      "",
      "[cost.text.input]",
      "price = 4",
      "cache = { read = 0.4 }",
      "",
      "[cost.text.output]",
      "price = 20",
      "",
    ].join("\n"));
    await writeFile(gpt, [
      "schema = 2",
      'base_model = "openai/gpt-6-sol"',
      "",
      "[capabilities]",
      'reasoning = { supported = true, effort = ["none", "low", "medium", "high", "xhigh"] }',
      "",
      "[cost.text.input]",
      "price = 2.6",
      "cache = { read = 0.26 }",
      "",
      "[cost.text.output]",
      "price = 13",
      "",
    ].join("\n"));

    const run = (claudeHour: number) => syncProvider({
      ...aimlapi,
      modelsDir,
      async fetchModels() {
        return {
          data: [
            catalogRow(
              "anthropic/claude-sonnet-4.6",
              "Claude 4.6 Sonnet",
              { provided: 4, generated: 20, cached: 0.4, cache_write: 5, cache_write_1h: claudeHour },
              ["low", "medium", "high", "max"],
            ),
            catalogRow(
              "openai/gpt-6-sol",
              "GPT-6 Sol",
              { provided: 2.6, generated: 13, cached: 0.26, cache_write: 3.25 },
              ["none", "low", "medium", "high", "xhigh"],
            ),
          ],
        };
      },
    }, {});

    await run(8);
    const claudeDoc = Bun.TOML.parse(await readFile(claude, "utf8")) as Record<string, any>;
    const gptDoc = Bun.TOML.parse(await readFile(gpt, "utf8")) as Record<string, any>;
    expect(claudeDoc.cost.text.input.cache).toEqual({ read: 0.4, write: { "5m": 5, "1h": 8 } });
    expect(claudeDoc.capabilities.cache).toEqual({ explicit: { ttl: ["5m", "1h"] } });
    expect(gptDoc.cost.text.input.cache).toEqual({ read: 0.26, write: 3.25 });
    // v1 carries the first TTL only.
    expect(modelV2ToV1({ ...claudeDoc, id: "anthropic/claude-sonnet-4.6" }).cost?.cache_write).toBe(5);

    // A change to the 1h price alone leaves v1 unchanged but is still written,
    // with the catalog's number rather than one scaled from the 5m price.
    const changed = await run(9);
    expect(changed.files.map((file) => path.basename(file.path))).toEqual(["claude-sonnet-4.6.toml"]);
    const next = Bun.TOML.parse(await readFile(claude, "utf8")) as Record<string, any>;
    expect(next.cost.text.input.cache.write).toEqual({ "5m": 5, "1h": 9 });

    const again = await run(9);
    expect(again.files).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("TTL cache write prices that don't match the file's explicit cache TTLs fall back to the default write", () => {
  const [model] = aimlapi.parseModels({
    data: [catalogRow(
      "anthropic/claude-sonnet-4.6",
      "Claude 4.6 Sonnet",
      { provided: 4, generated: 20, cached: 0.4, cache_write: 5, cache_write_1h: 8 },
      ["low", "medium", "high", "max"],
    )],
  });
  const doc = { schema: 2, base_model: "anthropic/claude-sonnet-4-6", capabilities: { cache: { implicit: true } } };
  const translated = aimlapi.translateModel(model!, {
    existing: () => undefined,
    authored: () => undefined,
    v2: () => doc,
  }) as { model: Record<string, any>; v2Set?: Record<string, unknown> };
  expect(translated.model.cost.cache_write).toBe(5);
  expect(translated.v2Set).toMatchObject({ "cost.text.input.cache.write": 5 });
});

function units(prices: Record<string, number>) {
  return Object.entries(prices).map(([origin, price]) => ({ name: "token", content: "text", origin, phase: "inference", price, per: 1_000_000 }));
}

function deepseekSchedule(peak: Record<string, number>) {
  const regular = { provided: 0.66, cached: 0.022, generated: 1.98 };
  return {
    timezone: "UTC",
    defaultUnits: units(regular),
    rules: [
      { id: "chinese-public-holiday", priority: 100, when: { calendar: { id: "deepseek-cn-public-holidays" } }, units: units(regular) },
      {
        id: "weekday-peak",
        priority: 50,
        when: { weekdays: ["MON", "TUE", "WED", "THU", "FRI"], windows: [{ start: "01:00", end: "04:00" }, { start: "06:00", end: "10:00" }] },
        units: units(peak),
      },
    ],
  };
}

test("the catalog's peak schedule becomes a time-of-day multiplier", () => {
  expect(peakMultiplier(deepseekSchedule({ provided: 1.32, cached: 0.044, generated: 3.96 }))).toEqual({
    when: {
      utc_days: { in: ["mon", "tue", "wed", "thu", "fri"] },
      not: { holiday: { equals: "CN" } },
      any: [
        { all: [{ utc_hours: { gte: "01:00" } }, { utc_hours: { lt: "04:00" } }] },
        { all: [{ utc_hours: { gte: "06:00" } }, { utc_hours: { lt: "10:00" } }] },
      ],
    },
    factor: 2,
  });
  expect(peakMultiplier(undefined)).toBeUndefined();
  expect(() => peakMultiplier(deepseekSchedule({ provided: 1.32, cached: 0.022, generated: 3.96 }))).toThrow("one factor");
  expect(() => peakMultiplier({ ...deepseekSchedule({ provided: 1.32, cached: 0.044, generated: 3.96 }), timezone: "Asia/Shanghai" })).toThrow("not UTC");
});

test("a scheduled row writes the regular price and the peak multiplier, whatever time the catalog was fetched", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "sync-aimlapi-schedule-"));
  const modelsDir = path.join(root, "providers", "aimlapi", "models");
  try {
    await symlink(path.join(import.meta.dirname, "..", "..", "..", "models"), path.join(root, "models"));
    await mkdir(path.join(modelsDir, "deepseek"), { recursive: true });
    const file = path.join(modelsDir, "deepseek", "deepseek-v4-pro.toml");
    await writeFile(file, [
      "schema = 2",
      'base_model = "deepseek/deepseek-v4-pro"',
      "",
      "[capabilities]",
      'reasoning = { supported = true, effort = ["none", "low", "high"] }',
      "",
      "[api.chat-completions]",
      'compatibility = { reasoning_field = "reasoning_content" }',
      "",
      "[cost.text.input]",
      "price = 1.32",
      "cache = { read = 0.044 }",
      "",
      "[cost.text.output]",
      "price = 3.96",
      "",
    ].join("\n"));
    const run = (scheduled = true) => syncProvider({
      ...aimlapi,
      modelsDir,
      async fetchModels() {
        const row = catalogRow("deepseek/deepseek-v4-pro", "DeepSeek V4 Pro", scheduled ? peak() : regular(), ["none", "low", "high"]);
        // Fetched during the peak: the live units carry the peak prices.
        return { data: [scheduled ? { ...row, pricing: { units: units(peak()), schedule: deepseekSchedule(peak()) } } : row] };
      },
    }, {});

    await run();
    const text = await readFile(file, "utf8");
    const doc = Bun.TOML.parse(text) as Record<string, any>;
    expect(doc.cost.text.input).toEqual({ price: 0.66, cache: { read: 0.022 } });
    expect(doc.cost.text.output).toEqual({ price: 1.98 });
    expect(doc.cost.multipliers).toEqual([peakMultiplier(deepseekSchedule(peak()))]);
    expect(text).toContain("# Prices: the catalog's regular rate. Its pricing schedule charges 2x on weekdays 01:00-04:00 and 06:00-10:00 UTC, except Chinese public holidays");
    expect((await run()).files).toEqual([]);

    // The schedule goes away: the peak multiplier and its header line go with
    // it, and a multiplier that isn't time-of-day stays.
    const flex = 'when = { service_tier = { equals = "flex" } }';
    await writeFile(file, `${await readFile(file, "utf8")}\n[[cost.multipliers]]\n${flex}\nfactor = 0.5\n`);
    await run(false);
    const after = await readFile(file, "utf8");
    expect((Bun.TOML.parse(after) as Record<string, any>).cost.multipliers).toEqual([
      { when: { service_tier: { equals: "flex" } }, factor: 0.5 },
    ]);
    expect(after).not.toContain("# Prices:");
    expect(after).not.toContain("utc_hours");
    expect((await run(false)).files).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an unexpected pricing schedule fails the sync run instead of skipping the model", async () => {
  const withWindow = (window: { start: string; end: string }) => {
    const schedule = deepseekSchedule(peak());
    schedule.rules[1]!.when.windows = [window];
    return schedule;
  };
  const cases: Array<[ReturnType<typeof deepseekSchedule>, string]> = [
    [withWindow({ start: "22:00", end: "02:00" }), "pricing schedule rule weekday-peak has window 22:00-02:00, not a same-day HH:MM range"],
    [withWindow({ start: "9:00", end: "10:00" }), "pricing schedule rule weekday-peak has window 9:00-10:00, not a same-day HH:MM range"],
    [{ ...deepseekSchedule(peak()), timezone: "Asia/Shanghai" }, "pricing schedule in Asia/Shanghai, not UTC"],
    [deepseekSchedule({ provided: 1.32, cached: 0.022, generated: 3.96 }), "schedule rule does not scale every price by one factor"],
  ];
  for (const [schedule, error] of cases) {
    const row = { ...catalogRow("deepseek/deepseek-v4-pro", "DeepSeek V4 Pro", peak(), ["none", "low", "high"]), pricing: { units: units(peak()), schedule } };
    const message = `deepseek/deepseek-v4-pro: ${error}`;
    expect(() => aimlapi.parseModels({ data: [row] })).toThrow(message);
    await expect(syncProvider({ ...aimlapi, async fetchModels() { return { data: [row] }; } }, { dryRun: true })).rejects.toThrow(message);
  }
});

// The catalog's shape for aimlapi/qwen4-35b-a3b-uncensored on 2026-12-18: one
// `free` rule that zeroes every price until `effectiveUntil`, no weekdays.
function freeSchedule(effectiveUntil: string) {
  const regular = { provided: 0.026, cached: 0.026, generated: 0.195 };
  return {
    timezone: "UTC",
    defaultUnits: units(regular),
    rules: [{ id: "free", priority: 1, when: { effectiveUntil }, units: units({ provided: 0, cached: 0, generated: 0 }) }],
  };
}

test("a free promotion with an end time becomes a dated multiplier until it ends", () => {
  const before = new Date("2026-12-18T00:36:00Z");
  expect(peakMultiplier(freeSchedule("2026-12-19T08:00:00Z"), before)).toEqual({
    when: { any: [{ date: { lt: "2026-12-19" } }, { date: { equals: "2026-12-19" }, utc_hours: { lt: "08:00" } }] },
    factor: 0,
  });
  expect(peakMultiplier(freeSchedule("2026-12-19T00:00:00Z"), before)).toEqual({ when: { date: { lt: "2026-12-19" } }, factor: 0 });
  // Once it ends, the regular prices apply.
  expect(peakMultiplier(freeSchedule("2026-12-19T08:00:00Z"), new Date("2026-12-19T08:00:00Z"))).toBeUndefined();

  expect(peakMultiplier(freeSchedule("2026-12-19T08:00:00+08:00"), before)).toEqual({ when: { date: { lt: "2026-12-19" } }, factor: 0 });
  expect(peakMultiplier(freeSchedule("2026-12-19T08:00:00+08:00"), new Date("2026-12-19T00:00:00Z"))).toBeUndefined();
  expect(() => peakMultiplier(freeSchedule("2026-12-19T08:00:30Z"), before)).toThrow("schedule rule free ends at 2026-12-19T08:00:30Z, not a whole UTC minute");
  expect(() => peakMultiplier(freeSchedule("2026-12-19T08:00:00"), before)).toThrow("not a whole UTC minute");
  expect(() => peakMultiplier(freeSchedule("2026-12-19T08:00:00+24:00"), before)).toThrow("not a whole UTC minute");
  const withPeak = freeSchedule("2026-12-19T08:00:00Z");
  (withPeak.rules[0]!.when as Record<string, unknown>).weekdays = ["MON"];
  expect(() => peakMultiplier(withPeak, before)).toThrow("schedule rule free combines effectiveUntil with other rules or conditions");
});

test("the catalog row that broke the 2026-12-18 run parses", () => {
  const row = {
    ...catalogRow("aimlapi/qwen4-35b-a3b-uncensored", "Qwen4 35B A3B Uncensored", { provided: 0.026, cached: 0.026, generated: 0.195 }, []),
    pricing: { units: units({ provided: 0, cached: 0, generated: 0 }), schedule: freeSchedule("2099-12-19T08:00:00Z") },
  };
  expect(aimlapi.parseModels({ data: [row] }).map((model) => model.id)).toEqual(["aimlapi/qwen4-35b-a3b-uncensored"]);
});

test("a promotion writes the regular price and a dated multiplier, removed when the catalog drops it", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "sync-aimlapi-promo-"));
  const modelsDir = path.join(root, "providers", "aimlapi", "models");
  try {
    await symlink(path.join(import.meta.dirname, "..", "..", "..", "models"), path.join(root, "models"));
    await mkdir(path.join(modelsDir, "deepseek"), { recursive: true });
    const file = path.join(modelsDir, "deepseek", "deepseek-v4-pro.toml");
    await writeFile(file, [
      "schema = 2",
      'base_model = "deepseek/deepseek-v4-pro"',
      "",
      "[capabilities]",
      'reasoning = { supported = true, effort = ["none", "low", "high"] }',
      "",
      "[api.chat-completions]",
      'compatibility = { reasoning_field = "reasoning_content" }',
      "",
      "[cost.text.input]",
      "price = 0.66",
      "cache = { read = 0.022 }",
      "",
      "[cost.text.output]",
      "price = 1.98",
      "",
    ].join("\n"));
    const free = { provided: 0, cached: 0, generated: 0 };
    const promo = { ...deepseekSchedule(free), rules: [{ id: "free", priority: 1, when: { effectiveUntil: "2099-01-02T08:00:00Z" }, units: units(free) }] };
    const run = (promoted = true) => syncProvider({
      ...aimlapi,
      modelsDir,
      async fetchModels() {
        const row = catalogRow("deepseek/deepseek-v4-pro", "DeepSeek V4 Pro", promoted ? free : regular(), ["none", "low", "high"]);
        return { data: [promoted ? { ...row, pricing: { units: units(free), schedule: promo } } : row] };
      },
    }, {});

    await run();
    const text = await readFile(file, "utf8");
    const doc = Bun.TOML.parse(text) as Record<string, any>;
    expect(doc.cost.text.input).toEqual({ price: 0.66, cache: { read: 0.022 } });
    expect(doc.cost.text.output).toEqual({ price: 1.98 });
    expect(doc.cost.multipliers).toEqual([
      { when: { any: [{ date: { lt: "2099-01-02" } }, { date: { equals: "2099-01-02" }, utc_hours: { lt: "08:00" } }] }, factor: 0 },
    ]);
    expect(text).toContain("# Prices: the catalog's regular rate. Its pricing schedule makes the model free until 2099-01-02 08:00 UTC (the multiplier).");
    expect((await run()).files).toEqual([]);

    await run(false);
    const after = await readFile(file, "utf8");
    expect((Bun.TOML.parse(after) as Record<string, any>).cost.multipliers).toBeUndefined();
    expect(after).not.toContain("# Prices:");
    expect((await run(false)).files).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// The catalog's shape for google/gemini-helium on 2026-12-19: one rule that
// charges 1.25x for uncached input (text, image, audio, video) from 2027-01-12,
// Google's Gemini 4 cache write change, and keeps cached input and output.
function geminiUnits(input: number) {
  const unit = (content: string, origin: string, price: number, phase = "inference") => ({ name: "token", content, origin, phase, price, per: 1_000_000 });
  return [
    unit("text", "provided", input),
    unit("text", "cached", 0.075),
    unit("video", "provided", input),
    unit("image", "provided", input),
    unit("audio", "provided", input),
    unit("text", "generated", 7.5),
    unit("text", "generated", 7.5, "reasoning"),
  ];
}

function geminiSchedule(effectiveFrom: string) {
  return {
    timezone: "UTC",
    defaultUnits: geminiUnits(1.5),
    rules: [{ id: "google-gemini-4-cache-write", priority: 1, when: { effectiveFrom }, units: geminiUnits(1.875) }],
  };
}

const geminiFactor = { text: { input: { price: 1.25 } }, video: { input: { price: 1.25 } }, image: { input: { price: 1.25 } }, audio: { input: { price: 1.25 } } };

test("a price change from a date becomes a dated multiplier with a factor per price", () => {
  const before = new Date("2026-12-19T00:00:00Z");
  expect(peakMultiplier(geminiSchedule("2027-01-12T00:00:00Z"), before)).toEqual({ when: { date: { gte: "2027-01-12" } }, factor: geminiFactor });
  expect(peakMultiplier(geminiSchedule("2027-01-12T08:30:00Z"), before)).toEqual({
    when: { any: [{ date: { gt: "2027-01-12" } }, { date: { equals: "2027-01-12" }, utc_hours: { gte: "08:30" } }] },
    factor: geminiFactor,
  });
  expect(regularUnits(geminiSchedule("2027-01-12T00:00:00Z"), before)).toEqual(geminiUnits(1.5));
  // Once it takes effect, the rule's prices are the regular ones.
  const after = new Date("2027-01-12T00:00:00Z");
  expect(peakMultiplier(geminiSchedule("2027-01-12T00:00:00Z"), after)).toBeUndefined();
  expect(regularUnits(geminiSchedule("2027-01-12T00:00:00Z"), after)).toEqual(geminiUnits(1.875));

  expect(() => peakMultiplier(geminiSchedule("2027-01-12T00:00:30Z"), before)).toThrow("schedule rule google-gemini-4-cache-write starts at 2027-01-12T00:00:30Z, not a whole UTC minute");
  const withWindow = geminiSchedule("2027-01-12T00:00:00Z");
  (withWindow.rules[0]!.when as Record<string, unknown>).weekdays = ["MON"];
  expect(() => peakMultiplier(withWindow, before)).toThrow("schedule rule google-gemini-4-cache-write combines effectiveFrom with other rules or conditions");
  // Reasoning tokens are billed at the output price, so they can't change apart from it.
  const split = geminiSchedule("2027-01-12T00:00:00Z");
  split.rules[0]!.units.at(-1)!.price = 9;
  expect(() => peakMultiplier(split, before)).toThrow("schedule rule google-gemini-4-cache-write scales text.output.price by more than one factor");
});

test("the catalog row that broke the 2026-12-19 run parses", () => {
  const row = {
    ...catalogRow("google/gemini-helium", "Gemini Helium", {}, ["low", "medium", "high"]),
    pricing: { units: geminiUnits(1.5), schedule: geminiSchedule("2099-01-12T00:00:00Z") },
  };
  expect(aimlapi.parseModels({ data: [row] }).map((model) => model.id)).toEqual(["google/gemini-helium"]);
});

test("schedule timestamps with numeric UTC offsets convert to UTC and roll over dates", () => {
  const before = new Date("2026-12-30T18:00:00Z");
  // Positive offset (the 2026-12-30/31 aimlapi/glm-5.4-uncensored yeta-list-price timestamp).
  expect(peakMultiplier(geminiSchedule("2026-12-31T05:00:00+01:00"), before)).toEqual({
    when: { any: [{ date: { gt: "2026-12-31" } }, { date: { equals: "2026-12-31" }, utc_hours: { gte: "04:00" } }] },
    factor: geminiFactor,
  });
  expect(peakMultiplier(geminiSchedule("2026-12-31T05:00:00.000+01:00"), before)).toEqual({
    when: { any: [{ date: { gt: "2026-12-31" } }, { date: { equals: "2026-12-31" }, utc_hours: { gte: "04:00" } }] },
    factor: geminiFactor,
  });
  expect(regularUnits(geminiSchedule("2026-12-31T05:00:00+01:00"), new Date("2026-12-31T03:59:59Z"))).toEqual(geminiUnits(1.5));
  expect(peakMultiplier(geminiSchedule("2026-12-31T05:00:00+01:00"), new Date("2026-12-31T04:00:00Z"))).toBeUndefined();
  expect(regularUnits(geminiSchedule("2026-12-31T05:00:00+01:00"), new Date("2026-12-31T04:00:00Z"))).toEqual(geminiUnits(1.875));

  // Negative offset rolling forward across midnight, month, and year.
  expect(peakMultiplier(geminiSchedule("2026-12-31T23:30:00-02:00"), before)).toEqual({
    when: { any: [{ date: { gt: "2027-01-01" } }, { date: { equals: "2027-01-01" }, utc_hours: { gte: "01:30" } }] },
    factor: geminiFactor,
  });
  // Positive offset rolling backward across midnight, month, and year.
  expect(peakMultiplier(geminiSchedule("2027-01-01T00:30:00+02:00"), before)).toEqual({
    when: { any: [{ date: { gt: "2026-12-31" } }, { date: { equals: "2026-12-31" }, utc_hours: { gte: "22:30" } }] },
    factor: geminiFactor,
  });
  // Offset landing cleanly on 00:00 UTC collapses to a date-only condition.
  expect(peakMultiplier(geminiSchedule("2026-12-31T22:00:00-02:00"), before)).toEqual({
    when: { date: { gte: "2027-01-01" } },
    factor: geminiFactor,
  });

  // Missing offset, non-zero seconds/milliseconds, invalid offsets, and invalid calendar dates stay rejected.
  for (const bad of [
    "2026-12-31T05:00:00",
    "2026-12-31T05:00:01+01:00",
    "2026-12-31T05:00:00.001+01:00",
    "2026-12-31T05:00:00+24:00",
    "2026-12-31T05:00:00-01:60",
    "2026-12-31T05:00:00+0100",
    "2026-02-29T05:00:00+01:00",
    "2026-12-31T24:00:00Z",
  ]) {
    expect(() => peakMultiplier(geminiSchedule(bad), before)).toThrow("not a whole UTC minute");
  }
});

test("the catalog row that broke the 2026-12-30 run parses", () => {
  const discounted = { provided: 0.525, cached: 0.16625, generated: 1.75 };
  const list = { provided: 0.75, cached: 0.2375, generated: 2.5 };
  const schedule = {
    timezone: "UTC",
    defaultUnits: units(discounted),
    rules: [{ id: "yeta-list-price", priority: 1, when: { effectiveFrom: "2026-12-31T05:00:00+01:00" }, units: units(list) }],
  };
  const row = {
    ...catalogRow("aimlapi/glm-5.4-uncensored", "GLM 5.4 Uncensored", discounted, []),
    pricing: { units: units(discounted), schedule },
  };
  expect(aimlapi.parseModels({ data: [row] }).map((model) => model.id)).toEqual(["aimlapi/glm-5.4-uncensored"]);
  expect(peakMultiplier(schedule, new Date("2026-12-31T03:00:00Z"))).toEqual({
    when: { any: [{ date: { gt: "2026-12-31" } }, { date: { equals: "2026-12-31" }, utc_hours: { gte: "04:00" } }] },
    factor: { text: { input: { price: 1.428571, cache: { read: 1.428571 } }, output: { price: 1.428571 } } },
  });
  expect(regularUnits(schedule, new Date("2026-12-31T04:00:00Z"))).toEqual(units(list));
});

test("a dated price change writes today's price and a per-price multiplier, flattened once it takes effect", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "sync-aimlapi-price-change-"));
  const modelsDir = path.join(root, "providers", "aimlapi", "models");
  try {
    await symlink(path.join(import.meta.dirname, "..", "..", "..", "models"), path.join(root, "models"));
    await mkdir(path.join(modelsDir, "google"), { recursive: true });
    const file = path.join(modelsDir, "google", "gemini-helium.toml");
    await writeFile(file, [
      "schema = 2",
      'base_model = "google/gemini-helium"',
      "",
      "[capabilities]",
      'reasoning = { supported = true, effort = ["low", "medium", "high"] }',
      "",
      "[cost.text.input]",
      "price = 1.5",
      "cache = { read = 0.075 }",
      "",
      "[cost.text.output]",
      "price = 7.5",
      "",
    ].join("\n"));
    const run = (effectiveFrom: string) => syncProvider({
      ...aimlapi,
      modelsDir,
      async fetchModels() {
        const row = catalogRow("google/gemini-helium", "Gemini Helium", {}, ["low", "medium", "high"]);
        return { data: [{ ...row, pricing: { units: geminiUnits(1.5), schedule: geminiSchedule(effectiveFrom) } }] };
      },
    }, {});

    await run("2099-01-12T00:00:00Z");
    const text = await readFile(file, "utf8");
    const doc = Bun.TOML.parse(text) as Record<string, any>;
    expect(doc.cost.text.input).toEqual({ price: 1.5, cache: { read: 0.075 } });
    expect(doc.cost.text.output).toEqual({ price: 7.5 });
    expect(doc.cost.multipliers).toEqual([{ when: { date: { gte: "2099-01-12" } }, factor: geminiFactor }]);
    expect(text).toContain("# Prices: the catalog's regular rate. From 2099-01-12 00:00 UTC its pricing schedule charges text input 1.25x, video input 1.25x, image input 1.25x, audio input 1.25x (the multiplier).");
    expect((await run("2099-01-12T00:00:00Z")).files).toEqual([]);

    await run("2020-01-12T00:00:00Z");
    const after = await readFile(file, "utf8");
    const flattened = Bun.TOML.parse(after) as Record<string, any>;
    expect(flattened.cost.text.input).toEqual({ price: 1.875, cache: { read: 0.075 } });
    expect(flattened.cost.multipliers).toBeUndefined();
    expect(after).not.toContain("# Prices:");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function regular() {
  return { provided: 0.66, cached: 0.022, generated: 1.98 };
}

function peak() {
  return { provided: 1.32, cached: 0.044, generated: 3.96 };
}
