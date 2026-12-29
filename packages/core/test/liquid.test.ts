import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { groups, providers, syncProvider, type SyncProvider } from "../src/sync/index.js";
import { fetchLiquidModels, liquid, lowestCost, type LiquidModel } from "../src/sync/providers/liquid.js";

const REPO = path.join(import.meta.dirname, "..", "..", "..");
const SHIPPED_DIR = path.join(REPO, "providers", "liquid", "models");
const LAB_DIR = path.join(REPO, "models");

type Table = Record<string, any>;

const SHIPPED = Object.fromEntries(
  readdirSync(SHIPPED_DIR)
    .filter((file) => file.endsWith(".toml"))
    .map((file) => {
      const text = readFileSync(path.join(SHIPPED_DIR, file), "utf8");
      return [file.slice(0, -5), { text, toml: Bun.TOML.parse(text) as Table }];
    }),
);
const PRICED = Object.keys(SHIPPED).filter((id) => SHIPPED[id]!.toml.cost !== undefined);

const hoursAgo = (hours: number) => new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();

// The row of GET /v1/exchange/models that leaves a shipped file alone: its own
// prices as the lowest price, scaled by `factor`.
function row(id: string, factor = 1, since = hoursAgo(23)): LiquidModel {
  const text = SHIPPED[id]!.toml.cost.text;
  return {
    model: id,
    providers: 4,
    lowest_price: {
      input_usd_per_mtok: text.input.price * factor,
      cache_read_usd_per_mtok: (text.input.cache?.read ?? text.input.price) * factor,
      output_usd_per_mtok: text.output.price * factor,
      since,
    },
  };
}

// Rows the exchange prices that have no file: a chat model, a model with only a
// free offer, a chat model with no price yet, and a video model.
const UNLISTED: LiquidModel[] = [
  {
    model: "MiniMax-M3.1-Flash",
    lowest_price: { input_usd_per_mtok: 0.315, cache_read_usd_per_mtok: 0.063, output_usd_per_mtok: 1.26, since: hoursAgo(23) },
  },
  {
    model: "aplomb-1",
    lowest_price: { input_usd_per_mtok: 0, cache_read_usd_per_mtok: 0, output_usd_per_mtok: 0, since: hoursAgo(23) },
  },
  { model: "new-model", lowest_price: null },
  { model: "Kling 4.0", kind: "video_generation" },
];

