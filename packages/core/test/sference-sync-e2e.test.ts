import { expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { groups, providers, syncProvider, type SyncProvider } from "../src/sync/index.js";
import { SferenceModel, sference, type SferenceModel as SferenceModelType } from "../src/sync/providers/sference.js";

const REPO = path.join(import.meta.dirname, "..", "..", "..");
const SHIPPED_DIR = path.join(REPO, "providers", "sference", "models");
const LAB_DIR = path.join(REPO, "models");

// A snapshot of the public catalog's chat and decision rows (fixtures/sference-models.json).
const catalog: SferenceModelType[] = SferenceModel.array().parse(
  ((await Bun.file(path.join(import.meta.dirname, "fixtures/sference-models.json")).json()) as { data: unknown[] }).data,
);
const TODAY = new Date().toISOString().slice(0, 10);
const isRetired = (model: SferenceModelType) => model.retires_on != null && model.retires_on <= TODAY;
// What the sync serves today: chat and decision rows whose retires_on has not arrived.
const served = catalog.filter((model) => !isRetired(model));
const shippedIds = served.map((model) => model.id);
const retiredIds = catalog.filter((model) => model.modality !== "text_embedding" && isRetired(model)).map((model) => model.id);
const decisionIds = served.filter((model) => model.modality === "decisions").map((model) => model.id);

const shippedPath = (root: string, id: string) => path.join(root, ...`${id}.toml`.split("/"));
const shippedText = (id: string) => readFile(shippedPath(SHIPPED_DIR, id), "utf8");

// A repo-shaped temp root: providers/sference/models with the real provider.toml
// (the runner resolves the API protocol from it) and the lab file each shipped
// model factors onto under models/.
async function inRoot(run: (modelsDir: string) => Promise<void>) {
  const root = await mkdtemp(path.join(tmpdir(), "models-dev-sference-"));
  try {
    const modelsDir = path.join(root, "providers", "sference", "models");
    await mkdir(modelsDir, { recursive: true });
    await copyFile(path.join(SHIPPED_DIR, "..", "provider.toml"), path.join(modelsDir, "..", "provider.toml"));
    for (const id of shippedIds) {
      const { base_model } = Bun.TOML.parse(await shippedText(id)) as { base_model?: string };
      if (base_model === undefined) continue;
      await mkdir(path.dirname(path.join(root, "models", `${base_model}.toml`)), { recursive: true });
      await copyFile(path.join(LAB_DIR, `${base_model}.toml`), path.join(root, "models", `${base_model}.toml`));
    }
    await run(modelsDir);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const providerAt = (modelsDir: string): SyncProvider<SferenceModelType> => ({
  ...sference,
  modelsDir,
  async fetchModels() {
    return { object: "list" as const, data: catalog };
  },
});

test("sference is registered and runs with the direct providers", () => {
  expect(providers.sference).toBe(sference);
  expect(groups.direct).toContain("sference");
});

test("the sync writes every served model as a factored v2 file", async () => {
  await inRoot(async (modelsDir) => {
    const result = await syncProvider(providerAt(modelsDir), { dryRun: false });
    expect(result.created).toBe(shippedIds.length);
    expect(result.deleted).toBe(0);
    // Ids whose retires_on has arrived no longer resolve on the platform and are
    // not written, even though the catalog still lists them.
    expect(retiredIds.length).toBeGreaterThan(0);
    for (const id of retiredIds) {
      await expect(readFile(shippedPath(modelsDir, id))).rejects.toThrow();
    }

    const deepseek = await readFile(shippedPath(modelsDir, "deepseek-ai/DeepSeek-V4.1-Flash"), "utf8");
    expect(deepseek).toContain('base_model = "deepseek/deepseek-v4.1-flash"');
    expect(deepseek).toContain("price = 0.35");
    expect(deepseek).toContain("read = 0.03");
    expect(deepseek).toContain("price = 1.32");
    // The catalog's effort list has `none`, so effort is the off switch and no
    // toggle is written.
    expect(deepseek).toContain('effort = ["none", "minimal", "low", "medium", "high", "xhigh", "max"]');
    expect(deepseek).not.toContain("toggle = true");
    // Reasoning arrives via reasoning_content on chat completions.
    expect(deepseek).toContain('reasoning_field = "reasoning_content"');
    // sference serves the full 1 MiB window where the lab file says 1_000_000.
    expect(deepseek).toContain("[limit]\ncontext = 1_048_576");

    const glm = await readFile(shippedPath(modelsDir, "zai-org/GLM-5.4"), "utf8");
    expect(glm).toContain('base_model = "zhipuai/glm-5.4"');
    // Mandatory: effort only, `none` filtered out, low to high.
    expect(glm).toContain('effort = ["minimal", "low", "medium", "high", "xhigh", "max"]');
    expect(glm).not.toContain("toggle = true");
    expect(glm).not.toContain('"none"');

    // Idempotent: a second sync changes nothing.
    const second = await syncProvider(providerAt(modelsDir), { dryRun: false });
    expect(second.created).toBe(0);
    expect(second.updated).toBe(0);
  });
});

test("every shipped sference file is a fixed point of the sync", async () => {
  // The committed files carry hand-authored data the sync doesn't own (headers,
  // status, multipliers). Running the sync over them with the catalog snapshot
  // must leave every file byte-identical: what the sync owns (cost, reasoning,
  // modalities, limit, api table) already matches what it would write.
  await inRoot(async (modelsDir) => {
    for (const id of shippedIds) {
      await mkdir(path.dirname(shippedPath(modelsDir, id)), { recursive: true });
      await writeFile(shippedPath(modelsDir, id), await shippedText(id));
    }
    const result = await syncProvider(providerAt(modelsDir), { dryRun: false });
    expect(result.updated).toBe(0);
    expect(result.created).toBe(0);
    expect(result.deleted).toBe(0);
    for (const id of shippedIds) {
      expect(await readFile(shippedPath(modelsDir, id), "utf8")).toBe(await shippedText(id));
    }
  });
});

test("decision models are written as v2-only System One entries", async () => {
  await inRoot(async (modelsDir) => {
    await syncProvider(providerAt(modelsDir), { dryRun: false });
    for (const id of decisionIds) {
      const text = await readFile(shippedPath(modelsDir, id), "utf8");
      expect(text).toContain("v2_only = true");
      // The lab entry (via base_model) supplies type = "decision"; the catalog
      // supplies the price and the System One API table with media at the root.
      expect(text).toMatch(/\[api\.systemone\]/);
      expect(text).toContain('opencodeai = "@opencode/ai/providers/typesafe-ai/decisions"');
      expect(text).toContain('media_input = "root"');
      // Probabilities, not text: output is priced at 0.
      expect(text).toContain("[cost.text.output]\nprice = 0");
      expect(text).not.toContain("[api.chat-completions]");
    }
  });
});

test("a decision row with no lab entry is skipped and reported as missing", async () => {
  await inRoot(async (modelsDir) => {
    const orphan = { ...catalog.find((m) => m.modality === "decisions")!, id: "acme/unknown-decider", display_name: "Unknown Decider" };
    const result = await syncProvider({ ...providerAt(modelsDir), async fetchModels() { return { object: "list" as const, data: [orphan] }; } }, { dryRun: false });
    expect(result.created).toBe(0);
    expect(sference.missingModelID?.(orphan)).toBe("acme/unknown-decider");
    // A chat row is never reported missing this way.
    expect(sference.missingModelID?.(catalog[0]!)).toBeUndefined();
  });
});

test("a modality the sync doesn't know is skipped without failing the run", async () => {
  // `modality` parses as any string: a new value on the platform must not crash
  // the hourly sync, and must not create a file.
  await inRoot(async (modelsDir) => {
    const embed = { ...catalog[0]!, id: "acme/embed", modality: "text_embedding" as never, display_name: "Embed" };
    const result = await syncProvider({ ...providerAt(modelsDir), async fetchModels() { return { object: "list" as const, data: [embed] }; } }, { dryRun: false });
    expect(result.created).toBe(0);
  });
});

test("a model is deprecated ahead of retires_on and removed once it arrives", async () => {
  await inRoot(async (modelsDir) => {
    const base = catalog.find((model) => model.id === "zai-org/GLM-5.4")!;
    const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
    const retiring = { ...base, id: "zai-org/GLM-5.9", display_name: "GLM 5.9", retires_on: day(10) };
    const source = (data: SferenceModelType[]): SyncProvider<SferenceModelType> => ({ ...providerAt(modelsDir), async fetchModels() { return { object: "list" as const, data }; } });
    const result = await syncProvider(source([retiring]), { dryRun: false });
    expect(result.created).toBe(1);
    const text = await readFile(shippedPath(modelsDir, retiring.id), "utf8");
    // Announced retirement: still served, marked deprecated so clients move early.
    expect(text).toContain('status = "deprecated"');

    // The date arrives: the same catalog row now retires the id and its file goes.
    const retired = { ...retiring, retires_on: day(-1) };
    const second = await syncProvider(source([retired]), { dryRun: false });
    expect(second.deleted).toBe(1);
    await expect(readFile(shippedPath(modelsDir, retiring.id))).rejects.toThrow();
  });
});
