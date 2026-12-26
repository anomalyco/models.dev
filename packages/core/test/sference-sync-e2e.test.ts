import { expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { groups, providers, syncProvider, type SyncProvider } from "../src/sync/index.js";
import { SferenceModel, sference, type SferenceModel as SferenceModelType } from "../src/sync/providers/sference.js";

const REPO = path.join(import.meta.dirname, "..", "..", "..");
const SHIPPED_DIR = path.join(REPO, "providers", "sference", "models");
const LAB_DIR = path.join(REPO, "models");

// A snapshot of the public catalog's chat rows (fixtures/sference-models.json).
const catalog: SferenceModelType[] = SferenceModel.array().parse(
  ((await Bun.file(path.join(import.meta.dirname, "fixtures/sference-models.json")).json()) as { data: unknown[] }).data,
);
const shippedIds = catalog.map((model) => model.id);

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

test("the sync writes every catalog model as a factored v2 file", async () => {
  await inRoot(async (modelsDir) => {
    const result = await syncProvider(providerAt(modelsDir), { dryRun: false });
    expect(result.created).toBe(shippedIds.length);
    expect(result.deleted).toBe(0);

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

test("the sync skips non-chat rows and never deletes chat files for them", async () => {
  // The catalog also lists System One `decisions` rows (no chat API, priced per
  // input token). They are not chat models and must not be written or count
  // as missing.
  await inRoot(async (modelsDir) => {
    for (const id of shippedIds) {
      await mkdir(path.dirname(shippedPath(modelsDir, id)), { recursive: true });
      await writeFile(shippedPath(modelsDir, id), await shippedText(id));
    }
    const withDecisions: SyncProvider<SferenceModelType> = {
      ...providerAt(modelsDir),
      async fetchModels() {
        return {
          object: "list" as const,
          data: [
            ...catalog,
            { ...catalog[0]!, id: "Cloudflare/clef", modality: "decisions" as never, display_name: "Clef 27B" },
          ],
        };
      },
    };
    const result = await syncProvider(withDecisions, { dryRun: false });
    expect(result.created).toBe(0);
    expect(result.deleted).toBe(0);
    await expect(readFile(shippedPath(modelsDir, "Cloudflare/clef"), "utf8")).rejects.toThrow();
  });
});
