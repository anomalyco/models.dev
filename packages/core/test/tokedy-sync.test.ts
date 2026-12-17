import { expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { syncProvider, syncProviderMatrix } from "../src/sync/index.js";
import { fetchTokedyModels, tokedy } from "../src/sync/providers/tokedy.js";

const model = {
  id: "deepseek-v4.1-flash",
  tier: "available_now",
  context_length: 512_000,
  max_output_tokens: 32_768,
  max_images: 20,
  prices: { input: 0.25, output: 1, cached_input: 0.005 },
  currency: "USD" as const,
};

test("reads every page from Tokedy without following a supplied URL", async () => {
  expect(syncProviderMatrix().include.some(row => row.provider === "tokedy")).toBe(true);
  const urls: string[] = [];
  const fetcher = (async (url: string) => {
    urls.push(url);
    return Response.json({
      data: [{ ...model, id: "model-" + urls.length }],
      total_count: 2,
      links: { next: urls.length === 1 ? "https://example.org/other" : null },
    });
  }) as unknown as typeof fetch;
  expect((await fetchTokedyModels(fetcher)).map(row => row.id)).toEqual(["model-1", "model-2"]);
  expect(urls).toEqual([0, 1].map(offset => `https://api.tokedy.ai/api/v1/models?limit=100&offset=${offset}`));
});

test("rejects incomplete, ambiguous or incorrectly priced feeds", async () => {
  const fetcher = (async () => Response.json({ data: [model], total_count: 2, links: { next: null } })) as unknown as typeof fetch;
  await expect(fetchTokedyModels(fetcher)).rejects.toThrow("Incomplete");
  for (const data of [[], [model, model], [{ ...model, currency: "EUR" }],
    [{ ...model, prices: { input: 0.1, output: 0.2 } }], [{ ...model, context_length: 10 }]]) {
    expect(() => tokedy.parseModels(data)).toThrow();
  }
  expect(tokedy.sourceID({ ...model, tier: "on_request" })).toBeUndefined();
});

test("updates token rates and caps once, preserving reviewed controls, formats, routes and missing files", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "tokedy-sync-"));
  const modelsDir = path.join(root, tokedy.modelsDir);
  const file = path.join(modelsDir, model.id + ".toml");
  try {
    for (const rel of ["models/deepseek/deepseek-v4.1-flash-1214.toml", "providers/tokedy/provider.toml",
      `${tokedy.modelsDir}/${model.id}.toml`]) {
      await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
      await copyFile(path.join(import.meta.dir, "../../..", rel), path.join(root, rel));
    }
    const source = (await readFile(file, "utf8")).replace("image = {", "image = { max_bytes = 123456,");
    await writeFile(file, source);
    const before = Bun.TOML.parse(source) as Record<string, unknown>;
    let data = [model];
    const provider = { ...tokedy, modelsDir, fetchModels: async () => data };
    const run = () => syncProvider(provider, { dir: root, openIssues: false });
    expect(await run()).toMatchObject({ created: 0, updated: 1, deleted: 0 });
    const content = await readFile(file, "utf8");
    const after = Bun.TOML.parse(content) as Record<string, unknown>;
    for (const field of ["base_model", "modalities", "api", "capabilities"]) expect(after[field]).toEqual(before[field]);
    expect(after.cost).toMatchObject({ text: { input: { price: 0.25, cache: { read: 0.005 } }, output: { price: 1 } } });
    expect(after.limit).toMatchObject({ context: 512_000, output: 32_768, image: { max_per_request: 20, max_bytes: 123456 } });
    expect((await run()).files).toEqual([]);
    data = [{ ...model, id: "new-model" }];
    expect((await run()).files).toEqual([]);
    expect(await readFile(file, "utf8")).toEqual(content);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
