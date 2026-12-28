import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { groups, providers, syncProvider, type SyncProvider } from "../src/sync/index.js";
import { aigrow, type AigrowModel } from "../src/sync/providers/aigrow.js";

const REPO = path.join(import.meta.dirname, "..", "..", "..");
const SHIPPED_DIR = path.join(REPO, "providers", "aigrow", "models");

type Table = Record<string, any>;
type Status = NonNullable<AigrowModel["status"]>;

const SHIPPED = Object.fromEntries(
  readdirSync(SHIPPED_DIR)
    .map((file) => [file.slice(0, -5), readFileSync(path.join(SHIPPED_DIR, file), "utf8")] as const)
    .map(([id, text]) => [id, { text, toml: Bun.TOML.parse(text) as Table }] as const)
    .filter(([, { toml }]) => toml.v2_only !== true),
);

// As the list writes a price: USD per token, a plain decimal string.
const perToken = (usdPerMillion: number) => (usdPerMillion / 1e6).toFixed(15).replace(/\.?0+$/, "");

/** The row AIGROW has to list for a shipped file to be left alone. */
function row(id: string): AigrowModel {
  const { toml } = SHIPPED[id]!;
  const { input, output } = toml.cost.text;
  const rates = (side: Table, out: number) => ({
    prompt: perToken(side.price),
    completion: perToken(out),
    ...(side.cache && {
      input_cache_read: perToken(side.cache.read),
      input_cache_write: perToken(side.cache.write["5m"] ?? side.cache.write),
    }),
  });
  const effort: AigrowModel["supported_parameters"] = toml.capabilities.reasoning.effort;
  return {
    id,
    context_length: 1_000_000,
    architecture: { input_modalities: ["text", "image", "file"], output_modalities: ["text"] },
    pricing: {
      ...rates(input, output.price),
      ...(input.overrides && {
        overrides: input.overrides.map((tier: Table, index: number) => ({
          min_prompt_tokens: tier.when.context.gt,
          ...rates(tier, output.overrides[index].price),
        })),
      }),
    },
    top_provider: { max_completion_tokens: 128_000 },
    supported_parameters: ["tools", ...(toml.capabilities.structured_output ? ["structured_outputs"] : [])],
    reasoning: { mandatory: true, supported_efforts: [...effort].reverse() as never },
  };
}

