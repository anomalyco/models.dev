import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { groups, providers, syncProvider, type SyncProvider } from "../src/sync/index.js";
import { patchCost, saygm, type SaygmModel } from "../src/sync/providers/saygm.js";

const REPO = path.join(import.meta.dirname, "..", "..", "..");
const SHIPPED_DIR = path.join(REPO, "providers", "saygm", "models");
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

const patch = (...args: Parameters<typeof patchCost>) => patchCost(...args) as Table | undefined;

const nano = (usd: number) => Math.round(usd * 1e9);

// The route ceiling SayGM has to list for a shipped file to be left alone: the
// file's own prices, in nano-dollars, under the dimension names of
// GET https://api.saygm.com/v1/models.
function ceilingOf(cost: Table) {
  const dims: Record<string, number> = {};
  const put = (key: string, usd: unknown) => {
    if (typeof usd === "number") dims[key] = nano(usd);
  };
  const cache = (prefix: string, node: Table | undefined) => {
    put(`${prefix}cache_read_per_mtok_ndollars`, node?.read);
    if (typeof node?.write === "number") put(`${prefix}cache_write_per_mtok_ndollars`, node.write);
    put(`${prefix}cache_write_5m_per_mtok_ndollars`, node?.write?.["5m"]);
    put(`${prefix}cache_write_1h_per_mtok_ndollars`, node?.write?.["1h"]);
  };
  const input = cost.text?.input;
  const output = cost.text?.output;
  put("input_per_mtok_ndollars", input?.price);
  put("output_per_mtok_ndollars", output?.price);
  cache("", input?.cache);
  const long = input?.overrides?.[0];
  if (long !== undefined) {
    dims.long_context_threshold_tokens = long.when.context.gt;
    put("long_context_input_per_mtok_ndollars", long.price);
    put("long_context_output_per_mtok_ndollars", output?.overrides?.[0]?.price);
    cache("long_context_", long.cache);
  }
  put("audio_input_per_mtok_ndollars", cost.audio?.input?.price);
  put("image_output_per_mtok_ndollars", cost.image?.output?.price);
  return dims;
}

// floor and the retail ceiling differ from route_ceiling, so a sync that read
// either would fail the fixed-point test.
function row(id: string, dims: Record<string, number>, extra: Partial<SaygmModel> = {}) {
  const scaled = (factor: number) =>
    Object.fromEntries(Object.entries(dims).map(([key, value]) => [key, key.endsWith("_tokens") ? value : Math.round(value * factor)]));
  return {
    id,
    object: "model",
    available: true,
    api_shapes: ["chat.completions"],
    price_range: {
      unit: "ndollars_per_mtok",
      currency: "USD",
      floor: { basis: "cheapest_eligible_offer", dimensions: scaled(0.5) },
      route_ceiling: { basis: "highest_eligible_offer", dimensions: dims },
      ceiling: { basis: "published_retail", dimensions: scaled(1.5) },
    },
    ...extra,
  };
}

function list(ids: string[], change: Record<string, (dims: Record<string, number>) => void> = {}) {
  return {
    object: "list",
    data: ids.map((id) => {
      const dims = ceilingOf(SHIPPED[id]!.toml.cost);
      change[id]?.(dims);
      return row(id, dims);
    }),
  };
}

