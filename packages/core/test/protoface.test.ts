import { describe, expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { buildProtofaceModel, ProtofaceResponse, protoface } from "../src/sync/providers/protoface.js";
import { syncProvider, type ExistingModel } from "../src/sync/index.js";

const source = {
  id: "deepseek/deepseek-v4.1-flash-1214",
  pricing: { unit: "USD per 1M tokens" as const, input: 0.089, cached_input: 0.0025, output: 0.35 },
};

describe("Protoface public price sync", () => {
  test("rejects empty and non-list responses before the runner can alter files", () => {
    expect(() => ProtofaceResponse.parse({ object: "list", data: [] })).toThrow();
    expect(() => ProtofaceResponse.parse({ object: "error", data: [source] })).toThrow();
  });

  test("rejects duplicate IDs instead of choosing an arbitrary price", () => {
    expect(() => ProtofaceResponse.parse({ object: "list", data: [source, { ...source, pricing: { ...source.pricing, input: 2 } }] })).toThrow();
  });

  test("rejects missing, negative and differently denominated prices", () => {
    for (const pricing of [
      { ...source.pricing, cached_input: undefined },
      { ...source.pricing, output: -1 },
      { ...source.pricing, unit: "USD per token" },
    ]) {
      expect(() => ProtofaceResponse.parse({ object: "list", data: [{ ...source, pricing }] })).toThrow();
    }
  });

  test("keeps exact canonical IDs and accepts zero prices without unit conversion", () => {
    const models = protoface.parseModels({ object: "list", data: [{ ...source, pricing: { ...source.pricing, cached_input: 0 } }] });
    expect(models[0]!.id).toBe(source.id);
    expect(models[0]!.pricing.cached_input).toBe(0);
  });

  test("updates billed prices while preserving authored lab identity and controls", () => {
    const authored = {
      id: source.id,
      base_model: "deepseek/deepseek-v4.1-flash-1214",
      limit: { context: 1_048_576, output: 1_048_576 },
      reasoning_options: [{ type: "effort" as const, values: ["none", "low", "high", "max"] }],
      cost: { input: 9, output: 9, cache_read: 9 },
    } satisfies ExistingModel;
    const result = buildProtofaceModel(source, authored);
    expect("base_model" in result && result.base_model).toBe(authored.base_model);
    expect(result.limit).toEqual(authored.limit);
    expect(result.reasoning_options).toEqual(authored.reasoning_options);
    expect(result.cost).toEqual({ input: 0.089, output: 0.35, cache_read: 0.0025 });
  });

  test("a source model without an authored file is reported, never created", () => {
    expect(protoface.translateModel(source, { existing: () => undefined, authored: () => undefined })).toBeUndefined();
    expect(protoface.skipCreates).toBe(true);
    expect(protoface.deleteMissing).toBe(false);
    expect(protoface.trackMissingModels).toBe(false);
    expect(protoface.skippedNotice([source.id])[0]).toContain(source.id);
  });

  test("a missing source model is retained and gets a manual-review notice", () => {
    expect(protoface.missingNotice(["deepseek/deepseek-v4.1-flash-1214.toml"])[0]).toContain("retained");
  });

  test("runner changes only prices, keeps missing models, rejects bad feeds and is idempotent", async () => {
    const root = path.resolve(import.meta.dirname, "../../..");
    const fixture = await mkdtemp(path.join(tmpdir(), "models-dev-protoface-"));
    try {
      await cp(path.join(root, "providers/protoface"), path.join(fixture, "providers/protoface"), { recursive: true });
      for (const id of [source.id, "moonshotai/kimi-k3.1-pro", "zhipuai/glm-5.3", "zhipuai/glm-5.3-flash"]) {
        const file = path.join(fixture, "models", `${id}.toml`);
        await mkdir(path.dirname(file), { recursive: true });
        await cp(path.join(root, "models", `${id}.toml`), file);
      }
      const modelsDir = path.join(fixture, "providers/protoface/models");
      const files = await Array.fromAsync(new Bun.Glob("**/*.toml").scan({ cwd: modelsDir }));
      const before = new Map(await Promise.all(files.map(async (file) => [file, await Bun.file(path.join(modelsDir, file)).text()] as const)));
      const changed = { ...source, pricing: { ...source.pricing, input: 0.1, cached_input: 0.003, output: 0.4 } };
      let response: unknown = { object: "list", data: [changed, { ...source, id: "unknown/new-model" }] };
      const provider = { ...protoface, modelsDir, fetchModels: async () => response };
      const result = await syncProvider(provider, { dir: fixture, openIssues: false });
      expect([result.created, result.updated, result.deleted]).toEqual([0, 1, 0]);
      const updated = await Bun.file(path.join(modelsDir, `${source.id}.toml`)).text();
      const originalDoc = Bun.TOML.parse(before.get(`${source.id}.toml`)!) as Record<string, unknown>;
      const updatedDoc = Bun.TOML.parse(updated) as Record<string, unknown>;
      const { cost: _oldCost, ...originalMetadata } = originalDoc;
      const { cost, ...updatedMetadata } = updatedDoc;
      expect(updatedMetadata).toEqual(originalMetadata);
      expect(cost).toEqual({ text: { input: { price: 0.1, cache: { read: 0.003 } }, output: { price: 0.4 } } });
      expect(updated.split("schema = 2")[0]).toBe(before.get(`${source.id}.toml`)!.split("schema = 2")[0]);
      for (const file of files.filter((file) => file !== `${source.id}.toml`)) {
        expect(await Bun.file(path.join(modelsDir, file)).text()).toBe(before.get(file)!);
      }
      expect(result.notices.some((notice) => notice.includes("unknown/new-model"))).toBe(true);
      expect(result.notices.some((notice) => notice.includes("retained for manual review"))).toBe(true);
      const repeat = await syncProvider(provider, { dir: fixture, dryRun: true, openIssues: false });
      expect([repeat.created, repeat.updated, repeat.deleted]).toEqual([0, 0, 0]);
      response = { object: "list", data: [] };
      await expect(syncProvider(provider, { dir: fixture, openIssues: false })).rejects.toThrow();
      expect(await Bun.file(path.join(modelsDir, `${source.id}.toml`)).text()).toBe(updated);
    } finally {
      await rm(fixture, { recursive: true, force: true });
    }
  });
});
