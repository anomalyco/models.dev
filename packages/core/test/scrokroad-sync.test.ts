import { afterEach, expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { syncProvider } from "../src/sync/index.js";
import { scrokroad } from "../src/sync/providers/scrokroad.js";

const repo = path.join(import.meta.dir, "..", "..", "..");
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const row = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  name: id,
  context_length: 1_048_576,
  pricing: { prompt: "0.00000245", completion: "0.0000045", input_cache_read: "0.00000033" },
  ...overrides,
});
const list = (data: unknown[]) => ({ object: "list", currency: "USD", unit: "token", data });

/** The real Scrokroad files beside the real lab files, in a temporary catalog. */
async function catalog() {
  const root = await mkdtemp(path.join(tmpdir(), "scrokroad-sync-"));
  roots.push(root);
  const dir = path.join(root, "providers/scrokroad");
  await mkdir(path.dirname(dir), { recursive: true });
  await cp(path.join(repo, "providers/scrokroad"), dir, { recursive: true });
  await cp(path.join(repo, "models"), path.join(root, "models"), { recursive: true });
  const modelsDir = path.join(dir, "models");
  const sync = (data: unknown[]) =>
    syncProvider({ ...scrokroad, modelsDir, fetchModels: async () => list(data) }, { openIssues: false });
  return { modelsDir, sync, read: (id: string) => Bun.file(path.join(modelsDir, `${id}.toml`)).text() };
}

test("a listing that matches the file changes nothing", async () => {
  const { sync, read } = await catalog();
  const before = await read("glm-5.4-uncensored");
  const result = await sync([row("glm-5.4-uncensored")]);
  expect(result).toMatchObject({ updated: 0, created: 0, deleted: 0 });
  expect(await read("glm-5.4-uncensored")).toBe(before);
});

test("prices and context update, hand-authored fields and comments stay", async () => {
  const { sync, read } = await catalog();
  const before = await read("deepseek-v4.1-flash");
  const source = row("deepseek-v4.1-flash", {
    context_length: 500_000,
    pricing: { prompt: "0.000002", completion: "0.000004", input_cache_read: "0.0000000067" },
  });
  expect((await sync([source])).updated).toBe(1);

  const after = await read("deepseek-v4.1-flash");
  const was = Bun.TOML.parse(before) as Record<string, unknown>;
  const { cost, limit, ...rest } = Bun.TOML.parse(after) as Record<string, unknown>;
  const { cost: _cost, limit: _limit, ...kept } = was;
  expect(rest).toEqual(kept);
  expect(cost).toEqual({ text: { input: { price: 2, cache: { read: 0.0067 } }, output: { price: 4 } } });
  // Max output is hand-authored: the price list does not have it.
  expect(limit).toEqual({ context: 500_000, output: 262_144 });
  const comments = (text: string) => text.split("\n").filter((line) => line.startsWith("#"));
  expect(comments(after)).toEqual(comments(before));

  expect((await sync([source])).updated).toBe(0);
});

test("unlisted files are kept and reported, new ids create nothing", async () => {
  const { modelsDir, sync } = await catalog();
  const before = (await readdir(modelsDir)).sort();
  const result = await sync([row("glm-5.4-uncensored"), row("brand-new-model")]);
  expect(result).toMatchObject({ created: 0, deleted: 0 });
  expect((await readdir(modelsDir)).sort()).toEqual(before);
  expect(result.notices.join("\n")).toContain("no longer has");
});

test("a broken or empty list fails before any write", () => {
  for (const data of [
    [],
    [row("../bad")],
    [row("m", { pricing: null })],
    [row("m", { context_length: 0 })],
    [row("m", { pricing: { prompt: "", completion: "1", input_cache_read: "1" } })],
  ]) {
    expect(() => scrokroad.parseModels(list(data))).toThrow();
  }
  expect(() => scrokroad.parseModels({ ...list([row("m")]), currency: "EUR" })).toThrow();
});
