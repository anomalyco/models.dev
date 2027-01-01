import { expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { syncProvider, type SyncProvider } from "../src/sync/index.js";
import { closerouter, fetchCloseRouterModels, parseCloseRouterModels } from "../src/sync/providers/closerouter.js";

const LAB = `schema = 2
name = "Test Model"
description = "Model used by the sync tests"
family = "glm"
open_weights = false
release_date = "2026-01-01"

[modalities]
input = ["text"]
output = ["text"]

[capabilities]
tools = { supported = true }
reasoning = { supported = true }
temperature = true
top_p = true
top_k = true

[limit]
context = 1_000_000
output = 128_000
`;

const HEADER = "# Fixture header: the sync keeps it.";

const file = (cache: string, cost: string, limit = "") => `${HEADER}
schema = 2
base_model = "lab/test"
${limit}
[capabilities]
reasoning = { supported = true, effort = ["low", "high"] }
cache = ${cache}

[api.chat-completions]

${cost}`;

const IMPLICIT = file(
  "{ implicit = true }",
  `[cost.text.input]
price = 1
cache = { read = 0.1 }

[[cost.text.input.overrides]]
when = { context = { gte = 200_001 } }
price = 2
cache = { read = 0.2 }

[cost.text.output]
price = 3

[[cost.text.output.overrides]]
when = { context = { gte = 200_001 } }
price = 6
`,
);

const EXPLICIT = file(
  `{ explicit = { ttl = ["5m", "1h"] } }`,
  `[cost.text.input]
price = 1
cache = { read = 0.1, write = { "5m" = 1.25, "1h" = 2 } }

[cost.text.output]
price = 3
`,
);

const row = (id: string, pricing: Record<string, unknown> = {}, rest: Record<string, unknown> = {}) => ({
  id,
  context_length: 1_000_000,
  max_output_tokens: 128_000,
  output_modalities: ["text"],
  pricing: { unit: "usd_per_million_tokens", input: "1.00000000", output: "3.00000000", cache_read: "0.10000000", ...pricing },
  ...rest,
});

async function sync(files: Record<string, string>, models: unknown[]) {
  const root = await mkdtemp(path.join(tmpdir(), "closerouter-sync-"));
  try {
    const dir = path.join(root, "providers/closerouter/models");
    await mkdir(path.join(root, "models/lab"), { recursive: true });
    await mkdir(path.join(dir, "lab"), { recursive: true });
    await writeFile(path.join(root, "models/lab/test.toml"), LAB);
    await cp(path.join(import.meta.dir, "../../../providers/closerouter/provider.toml"), path.join(dir, "../provider.toml"));
    for (const [id, text] of Object.entries(files)) await writeFile(path.join(dir, `${id}.toml`), text);
    const provider = { ...closerouter, modelsDir: dir, fetchModels: async () => ({ models }) } as SyncProvider<any>;
    const run = () => syncProvider(provider, { dir: root });
    const result = await run();
    const again = await run();
    const read = async (id: string) => {
      const text = await readFile(path.join(dir, `${id}.toml`), "utf8");
      return { text, toml: Bun.TOML.parse(text) as any };
    };
    const out = Object.fromEntries(await Promise.all(Object.keys(files).map(async (id) => [id, await read(id)] as const)));
    return { result, again, out };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("updates prices, context tiers and limits and keeps hand-authored data", async () => {
  const { result, again, out } = await sync({ "lab/a": IMPLICIT }, [
    row(
      "lab/a",
      {
        input: "4.00000000",
        output: "8.00000000",
        cache_read: "0.40000000",
        pricing_tiers: [
          {
            threshold_context_tokens: 200_001,
            input_price_per_million_tokens: "5.00000000",
            output_price_per_million_tokens: "9.00000000",
            cache_read_price_per_million_tokens: "0.50000000",
          },
        ],
      },
      { context_length: 256_000, max_output_tokens: 32_000 },
    ),
  ]);
  const { text, toml } = out["lab/a"]!;
  expect(result.updated).toBe(1);
  expect(again.updated).toBe(0);
  expect(text.startsWith(HEADER)).toBe(true);
  expect(toml.cost.text.input).toEqual({
    price: 4,
    cache: { read: 0.4 },
    overrides: [{ when: { context: { gte: 200_001 } }, price: 5, cache: { read: 0.5 } }],
  });
  expect(toml.cost.text.output).toEqual({
    price: 8,
    overrides: [{ when: { context: { gte: 200_001 } }, price: 9 }],
  });
  expect(toml.limit).toEqual({ context: 256_000, output: 32_000 });
  expect(toml.capabilities).toEqual({
    reasoning: { supported: true, effort: ["low", "high"] },
    cache: { implicit: true },
  });
});

test("removes context tiers the catalog no longer lists", async () => {
  const { out } = await sync({ "lab/a": IMPLICIT }, [row("lab/a")]);
  expect(out["lab/a"]!.toml.cost.text).toEqual({ input: { price: 1, cache: { read: 0.1 } }, output: { price: 3 } });
});

test("follows cache write prices and TTLs on files with explicit caching", async () => {
  const { again, out } = await sync({ "lab/a": EXPLICIT }, [
    row("lab/a", { cache_write_5m: "0.30000000", cache_write_1h: "0.00000000" }),
  ]);
  const { toml } = out["lab/a"]!;
  expect(toml.cost.text.input.cache).toEqual({ read: 0.1, write: { "5m": 0.3 } });
  expect(toml.capabilities.cache).toEqual({ explicit: { ttl: ["5m"] } });
  expect(again.updated).toBe(0);
});

test("does not raise a limit inherited from the lab", async () => {
  const { out } = await sync({ "lab/a": EXPLICIT }, [
    row("lab/a", { cache_write_5m: "1.25", cache_write_1h: "2" }, { context_length: 1_048_576 }),
  ]);
  expect(out["lab/a"]!.toml.limit).toBeUndefined();
});

test("drops a written limit once the catalog value reaches or exceeds the lab's", async () => {
  const limited = file("{ implicit = true }", "[cost.text.input]\nprice = 1\n\n[cost.text.output]\nprice = 3\n", `
[limit]
context = 256_000
output = 32_000
`);
  const above = await sync({ "lab/a": limited }, [
    row("lab/a", {}, { context_length: 1_048_576, max_output_tokens: 384_000 }),
  ]);
  expect(above.out["lab/a"]!.toml.limit).toBeUndefined();
  expect(above.again.updated).toBe(0);
  const mixed = await sync({ "lab/a": limited }, [
    row("lab/a", {}, { context_length: 1_048_576, max_output_tokens: 64_000 }),
  ]);
  expect(mixed.out["lab/a"]!.toml.limit).toEqual({ output: 64_000 });
});

test("neither creates new models nor deletes missing ones", async () => {
  const { result, out } = await sync({ "lab/a": EXPLICIT }, [row("lab/b")]);
  expect(result).toMatchObject({ created: 0, updated: 0, deleted: 0 });
  expect(out["lab/a"]!.text).toBe(EXPLICIT);
});

test("skips media models and rejects bad catalogs", () => {
  const media = { ...row("lab/image"), output_modalities: ["image"], pricing: null };
  expect(parseCloseRouterModels({ models: [media, row("lab/a")] }).map((model) => model.id)).toEqual(["lab/a"]);
  expect(() => parseCloseRouterModels({ models: [] })).toThrow();
  expect(() => parseCloseRouterModels({ models: [media] })).toThrow("no text models");
  expect(() => parseCloseRouterModels({ models: [row("lab/a"), row("lab/a")] })).toThrow("Duplicate");
  expect(() => parseCloseRouterModels({ models: [row("lab/a", { input: "" })] })).toThrow("non-negative decimal");
});

test("fails on an HTTP error", async () => {
  const fetcher = (async () => new Response("", { status: 503 })) as unknown as typeof fetch;
  await expect(fetchCloseRouterModels(fetcher)).rejects.toThrow("503");
});
