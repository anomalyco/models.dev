import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { ExistingModel } from "../src/sync/index.js";
import { buildPalepaleModel, palepale, type LabModel } from "../src/sync/providers/palepale.js";

const PRICES = {
  input_per_1m_usd: "0.750000000",
  cached_input_per_1m_usd: "0.037512345",
  output_per_1m_usd: "3.500000000",
};
const CLOSED: LabModel = { open_weights: false, limit: { context: 1_050_000, input: 922_000, output: 128_000 } };
const OPEN: LabModel = { open_weights: true, limit: { context: 1_000_000, output: 131_072 } };

function row(overrides: Record<string, unknown> = {}) {
  const listed = { id: "host-model", context_window: 1_000_000, max_output_tokens: 131_072, pricing: PRICES };
  return palepale.parseModels({ object: "list", data: [{ ...listed, ...overrides }] })[0]!;
}

function build(overrides: Record<string, unknown> = {}, own: Record<string, unknown> = {}, lab = CLOSED) {
  return buildPalepaleModel(row(overrides), { base_model: "lab/model", ...own } as ExistingModel, lab);
}

test("takes the listed USD per 1M prices as they are", () => {
  const built = build({}, { cost: { input: 1, output: 5, cache_read: 0.1 } });

  expect(built.cost).toEqual({ input: 0.75, output: 3.5, cache_read: 0.037512345, cache_write: undefined });
});

test("adds a listed cache write price and drops one the list no longer states", () => {
  const added = build({ pricing: { ...PRICES, cache_write_per_1m_usd: "0.937500000" } });
  const dropped = build({}, { cost: { input: 1, output: 5, cache_read: 0.1, cache_write: 1.25 } });

  expect(added.cost?.cache_write).toBe(0.9375);
  expect(dropped.cost?.cache_write).toBeUndefined();
});

test("fails on a price that is not a decimal string", () => {
  for (const price of ["", "free", "-1", null, 0.5]) {
    expect(() => row({ pricing: { ...PRICES, input_per_1m_usd: price } })).toThrow();
  }
});

test("rejects an empty model list", () => {
  expect(() => palepale.parseModels({ object: "list", data: [] })).toThrow();
});

test("writes limits below the lab's", () => {
  expect(build({ max_output_tokens: 65_536 }).limit).toEqual({ context: 1_000_000, output: 65_536 });
});

test("never goes past a closed model's cap, also after a lower limit", () => {
  expect(build().limit).toEqual({ context: 1_000_000 });
  expect(build({}, { limit: { output: 65_536 } }).limit).toEqual({ context: 1_000_000 });
});

test("lets open weights go past the lab's limits", () => {
  const built = build({ context_window: 1_048_576, max_output_tokens: 262_144 }, {}, OPEN);

  expect(built.limit).toEqual({ context: 1_048_576, output: 262_144 });
});

test("inherits limits that match the lab", () => {
  expect(build({}, { limit: { output: 65_536 } }, OPEN)).not.toHaveProperty("limit");
});

test("omits the lab's input cap only while it does not fit the window", () => {
  const own = { base_model_omit: ["knowledge", "limit.input"] };

  expect(build({ context_window: 255_000 })).toMatchObject({ base_model_omit: ["limit.input"], limit: { context: 255_000 } });
  expect(build({ context_window: 255_000 }, own)).toHaveProperty("base_model_omit", ["knowledge", "limit.input"]);
  expect(build({}, own)).toHaveProperty("base_model_omit", ["knowledge"]);
});

test("keeps hand-authored fields", () => {
  const own = {
    name: "Host Model",
    reasoning_options: [{ type: "effort", values: ["low", "high"] }],
    interleaved: { field: "reasoning_content" },
  };

  expect(build({}, own)).toMatchObject({ base_model: "lab/model", ...own });
});

test("reads the limits of the file's base_model", () => {
  const catalogRoot = mkdtempSync(path.join(tmpdir(), "palepale-sync-"));
  try {
    mkdirSync(path.join(catalogRoot, "models/lab"), { recursive: true });
    writeFileSync(
      path.join(catalogRoot, "models/lab/model.toml"),
      "open_weights = false\n[limit]\ncontext = 1_050_000\noutput = 128_000\n",
    );
    const authored = () => ({ base_model: "lab/model" }) as ExistingModel;

    expect(palepale.translateModel(row(), { existing: authored, authored, catalogRoot })).toMatchObject({
      id: "host-model",
      model: { base_model: "lab/model", limit: { context: 1_000_000 } },
    });
  } finally {
    rmSync(catalogRoot, { recursive: true, force: true });
  }
});

test("reports a new model, but not one the catalog leaves out", () => {
  const none = { existing: () => undefined, authored: () => undefined };

  expect(palepale.translateModel(row({ id: "new-model" }), none)).toBeUndefined();
  expect(palepale.sourceID(row({ id: "new-model" }))).toBe("new-model");
  expect(palepale.sourceID(row({ id: "palepale" }))).toBeUndefined();
});
