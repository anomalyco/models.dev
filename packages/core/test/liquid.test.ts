import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { groups, providers, syncProvider, type SyncProvider } from "../src/sync/index.js";
import { fetchLiquidModels, liquid, type LiquidModel } from "../src/sync/providers/liquid.js";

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

// The row of GET /v1/exchange/models that leaves a shipped file alone: its own
// prices as the reference price, scaled by `factor`.
function row(id: string, factor = 1): LiquidModel {
  const text = SHIPPED[id]!.toml.cost.text;
  return {
    model: id,
    kind: null,
    providers: 4,
    reference_price: {
      input_usd_per_mtok: text.input.price * factor,
      cache_read_usd_per_mtok: text.input.cache.read * factor,
      output_usd_per_mtok: text.output.price * factor,
      since: "2026-12-14T14:10:01.124100701Z",
    },
  };
}

// Chat models the exchange prices that have no file, and a video model, which has no reference price.
const UNLISTED: LiquidModel[] = [
  {
    model: "MiniMax-M3.1-Flash",
    reference_price: { input_usd_per_mtok: 0.315, output_usd_per_mtok: 1.26, since: "2026-12-14T14:10:01Z" },
  },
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

test("a new reference price rewrites the price lines and nothing else", async () => {
  await inRoot(PRICED, async (modelsDir) => {
    const catalog = PRICED.map((id) => row(id, 2));
    const result = await syncProvider(liquidAt(modelsDir, () => catalog));
    expect(result).toMatchObject({ created: 0, updated: PRICED.length, deleted: 0, notices: [] });
    for (const id of PRICED) {
      const before = SHIPPED[id]!.text.split("\n");
      const after = (await read(modelsDir, id)).split("\n");
      expect(after.length).toBe(before.length);
      const changed = after.filter((line, index) => line !== before[index]);
      expect(changed).toHaveLength(3);
      for (const line of changed) expect(line).toMatch(/^(price = |cache = \{ read = )/);
      const text = (Bun.TOML.parse(await read(modelsDir, id)) as Table).cost.text;
      const reference = row(id, 2).reference_price!;
      expect([text.input.price, text.input.cache.read, text.output.price]).toEqual([
        reference.input_usd_per_mtok,
        reference.cache_read_usd_per_mtok,
        reference.output_usd_per_mtok,
      ]);
    }
    expect(await syncProvider(liquidAt(modelsDir, () => catalog))).toMatchObject({ updated: 0 });
  });
});

test("a price drops the float error of the JSON number", async () => {
  await inRoot(["glm-5.3"], async (modelsDir) => {
    const glm = row("glm-5.3");
    glm.reference_price!.input_usd_per_mtok = 0.1 + 0.2;
    await syncProvider(liquidAt(modelsDir, () => [glm]));
    expect((Bun.TOML.parse(await read(modelsDir, "glm-5.3")) as Table).cost.text.input.price).toBe(0.3);
  });
});

test("a missing reference price or kind keeps the authored price", async () => {
  // The exchange keeps its samples in memory, so for about two hours after a
  // restart every row has no reference price.
  await inRoot(["glm-5.3", "kimi-k3"], async (modelsDir) => {
    const { reference_price: _, ...glm } = row("glm-5.3", 2);
    const kimi = row("kimi-k3", 2);
    delete kimi.reference_price!.cache_read_usd_per_mtok;
    const result = await syncProvider(liquidAt(modelsDir, () => [glm, kimi]));
    expect(result).toMatchObject({ updated: 1, unchanged: 1 });
    expect(await read(modelsDir, "glm-5.3")).toBe(SHIPPED["glm-5.3"]!.text);
    const shipped = SHIPPED["kimi-k3"]!.toml.cost.text;
    const text = (Bun.TOML.parse(await read(modelsDir, "kimi-k3")) as Table).cost.text;
    expect(text.input.cache.read).toBe(shipped.input.cache.read);
    expect(text.input.price).toBe(shipped.input.price * 2);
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
    (glm.reference_price as Table).input_usd_per_mtok = input_usd_per_mtok;
    expect(() => liquid.parseModels([glm])).toThrow();
  }
  expect(() => liquid.parseModels({ data: [row("glm-5.3")] })).toThrow();
});

test("fetches the public list without auth and fails on an error status", async () => {
  const calls: unknown[][] = [];
  const ok = (async (...args: unknown[]) => {
    calls.push(args);
    return new Response(JSON.stringify([row("glm-5.3")]));
  }) as unknown as typeof fetch;
  expect(await fetchLiquidModels(ok)).toEqual([row("glm-5.3")]);
  expect(calls).toEqual([["https://router.inference.ai.exchange/v1/exchange/models"]]);
  const down = (async () => new Response("", { status: 503, statusText: "Service Unavailable" })) as unknown as typeof fetch;
  await expect(fetchLiquidModels(down)).rejects.toThrow("Architect Inference models request failed: 503 Service Unavailable");
});