async function inRoot(ids: string[], run: (modelsDir: string) => Promise<void>) {
  const root = await mkdtemp(path.join(tmpdir(), "models-dev-liquid-"));
  const modelsDir = path.join(root, "providers", "liquid", "models");
  await mkdir(modelsDir, { recursive: true });
  try {
    await copyFile(path.join(SHIPPED_DIR, "..", "provider.toml"), path.join(modelsDir, "..", "provider.toml"));
    for (const id of ids) {
      const { text, toml } = SHIPPED[id]!;
      await writeFile(path.join(modelsDir, `${id}.toml`), text);
      const base = toml.base_model as string | undefined;
      if (base === undefined) continue;
      await mkdir(path.join(root, "models", path.dirname(base)), { recursive: true });
      await copyFile(path.join(LAB_DIR, `${base}.toml`), path.join(root, "models", `${base}.toml`));
    }
    await run(modelsDir);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function liquidAt(modelsDir: string, source: () => unknown): SyncProvider<LiquidModel> {
  return { ...liquid, modelsDir, async fetchModels() { return source(); } };
}

const read = (modelsDir: string, id: string) => readFile(path.join(modelsDir, `${id}.toml`), "utf8");

test("liquid is registered and runs with the direct providers", () => {
  expect(providers.liquid).toBe(liquid);
  expect(groups.direct).toContain("liquid");
});

test("every shipped file is a fixed point, and models with no file are skipped silently", async () => {
  const ids = Object.keys(SHIPPED);
  expect(ids).toContain("architect.auto");
  await inRoot(ids, async (modelsDir) => {
    const provider = liquidAt(modelsDir, () => [...PRICED.map((id) => row(id)), ...UNLISTED]);
    for (const result of [await syncProvider(provider), await syncProvider(provider)]) {
      // Auto has no row, so it is retained, but it has no price to report.
      expect(result).toMatchObject({ created: 0, updated: 0, deleted: 0, unchanged: ids.length, notices: [] });
    }
    for (const id of ids) expect(await read(modelsDir, id)).toBe(SHIPPED[id]!.text);
  });
});

test("a new lowest price rewrites the price lines and nothing else", async () => {
  await inRoot(PRICED, async (modelsDir) => {
    const catalog = PRICED.map((id) => row(id, 2));
    const result = await syncProvider(liquidAt(modelsDir, () => catalog));
    expect(result).toMatchObject({ created: 0, updated: PRICED.length, deleted: 0, notices: [] });
    for (const id of PRICED) {
      const before = SHIPPED[id]!.text.split("\n");
      const after = (await read(modelsDir, id)).split("\n");
      const changed = after.filter((line) => !before.includes(line));
      expect(changed).toHaveLength(3);
      for (const line of changed) expect(line).toMatch(/^(price = |cache = \{ read = )/);
      const text = (Bun.TOML.parse(await read(modelsDir, id)) as Table).cost.text;
      const lowest = row(id, 2).lowest_price!;
      expect([text.input.price, text.input.cache.read, text.output.price]).toEqual([
        lowest.input_usd_per_mtok,
        lowest.cache_read_usd_per_mtok,
        lowest.output_usd_per_mtok,
      ]);
    }
    expect(await syncProvider(liquidAt(modelsDir, () => catalog))).toMatchObject({ updated: 0 });
  });
});

test("a price drops the float error of the JSON number", async () => {
  await inRoot(["glm-5.3"], async (modelsDir) => {
    const glm = row("glm-5.3");
    glm.lowest_price!.input_usd_per_mtok = 0.1 + 0.2;
    await syncProvider(liquidAt(modelsDir, () => [glm]));
    expect((Bun.TOML.parse(await read(modelsDir, "glm-5.3")) as Table).cost.text.input.price).toBe(0.3);
  });
});

test("a row that gives no usable price keeps the authored price", async () => {
  const free = row("glm-5.3", 2);
  free.lowest_price!.output_usd_per_mtok = 0;
  const { lowest_price: _, ...absent } = row("glm-5.3", 2);
  const kept: Record<string, LiquidModel> = {
    "absent after an exchange release": absent,
    "null": { ...absent, lowest_price: null },
    "samples of 19 hours": row("glm-5.3", 2, hoursAgo(19)),
    "a free offer": free,
    "a move of 1%": row("glm-5.3", 1.01),
  };
  await inRoot(["glm-5.3"], async (modelsDir) => {
    for (const [reason, glm] of Object.entries(kept)) {
      const result = await syncProvider(liquidAt(modelsDir, () => [glm]));
      expect([reason, result.updated]).toEqual([reason, 0]);
      expect(await read(modelsDir, "glm-5.3")).toBe(SHIPPED["glm-5.3"]!.text);
    }
    const result = await syncProvider(liquidAt(modelsDir, () => [row("glm-5.3", 2, hoursAgo(21))]));
    expect(result.updated).toBe(1);
  });
});

test("a move of one rate writes all three, because they come from one offer", () => {
  const glm = row("glm-5.3", 1.01);
  const lowest = glm.lowest_price!;
  lowest.output_usd_per_mtok *= 2;
  const text = SHIPPED["glm-5.3"]!.toml.cost.text;
  const current = { input: text.input.price, output: text.output.price, cache_read: text.input.cache.read };
  const cost = lowestCost(glm, current)!;
  expect(cost.input).toBeCloseTo(lowest.input_usd_per_mtok, 9);
  expect(cost.cache_read).toBeCloseTo(lowest.cache_read_usd_per_mtok, 9);
  expect(cost.output).toBeCloseTo(lowest.output_usd_per_mtok, 9);
});

test("a row of another kind that shares a chat id is skipped", async () => {
  await inRoot(["glm-5.3"], async (modelsDir) => {
    const embeddings = { model: "glm-5.3", kind: "embeddings" };
    const result = await syncProvider(liquidAt(modelsDir, () => [embeddings, row("glm-5.3", 2)]));
    expect(result).toMatchObject({ created: 0, updated: 1, deleted: 0 });
  });
});

test("an empty list deletes nothing and names the retained priced files", async () => {
  await inRoot(["architect.auto", "glm-5.3", "kimi-k3"], async (modelsDir) => {
    const result = await syncProvider(liquidAt(modelsDir, () => []));
    expect(result).toMatchObject({ created: 0, updated: 0, deleted: 0, unchanged: 3 });
    expect(result.notices).toEqual([expect.stringContaining("2 local Architect Inference models")]);
    expect(result.notices[0]).toContain("`glm-5.3.toml`");
    expect(result.notices[0]).not.toContain("architect.auto");
  });
});

test("a negative or non-numeric rate, or a body that is not a list, fails the run", () => {
  for (const input_usd_per_mtok of [-0.1, "0.1", null]) {
    const glm = row("glm-5.3");
    (glm.lowest_price as Table).input_usd_per_mtok = input_usd_per_mtok;
    expect(() => liquid.parseModels([glm])).toThrow();
  }
  expect(() => liquid.parseModels({ data: [row("glm-5.3")] })).toThrow();
});

test("fetches the public list without auth and fails on an error status", async () => {
  const calls: unknown[][] = [];
  const rows = [row("glm-5.3")];
  const ok = (async (...args: unknown[]) => {
    calls.push(args);
    return new Response(JSON.stringify(rows));
  }) as unknown as typeof fetch;
  expect(await fetchLiquidModels(ok)).toEqual(rows);
  expect(calls).toEqual([["https://router.inference.ai.exchange/v1/exchange/models"]]);
  const down = (async () => new Response("", { status: 503, statusText: "Service Unavailable" })) as unknown as typeof fetch;
  await expect(fetchLiquidModels(down)).rejects.toThrow("Architect Inference models request failed: 503 Service Unavailable");
});