async function inRoot(ids: string[], run: (modelsDir: string) => Promise<void>) {
  const root = await mkdtemp(path.join(tmpdir(), "models-dev-saygm-"));
  const modelsDir = path.join(root, "providers", "saygm", "models");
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

function saygmAt(modelsDir: string, source: () => unknown): SyncProvider<SaygmModel> {
  return { ...saygm, modelsDir, async fetchModels() { return source(); } };
}

const read = (modelsDir: string, id: string) => readFile(path.join(modelsDir, `${id}.toml`), "utf8");

// One file per price shape: two cache-write TTLs, a context override with a
// cache read, and image plus audio prices.
const SAMPLE = ["claude-sonnet-4-6", "gpt-5.5", "gemini-3.1-flash-image", "gemini-3.6-flash", "glm-5.2"];

test("saygm is registered and runs with the direct providers", () => {
  expect(providers.saygm).toBe(saygm);
  expect(groups.direct).toContain("saygm");
});

test("every shipped file is a fixed point of its own route ceiling", async () => {
  const ids = Object.keys(SHIPPED);
  await inRoot(ids, async (modelsDir) => {
    const provider = saygmAt(modelsDir, () => list(ids));
    for (const result of [await syncProvider(provider), await syncProvider(provider)]) {
      expect(result).toMatchObject({ created: 0, updated: 0, deleted: 0, unchanged: ids.length, notices: [] });
    }
    for (const id of ids) expect(await read(modelsDir, id)).toBe(SHIPPED[id]!.text);
  });
});

test("a new route ceiling rewrites the price lines and nothing else", async () => {
  await inRoot(SAMPLE, async (modelsDir) => {
    const double = (dims: Record<string, number>) => {
      for (const key of Object.keys(dims)) if (key !== "long_context_threshold_tokens") dims[key]! *= 2;
    };
    const catalog = list(SAMPLE, Object.fromEntries(SAMPLE.map((id) => [id, double])));
    const result = await syncProvider(saygmAt(modelsDir, () => catalog));
    expect(result).toMatchObject({ created: 0, updated: SAMPLE.length, deleted: 0, notices: [] });
    for (const id of SAMPLE) {
      // The writer also collapses a doubled blank line, so compare without them.
      const before = SHIPPED[id]!.text.split("\n").filter(Boolean);
      const after = (await read(modelsDir, id)).split("\n").filter(Boolean);
      expect(after.length).toBe(before.length);
      const changed = after.filter((line, index) => line !== before[index]);
      expect(changed.length).toBeGreaterThan(0);
      for (const line of changed) expect(line).toMatch(/^(price = |cache = \{ read = )/);
      const toml = Bun.TOML.parse(await read(modelsDir, id)) as Table;
      const doubled = ceilingOf(SHIPPED[id]!.toml.cost);
      double(doubled);
      expect(ceilingOf(toml.cost)).toEqual(doubled);
    }
    expect(await syncProvider(saygmAt(modelsDir, () => catalog))).toMatchObject({ updated: 0 });
  });
});

test("a price the file does not author is never added", () => {
  const cost = structuredClone(SHIPPED["gemini-3.1-flash-image"]!.toml.cost);
  expect(cost.audio).toBeUndefined();
  const dims = { ...ceilingOf(cost), audio_input_per_mtok_ndollars: 1, cache_read_per_mtok_ndollars: 1 };
  const patched = patch(row("gemini-3.1-flash-image", dims) as SaygmModel, cost)!;
  expect(patched.audio).toBeUndefined();
  expect(patched.text.input.cache).toBeUndefined();
  expect(patched).toEqual(cost);

  // glm-5.2 authors a cache read only; a write SayGM quotes stays out.
  const glm = SHIPPED["glm-5.2"]!.toml.cost;
  const write = { ...ceilingOf(glm), cache_write_per_mtok_ndollars: 1, cache_write_5m_per_mtok_ndollars: 1 };
  expect(patch(row("glm-5.2", write) as SaygmModel, glm)).toEqual(glm);
});

test("a dimension the list omits keeps its authored price", () => {
  const cost = SHIPPED["claude-sonnet-4-6"]!.toml.cost;
  const { cache_write_1h_per_mtok_ndollars: _, ...dims } = ceilingOf(cost);
  const patched = patch(row("claude-sonnet-4-6", { ...dims, input_per_mtok_ndollars: 1 }) as SaygmModel, cost)!;
  expect(patched.text.input.price).toBe(1e-9);
  expect(patched.text.input.cache.write["1h"]).toBe(cost.text.input.cache.write["1h"]);
});

test("a context override that no longer matches SayGM's threshold is left alone and reported", () => {
  const cost = SHIPPED["gpt-5.5"]!.toml.cost;
  const notices: string[] = [];
  const dims = { ...ceilingOf(cost), long_context_threshold_tokens: 400_000 };
  const patched = patch(row("gpt-5.5", dims) as SaygmModel, cost, notices)!;
  expect(patched.text.input.overrides).toEqual(cost.text.input.overrides);
  expect(notices).toEqual([
    expect.stringContaining("gpt-5.5: the file's context override at 272000 tokens does not match SayGM's 400000"),
    expect.stringContaining("gpt-5.5: the file's context override at 272000 tokens does not match SayGM's 400000"),
  ]);

  const flat = patch(row("glm-5.2", { ...ceilingOf(SHIPPED["glm-5.2"]!.toml.cost), long_context_threshold_tokens: 200_000 }) as SaygmModel, SHIPPED["glm-5.2"]!.toml.cost, notices);
  expect(flat).toEqual(SHIPPED["glm-5.2"]!.toml.cost);
  expect(notices.at(-1)).toContain("glm-5.2: SayGM prices context above 200000 tokens separately");
});

test("unavailable, missing and media rows change no file; new chat ids are reported", async () => {
  await inRoot(["glm-5.2", "gpt-5.5"], async (modelsDir) => {
    const catalog = list(["glm-5.2", "gpt-5.5"], { "glm-5.2": (dims) => { dims.input_per_mtok_ndollars = 1; } });
    catalog.data[0] = { ...catalog.data[0]!, available: false };
    catalog.data.push(
      row("gpt-6.2-sol", ceilingOf(SHIPPED["gpt-5.5"]!.toml.cost)),
      row("gpt-6.3-preview", {}, { available: false }),
      {
        ...row("google/veo-3.1-fast", { output_per_video_second_ndollars: 150_000_000 }, { api_shapes: ["videos"] }),
        price_range: { unit: "ndollars_per_video_second", currency: "USD", route_ceiling: { basis: "highest_eligible_offer", dimensions: { output_per_video_second_ndollars: 150_000_000 } } },
      } as any,
    );
    const result = await syncProvider(saygmAt(modelsDir, () => catalog));
    expect(result).toMatchObject({ created: 0, updated: 0, deleted: 0, files: [] });
    expect(await read(modelsDir, "glm-5.2")).toBe(SHIPPED["glm-5.2"]!.text);
    const notices = result.notices.join("\n");
    expect(notices).toContain("`glm-5.2.toml`");
    expect(notices).toContain("`gpt-6.2-sol`");
    expect(notices).toContain("`google/veo-3.1-fast`");
    expect(notices).not.toContain("gpt-6.3-preview");
  });
});

test("an empty list deletes nothing", async () => {
  await inRoot(["glm-5.2", "gpt-5.5"], async (modelsDir) => {
    const result = await syncProvider(saygmAt(modelsDir, () => ({ object: "list", data: [] })));
    expect(result).toMatchObject({ created: 0, updated: 0, deleted: 0, unchanged: 2 });
    expect(result.notices).toEqual([expect.stringContaining("retained")]);
  });
});

test("a price in another currency fails the run", () => {
  const raw = list(["glm-5.2"]);
  (raw.data[0]!.price_range as Table).currency = "EUR";
  expect(() => saygm.parseModels(raw)).toThrow();
});