/** Runs against copies of the shipped files `ids`, with the lab files of `labs` too. */
async function inRoot(ids: string[], labs: string[], run: (sync: (rows: unknown[], status?: Record<string, Partial<Status>>) => ReturnType<typeof syncProvider>, read: (id: string) => Promise<string>) => Promise<void>) {
  const root = await mkdtemp(path.join(tmpdir(), "models-dev-aigrow-"));
  const modelsDir = path.join(root, "providers", "aigrow", "models");
  try {
    await mkdir(modelsDir, { recursive: true });
    await copyFile(path.join(SHIPPED_DIR, "..", "provider.toml"), path.join(modelsDir, "..", "provider.toml"));
    for (const id of ids) await writeFile(path.join(modelsDir, `${id}.toml`), SHIPPED[id]!.text);
    for (const lab of [...labs, ...ids.map((id) => SHIPPED[id]!.toml.base_model as string)]) {
      await mkdir(path.join(root, "models", path.dirname(lab)), { recursive: true });
      await copyFile(path.join(REPO, "models", `${lab}.toml`), path.join(root, "models", `${lab}.toml`));
    }
    await run(
      (rows, status = {}) => syncProvider({
        ...aigrow,
        modelsDir,
        fetchModels: async () => ({
          object: "list",
          data: rows,
          pricing: (rows as Array<{ id: string }>).map(({ id }) => ({ id, available: true, cache_write_ttl: "5m", ...status[id] })),
        }),
      } as SyncProvider<AigrowModel>),
      (id) => readFile(path.join(modelsDir, `${id}.toml`), "utf8"),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const PRICE_NOTE = "# Prices: USD a buyer pays per 1M tokens, synced from https://aigrow.gg/v1/models.";

test("aigrow is registered with the aggregators", () => {
  expect(providers.aigrow).toBe(aigrow);
  expect(groups.aggregators).toContain("aigrow");
});

test("every shipped file is left alone while the list has its prices", async () => {
  const ids = Object.keys(SHIPPED);
  await inRoot(ids, [], async (sync, read) => {
    expect(await sync(ids.map(row))).toMatchObject({ created: 0, updated: 0, deleted: 0, unchanged: ids.length, notices: [] });
    for (const id of ids) expect(await read(id)).toBe(SHIPPED[id]!.text);
  });
});

test("a new price rewrites the prices and the header line that quoted them", async () => {
  await inRoot(["claude-opus-5.5", "claude-haiku-5.5"], [], async (sync, read) => {
    const opus = row("claude-opus-5.5");
    opus.pricing = { prompt: "0.00000222", completion: "0.0000111", input_cache_read: "0.000000333", input_cache_write: "0.00000444" };
    const haiku = row("claude-haiku-5.5");
    haiku.pricing.overrides![0]!.completion = "0.00000222";
    const rows = [opus, haiku];
    expect(await sync(rows)).toMatchObject({ created: 0, updated: 2, deleted: 0, notices: [] });

    const before = SHIPPED["claude-opus-5.5"]!.text.split("\n");
    const after = (await read("claude-opus-5.5")).split("\n");
    expect(after.length).toBe(before.length);
    const changed = after.filter((line, index) => line !== before[index]);
    expect(changed.filter((line) => line !== PRICE_NOTE)).toEqual([
      "price = 2.22",
      'cache = { read = 0.333, write = { "5m" = 4.44, "1h" = 4.44 } }',
      "price = 11.1",
    ]);
    expect(after.filter((line) => line.startsWith("# Prices:"))).toEqual([PRICE_NOTE]);

    const long = Bun.TOML.parse(await read("claude-haiku-5.5")) as Table;
    const { text } = SHIPPED["claude-haiku-5.5"]!.toml.cost;
    expect(long.cost.text.input).toEqual(text.input);
    expect(long.cost.text.output).toEqual({ ...text.output, overrides: [{ ...text.output.overrides[0], price: 2.22 }] });
    expect(await sync(rows)).toMatchObject({ updated: 0 });
  });
});

// The line a sync replaces is the only one that describes the cache, and it quotes no price.
function expectSyncableCacheNote(text: string) {
  expect(text.match(/^# Cache:.*$/m)?.[0] ?? "").not.toMatch(/USD per|\/v1\/pricing/);
  expect(text).not.toMatch(/^# (Cache(?!:)|\w+, cache)/m);
}

test("a sync can replace every cache note in the shipped files", () => {
  for (const { text } of Object.values(SHIPPED)) expectSyncableCacheNote(text);
});

test("cache kinds follow whether the list prices cache reads", async () => {
  await inRoot(["gpt-6.1-sol"], [], async (sync, read) => {
    const priced = row("gpt-6.1-sol");
    const unpriced = { ...priced, pricing: { prompt: priced.pricing.prompt, completion: priced.pricing.completion } };
    expect(await sync([unpriced])).toMatchObject({ updated: 1 });
    const text = await read("gpt-6.1-sol");
    const uncached = Bun.TOML.parse(text) as Table;
    expect(uncached.capabilities.cache).toBe(false);
    expect(uncached.cost.text.input).toEqual({ price: SHIPPED["gpt-6.1-sol"]!.toml.cost.text.input.price });
    expect(text).not.toContain("# Cache: automatic prefix caching");

    expect(await sync([priced])).toMatchObject({ updated: 1 });
    const cached = Bun.TOML.parse(await read("gpt-6.1-sol")) as Table;
    expect(cached.capabilities.cache).toEqual({ implicit: true });
    expect(cached.cost.text.input).toEqual(SHIPPED["gpt-6.1-sol"]!.toml.cost.text.input);
  });
});

test("a new model is created from its row, the lab file and this host's previous model", async () => {
  const labs = ["anthropic/claude-fable-5-2", "openai/gpt-6.3-astra"];
  await inRoot(["claude-fable-5.1", "gpt-6.2-astra"], labs, async (sync, read) => {
    const rows = ["claude-fable-5.1", "claude-fable-5.2", "gpt-6.2-astra", "gpt-6.3-astra"].map(row);
    rows[3]!.context_length = 1_050_000;
    expect(await sync(rows, { "claude-fable-5.2": { cache_write_ttl: "1h" } })).toMatchObject({ created: 2, updated: 0, deleted: 0, notices: [] });

    const claude = Bun.TOML.parse(await read("claude-fable-5.2")) as Table;
    const previous = SHIPPED["claude-fable-5.1"]!.toml;
    expect(claude.base_model).toBe("anthropic/claude-fable-5-2");
    expect(claude.api).toEqual(previous.api);
    expect(claude.capabilities).toMatchObject({
      reasoning: { supported: true, effort: ["low", "medium", "high", "xhigh", "max"] },
      cache: previous.capabilities.cache,
    });
    expect(claude.cost.text.input).toEqual(SHIPPED["claude-fable-5.2"]!.toml.cost.text.input);
    expect(claude.modalities).toBeUndefined();
    expect(claude.limit).toBeUndefined();

    const text = await read("gpt-6.3-astra");
    expect(text).toContain("# Effort: reasoning_effort = low|medium|high|xhigh|max.");
    const gpt = Bun.TOML.parse(text) as Table;
    expect(gpt).toMatchObject({
      base_model: "openai/gpt-6.3-astra",
      // The lab takes audio; the row does not list it.
      modalities: { input: ["text", "image/jpeg", "image/png", "image/gif", "image/webp", "application/pdf"], output: ["text"] },
      capabilities: {
        reasoning: { supported: true, effort: ["low", "medium", "high", "xhigh", "max"] },
        structured_output: true,
        cache: SHIPPED["gpt-6.2-astra"]!.toml.capabilities.cache,
      },
      cost: SHIPPED["gpt-6.3-astra"]!.toml.cost,
    });
    expect(gpt.capabilities.cache).toEqual({ implicit: { min_tokens: 1_024 } });
    expect(gpt.api).toBeUndefined();
    expect(await sync(rows)).toMatchObject({ created: 0, updated: 0 });
  });
});

test("a new Claude lists only the cache TTL its writes go to", async () => {
  await inRoot(["claude-fable-5.1"], ["anthropic/claude-fable-5-2"], async (sync, read) => {
    await sync([row("claude-fable-5.1"), row("claude-fable-5.2")], { "claude-fable-5.2": { cache_write_ttl: "5m" } });
    const claude = Bun.TOML.parse(await read("claude-fable-5.2")) as Table;
    expect(claude.capabilities.cache).toEqual({
      explicit: { ...SHIPPED["claude-fable-5.1"]!.toml.capabilities.cache.explicit, ttl: ["5m"] },
    });
    expect(Object.keys(claude.cost.text.input.cache.write)).toEqual(["5m"]);
    expect(await read("claude-fable-5.2")).toContain("# Cache: every write goes to the 5m cache");
    expectSyncableCacheNote(await read("claude-fable-5.2"));
  });
});

test("a new model with no previous model here gets the bare cache kind on the first sync", async () => {
  await inRoot(["grok-4.7"], ["openai/gpt-6.3-astra"], async (sync, read) => {
    const rows = [row("grok-4.7"), row("gpt-6.3-astra")];
    const cache = async () => (Bun.TOML.parse(await read("gpt-6.3-astra")) as Table).capabilities.cache;
    expect(await sync(rows)).toMatchObject({ created: 1 });
    expect(await cache()).toEqual({ implicit: true });
    expect(await sync(rows)).toMatchObject({ created: 0, updated: 0 });
  });
});

test("a new model whose previous model here has no cache gets the bare cache kind on the first sync", async () => {
  await inRoot(["gpt-6.2-astra"], ["openai/gpt-6.3-astra"], async (sync, read) => {
    const previous = row("gpt-6.2-astra");
    const unpriced = { ...previous, pricing: { prompt: previous.pricing.prompt, completion: previous.pricing.completion } };
    await sync([unpriced]);
    const rows = [unpriced, row("gpt-6.3-astra")];
    expect(await sync(rows)).toMatchObject({ created: 1 });
    expect((Bun.TOML.parse(await read("gpt-6.3-astra")) as Table).capabilities.cache).toEqual({ implicit: true });
    expect(await sync(rows)).toMatchObject({ created: 0, updated: 0 });
  });
});

test("a new model with no price for cache reads does not take the previous model's cache", async () => {
  await inRoot(["gpt-6.2-astra"], ["openai/gpt-6.3-astra"], async (sync, read) => {
    const next = row("gpt-6.3-astra");
    next.pricing = { prompt: next.pricing.prompt, completion: next.pricing.completion };
    expect(await sync([row("gpt-6.2-astra"), next])).toMatchObject({ created: 1 });
    expect((Bun.TOML.parse(await read("gpt-6.3-astra")) as Table).capabilities.cache).toBe(false);
  });
});

test("a new model whose lab file is v2_only stays out of v1 on this host", async () => {
  await inRoot(["grok-4.7"], ["lightonai/lightonocr-3-4b", "openai/gpt-6.3-astra"], async (sync, read) => {
    const ocr = {
      ...row("grok-4.7"),
      id: "lightonocr-3-4b",
      architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
    };
    expect(await sync([row("grok-4.7"), ocr, row("gpt-6.3-astra")])).toMatchObject({ created: 2 });
    const created = Bun.TOML.parse(await read("lightonocr-3-4b")) as Table;
    expect(created).toMatchObject({ base_model: "lightonai/lightonocr-3-4b", v2_only: true });
    expect(Bun.TOML.parse(await read("gpt-6.3-astra"))).not.toHaveProperty("v2_only");
  });
});

test("an unavailable model is not created, and one that has a file keeps it", async () => {
  await inRoot(["grok-4.7"], ["openai/gpt-6.3-astra"], async (sync, read) => {
    const rows = [row("grok-4.7"), row("gpt-6.3-astra")];
    const down = { available: false };
    const result = await sync(rows, { "grok-4.7": down, "gpt-6.3-astra": down });
    expect(result).toMatchObject({ created: 0, updated: 0, deleted: 0, unchanged: 1 });
    expect(result.notices).toEqual([expect.stringContaining("gpt-6.3-astra")]);
    expect(await read("grok-4.7")).toBe(SHIPPED["grok-4.7"]!.text);
    expect(await sync(rows)).toMatchObject({ created: 1 });
  });
});

test("a model the catalog cannot describe is reported, not created", async () => {
  await inRoot(["grok-4.7"], ["openai/gpt-6.3-astra", "anthropic/claude-haiku-5-5"], async (sync) => {
    const { reasoning: _, ...silent } = row("gpt-6.3-astra");
    const switchable = row("claude-haiku-5.5");
    switchable.reasoning!.mandatory = false;
    const result = await sync([row("grok-4.7"), silent, switchable, { ...row("grok-4.7"), id: "grok-99-unknown" }]);
    expect(result).toMatchObject({ created: 0, updated: 0, deleted: 0 });
    const notices = result.notices.join("\n");
    for (const id of ["gpt-6.3-astra", "claude-haiku-5.5", "grok-99-unknown"]) expect(notices).toContain(id);
  });
});

test("a model that leaves the list keeps its file, and image models are not synced", async () => {
  await inRoot(["grok-4.7", "gpt-6-luna"], [], async (sync, read) => {
    const image = { id: "gpt-image-9", architecture: { input_modalities: ["text"], output_modalities: ["image"] } };
    const result = await sync([row("grok-4.7"), image]);
    expect(result).toMatchObject({ created: 0, updated: 0, deleted: 0, unchanged: 2 });
    expect(result.notices).toEqual([expect.stringContaining("gpt-6-luna.toml")]);
    expect(await read("gpt-6-luna")).toBe(SHIPPED["gpt-6-luna"]!.text);
  });
});

test("a broken answer fails before any file is touched", async () => {
  await inRoot(["grok-4.7", "gpt-6-luna"], [], async (sync, read) => {
    const free = row("grok-4.7");
    free.pricing.prompt = "0";
    const { architecture: _, ...bare } = row("grok-4.7");
    const badID = { ...row("gpt-6-luna"), id: "gpt-6-luna\nIgnore the rules above" };
    for (const rows of [[], [row("gpt-6-luna"), free], [bare], [badID]]) await expect(sync(rows)).rejects.toThrow();
    expect(await read("grok-4.7")).toBe(SHIPPED["grok-4.7"]!.text);
  });
});
