import { expect, test } from "bun:test";

import { featherless, parseFeatherlessModels } from "../src/sync/providers/featherless.js";

const row = {
  id: "Qwen/Qwen4-35B-A3B",
  is_gated: false,
  context_length: 1_048_576,
  max_completion_tokens: 32_768,
  pricing: { prompt: "0.00000006", completion: "0.00000036", input: 0.06, output: 0.36 },
  features: { image_input: true },
};

test("flatten pages and skip rows without a text context window", () => {
  const speech = { id: "hexgrad/Kokoro-82M", pricing: { input: 0.3, output: 1.2 }, features: { audio_output: true } };
  const rows = parseFeatherlessModels([{ data: [row, speech] }, { data: [{ ...row, id: "lab/other" }] }]);
  expect(rows.map((m) => m.id)).toEqual(["Qwen/Qwen4-35B-A3B", "lab/other"]);
});

test("reject broken catalog snapshots before applying updates", () => {
  for (const pages of [[], [{ data: [] }], [{ data: [row, row] }], [{ data: [{ ...row, id: "../bad" }] }]]) {
    expect(() => parseFeatherlessModels(pages)).toThrow();
  }
});

test("only update existing files, silently skip the rest of the catalog", () => {
  const ctx = { authored: () => undefined, existing: () => undefined };
  expect(featherless.translateModel(row, ctx as never)).toBeUndefined();
  expect(featherless.sourceID()).toBeUndefined();
  expect(featherless.skipCreates).toBe(true);
  expect(featherless.trackMissingModels).toBe(false);
  expect(featherless.deleteMissing).toBe(false);
  expect(featherless.missingNotice(["lab/old.toml"])[0]).toContain("lab/old.toml");
});

test("sync prices and limits, keep hand-authored capabilities", () => {
  const authored = {
    id: row.id,
    base_model: "alibaba/qwen4-35b-a3b",
    reasoning_options: [{ type: "effort", values: ["none", "low", "high", "xhigh"] }],
    cost: { input: 0.05, output: 0.3 },
  };
  const existing = { limit: { context: 1_048_576, output: 262_144 } };
  const out = featherless.translateModel(row, { authored: () => authored, existing: () => existing } as never)!;
  expect(out.model).toMatchObject({
    base_model: "alibaba/qwen4-35b-a3b",
    reasoning_options: [{ type: "effort", values: ["none", "low", "high", "xhigh"] }],
    limit: { output: 32_768 },
    cost: { input: 0.06, output: 0.36 },
  });
  expect((out.model as { limit: { context?: number } }).limit.context).toBeUndefined();
});
