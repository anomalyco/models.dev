import { expect, test } from "bun:test";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { syncProvider } from "../src/sync/index.js";
import { clod, ClodCatalog } from "../src/sync/providers/clod.js";

type Row = Record<string, any>;

const fixture = async () =>
  ClodCatalog.parse(await Bun.file(path.join(import.meta.dir, "fixtures/clod-catalog.json")).json());

const row = (models: Row[], id: string) => {
  const found = models.find((m) => m.id === id);
  if (!found) throw new Error("fixture has no " + id);
  return found;
};

const setPrice = (m: Row, key: string, price: number | undefined) => {
  const prices = m.pricing.prices as Row[];
  const i = prices.findIndex((p) => p.key === key);
  if (price === undefined) {
    if (i >= 0) prices.splice(i, 1);
  } else if (i >= 0) prices[i]!.price = price;
  else prices.push({ key, price, unit: "tokens", per_quantity: 1000000 });
};

async function withRoot<T>(fn: (root: string, read: (file: string) => Promise<string>) => Promise<T>) {
  const root = await mkdtemp(path.join(tmpdir(), "clod-sync-"));
  try {
    await cp("providers/clod", path.join(root, "providers/clod"), { recursive: true });
    await cp("models", path.join(root, "models"), { recursive: true });
    const read = (file: string) => Bun.file(path.join(root, "providers/clod/models/clod", file + ".toml")).text();
    return await fn(root, read);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function provider(root: string, models: Row[]) {
  return { ...clod, modelsDir: path.join(root, "providers/clod/models"), fetchModels: async () => ({ models }) };
}

test("checked-in CLōD fixture matches the catalog files and a second sync is idempotent", async () => {
  const { models } = await fixture();
  expect(models.length).toBe(30);
  await withRoot(async (root) => {
    const p = provider(root, models);
    const first = await syncProvider(p, { openIssues: false, dir: root });
    expect([first.created, first.updated, first.deleted, first.unchanged]).toEqual([0, 0, 0, 30]);
    const second = await syncProvider(p, { openIssues: false, dir: root });
    expect([second.created, second.updated, second.deleted, second.unchanged]).toEqual([0, 0, 0, 30]);
  });
});

test("restores changed prices, cached-input prices, limits and free-tier zeros, keeping authored fields", async () => {
  const { models } = await fixture();
  await withRoot(async (root, read) => {
    const before = Object.fromEntries(
      await Promise.all(
        ["deepseek-v4-pro", "glm-5p3", "gemma-4-31b-it", "trinity-mini", "bge-m3"].map(async (f) => [f, await read(f)]),
      ),
    ) as Record<string, string>;
    const dir = path.join(root, "providers/clod/models/clod");
    await Bun.write(path.join(dir, "deepseek-v4-pro.toml"), before["deepseek-v4-pro"]!
      .replace("price = 1.32", "price = 9.99").replace("read = 0.13", "read = 0.99"));
    await Bun.write(path.join(dir, "glm-5p3.toml"), before["glm-5p3"]!.replace("output = 32_768", "output = 16_384"));
    await Bun.write(path.join(dir, "gemma-4-31b-it.toml"), before["gemma-4-31b-it"]!.replace("context = 256_000", "context = 100_000"));
    await Bun.write(path.join(dir, "trinity-mini.toml"), before["trinity-mini"]!.replace("[cost.text.input]\nprice = 0", "[cost.text.input]\nprice = 0.5"));
    await Bun.write(path.join(dir, "bge-m3.toml"), before["bge-m3"]!.replace("price = 0.01", "price = 0.5"));

    const result = await syncProvider(provider(root, models), { openIssues: false, dir: root });
    expect(result.updated).toBe(5);
    for (const [file, content] of Object.entries(before)) expect(await read(file)).toBe(content);

    const deepseek = await read("deepseek-v4-pro");
    expect(deepseek).toContain('reasoning = { supported = true, effort = ["none", "low", "high", "max"] }');
    expect(deepseek).toContain("cache = { implicit = true }");
    expect(deepseek).toContain('compatibility = { reasoning_field = "reasoning_content" }');
    expect(deepseek.startsWith("# CLōD catalog:")).toBe(true);
    const bge = await read("bge-m3");
    expect(bge).toContain('sdk = { opencodeai = "@opencode/ai/providers/openai-compatible/embeddings" }');
  });
});

test("adds and removes the cached-input price as the catalog does", async () => {
  const { models } = await fixture();
  await withRoot(async (root, read) => {
    const original = await read("deepseek-v4-pro");
    const withdrawn = structuredClone(models) as Row[];
    setPrice(row(withdrawn, "clod/deepseek-v4-pro"), "cached_input_per_1m_tokens", undefined);
    expect((await syncProvider(provider(root, withdrawn), { openIssues: false, dir: root })).updated).toBe(1);
    const without = await read("deepseek-v4-pro");
    expect(without).not.toContain("read = 0.13");
    expect(without).toContain("price = 1.32");

    expect((await syncProvider(provider(root, models), { openIssues: false, dir: root })).updated).toBe(1);
    expect(await read("deepseek-v4-pro")).toBe(original);
  });
});

test("deprecation is applied and cleared on the file's status", async () => {
  const { models } = await fixture();
  await withRoot(async (root, read) => {
    const original = await read("glm-5p3");
    expect(original).not.toContain("status");
    const deprecated = structuredClone(models) as Row[];
    row(deprecated, "clod/glm-5p3").deprecated = true;

    const applied = await syncProvider(provider(root, deprecated), { openIssues: false, dir: root });
    expect(applied.updated).toBe(1);
    const marked = await read("glm-5p3");
    expect(marked).toContain('status = "deprecated"');
    expect(marked).toContain('effort = ["low", "high", "max"]');
    expect((await syncProvider(provider(root, deprecated), { openIssues: false, dir: root })).unchanged).toBe(30);

    // glm-5p3 stays deprecated here. The embedding files are v2-only and carry no v1 cost; deprecation works there too.
    const embedding = structuredClone(models) as Row[];
    row(embedding, "clod/glm-5p3").deprecated = true;
    row(embedding, "clod/bge-m3").deprecated = true;
    expect((await syncProvider(provider(root, embedding), { openIssues: false, dir: root })).updated).toBe(1);
    expect(await read("bge-m3")).toContain('status = "deprecated"');

    const cleared = await syncProvider(provider(root, models), { openIssues: false, dir: root });
    expect(cleared.updated).toBe(2);
    expect(await read("glm-5p3")).toBe(original);
    expect(await read("bge-m3")).not.toContain("status");
  });
});

test("a truncated or malformed catalog is rejected", () => {
  expect(() => ClodCatalog.parse({ models: [] })).toThrow("truncated");
  expect(() => ClodCatalog.parse({ models: [{ id: "clod/x" }] })).toThrow();
});

test("lab limits are read from the catalog root passed in options.dir", async () => {
  const { models } = await fixture();
  await withRoot(async (root, read) => {
    // CLōD's trinity-mini context (128,000) differs from the lab's 131,072, so the file overrides it.
    const before = await read("trinity-mini");
    expect(before).toContain("context = 128_000");
    // Make the lab entry in this root agree with CLōD; the override is then redundant and must be dropped.
    const lab = path.join(root, "models/arcee-ai/trinity-mini.toml");
    await Bun.write(lab, (await Bun.file(lab).text()).replace("context = 131_072", "context = 128_000"));
    const result = await syncProvider(provider(root, models), { openIssues: false, dir: root });
    expect(result.updated).toBe(1);
    expect(await read("trinity-mini")).not.toContain("context = 128_000");
  });
});
