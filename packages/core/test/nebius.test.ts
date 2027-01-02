import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { syncProvider, type ExistingModel } from "../src/sync/index.js";
import { buildNebiusModel, nebius, parseNebiusModels, type NebiusFlavor } from "../src/sync/providers/nebius.js";

const flavor = (overrides: Partial<NebiusFlavor> = {}): NebiusFlavor => ({
  model_id: "moonshotai/Kimi-K3",
  input_price_per_million_tokens: 3,
  input_cached_price_per_million_tokens: 0.3,
  output_price_per_million_tokens: 15,
  ...overrides,
});
const authored = { base_model: "moonshotai/kimi-k3", limit: { context: 1_024_000, output: 8_000 }, cost: { input: 2, output: 10 } } as unknown as ExistingModel;

test("Nebius updates token prices and keeps limits", () => {
  const built = buildNebiusModel(flavor(), authored) as unknown as ExistingModel;
  expect(built.cost).toEqual({ input: 3, output: 15, cache_read: 0.3 });
  expect(built.limit).toEqual({ context: 1_024_000, output: 8_000 });
});

test("Nebius skips deprecated rows and models with no local file", () => {
  const context = { authored: (id: string) => (id === "moonshotai/Kimi-K3" ? authored : undefined) } as never;
  expect(nebius.translateModel(flavor({ deprecated: true }), context)).toBeUndefined();
  expect(nebius.translateModel(flavor({ model_id: "new/model" }), context)).toBeUndefined();
  expect(nebius.translateModel(flavor(), context)).toMatchObject({ id: "moonshotai/Kimi-K3" });
});

test("Nebius refuses empty or duplicate catalog IDs", () => {
  expect(() => nebius.parseModels({ catalog: [] })).toThrow("no models");
  expect(() => nebius.parseModels(source(undefined, [flavor(), flavor()]))).toThrow("duplicate");
});

// Trimmed versions of the linked November table and the older single-column June table.
const oldID = "Qwen/Qwen3-235B-A22B-Instruct-2507";
const replacement = "Qwen/Qwen3-30B-A3B-Instruct-2507";
const link = (id: string) => `[\`${id}\`](https://tokenfactory.nebius.com/models/catalog/text2text/${encodeURIComponent(id)})`;
const november = `# Model Deprecations: November 2026
Source: https://docs.tokenfactory.nebius.com/november-2026-deprecation-notice

> **On November 9, 2026:**
> * Affected Serverless models will no longer be available via API or Playground.

These models will be removed from Token Factory Serverless on **November 9, 2026**.

| Deprecating Model | **Recommended Replacement** |
| - | - |
| ${link(oldID)} | ${link(replacement)} |
`;
const june = `# Model Deprecations: June 2026
Source: https://docs.tokenfactory.nebius.com/june-2026-deprecation-notice

> **Effective June 22, 2026:**
> * Affected Serverless models are no longer available via API or Playground.

The following models were removed from Token Factory Serverless on **June 22, 2026**.

| Deprecated Models |
| - |
| \`deepseek-ai/DeepSeek-V3.2\` |
`;
const live = Array.from({ length: 10 }, (_, i) => flavor({ model_id: `lab/model-${i}` }));
const source = (docs?: string, flavors = live) => ({ catalog: [{ name: "Example", flavors }], docs });
const after = "2026-11-10";

test("Nebius only retires exact IDs from the first column after the full UTC day", () => {
  for (const day of ["2026-11-08", "2026-11-09"]) {
    expect(nebius.retiredIDs(parseNebiusModels(source(november), day))).toEqual([]);
  }
  const rows = parseNebiusModels(source(june + "\n" + november), after);
  expect(nebius.retiredIDs(rows)).toEqual(["deepseek-ai/DeepSeek-V3.2", oldID]);
  expect(nebius.sourceNotices(rows)).toEqual([]);
  const postponed = november.replaceAll("November 9", "November 20");
  expect(nebius.retiredIDs(parseNebiusModels(source(postponed + "\n" + november), after))).toEqual([]);
});

test("a listed flavor always wins, including rows skipped for pricing", () => {
  for (const props of [{}, { deprecated: true }, { external_provider: true }]) {
    const rows = parseNebiusModels(source(november, [...live, flavor({ model_id: oldID, ...props })]), after);
    expect(nebius.retiredIDs(rows)).toEqual([]);
  }
});

test("missing or ambiguous evidence disables retirements without blocking prices", () => {
  for (const input of [
    source(), source("<html>Unavailable</html>"), source(november, live.slice(0, 2)),
    { catalog: [...source().catalog, { name: "Incomplete", flavors: [] }], docs: november },
    source(november.replaceAll("November 9", "November 31")),
    source(november.replace("November 9", "November 8")),
    source(november.replace("will be removed", "will not be removed")),
    source(november.replaceAll("Serverless", "Dedicated")),
    source(november.replace("Deprecating Model", "Recommended Replacement")),
    source(november.replace(link(oldID), "unknown")),
    source(november.replace(link(oldID) + " | ", "")),
    source(november + "\n" + june.replace("Deprecated Models", "Models")),
  ]) {
    const rows = parseNebiusModels(input, "2026-12-01");
    expect(nebius.retiredIDs(rows)).toEqual([]);
    expect(nebius.sourceNotices(rows)[0]).toContain("retirements skipped");
    const context = { authored: () => authored } as never;
    expect(nebius.translateModel(rows[0]!, context)?.model.cost).toMatchObject({ input: 3, output: 15 });
  }
});

test("runner retains unannounced gaps and replacements, removes once and preserves dry runs", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nebius-sync-"));
  try {
    const modelsDir = path.join(root, "providers/nebius/models");
    const file = (id: string) => Bun.file(path.join(modelsDir, `${id}.toml`));
    for (const name of ["providers/nebius/provider.toml", "models/moonshotai/kimi-k3.toml"]) {
      await Bun.write(path.join(root, name), Bun.file(name));
    }
    const kept = 'schema = 2\nbase_model = "moonshotai/kimi-k3"\n\n[cost.text.input]\nprice = 3\n\n[cost.text.output]\nprice = 15\n';
    const gap = "MiniMaxAI/MiniMax-M3.1-Flash";
    for (const id of [oldID, replacement, gap, oldID + "-fast"]) await Bun.write(file(id), kept);
    const provider = {
      ...nebius, modelsDir,
      fetchModels: async () => source(november),
      parseModels: (raw: unknown) => parseNebiusModels(raw, after),
    };
    expect(await syncProvider(provider, { dryRun: true })).toMatchObject({ deleted: 1, unchanged: 3 });
    expect(await file(oldID).exists()).toBe(true);
    expect(await syncProvider(provider)).toMatchObject({ created: 0, updated: 0, deleted: 1, unchanged: 3 });
    expect(await file(oldID).exists()).toBe(false);
    for (const id of [replacement, gap, oldID + "-fast"]) expect(await file(id).text()).toBe(kept);
    expect(await syncProvider(provider)).toMatchObject({ created: 0, updated: 0, deleted: 0, unchanged: 3 });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
