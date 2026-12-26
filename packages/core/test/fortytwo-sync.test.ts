import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { syncProvider } from "../src/sync/index.js";
import { fortytwo, parseFortytwoModels } from "../src/sync/providers/fortytwo.js";

const row = {
  id: "qwen/qwen4-35b-a3b",
  standard_prices: {
    input_usd_per_million: "0.060000000000",
    cached_input_usd_per_million: "0.003000000000",
    output_usd_per_million: "0.360000000000",
  },
  input_usd_per_million: "0.012",
  promotion: { label: "80% off" },
  context_token_limit: 1_048_576,
  output_token_limit: 131_072,
  capabilities: {
    reasoning: true,
    function_calling: true,
    structured_outputs: true,
    input_modalities: ["text", "image"],
    output_modalities: ["text"],
    image_mime_types: ["image/png", "image/jpeg"],
    hosted_tools: ["web_search"],
  },
};

test("only mirror Qwen4 while the retired ID routes to it", () => {
  const until = Date.parse("2027-01-23T12:00:00Z");
  const source = { models: [row] };
  const rows = parseFortytwoModels(source, until - 1);
  expect(rows.map((m) => m.id)).toEqual([row.id, "qwen/qwen3.8-27b"]);
  expect(fortytwo.sourceID(rows[1]!)).toBeUndefined();
  expect(parseFortytwoModels(source, until)).toHaveLength(1);
  const listed = { ...row, id: "qwen/qwen3.8-27b", output_token_limit: 100 };
  expect(parseFortytwoModels({ models: [row, listed] }, until - 1)[1]?.output_token_limit).toBe(100);
});

test("reject broken catalog snapshots before applying updates", () => {
  for (const models of [
    [], [row, row], [row, { ...row, id: "../bad" }], [{ ...row, output_token_limit: 2_000_000 }],
    [{ ...row, standard_prices: null }],
    [{ ...row, standard_prices: { ...row.standard_prices, input_usd_per_million: "" } }],
  ]) expect(() => fortytwo.parseModels({ models })).toThrow();
});

test("report new IDs for review and retain unlisted files", () => {
  const rows = fortytwo.parseModels({ models: [
    { ...row, id: "lab/new" },
    { ...row, id: "lab/new:free" },
    { ...row, id: "lab/zero", standard_prices: {
      input_usd_per_million: "0", cached_input_usd_per_million: "0", output_usd_per_million: "0",
    } },
  ] });
  expect(rows).toHaveLength(1);
  const [fresh] = rows;
  expect(fortytwo.translateModel(fresh!, { authored: () => undefined, existing: () => undefined })).toBeUndefined();
  expect(fortytwo.sourceID(fresh!)).toBe("lab/new");
  expect(fortytwo.skipCreates).toBe(true);
  expect(fortytwo.deleteMissing).toBe(false);
  expect(fortytwo.missingNotice(["lab/old.toml"])[0]).toContain("lab/old.toml");
});

test("patch the actual v2 file, keep manual controls and converge on a second sync", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "fortytwo-sync-"));
  try {
    const dir = path.join(root, "providers/fortytwo");
    const modelsDir = path.join(dir, "models");
    await mkdir(path.join(modelsDir, "lab"), { recursive: true });
    await mkdir(path.join(root, "models/lab"), { recursive: true });
    await Bun.write(path.join(dir, "provider.toml"), 'name = "Fortytwo"\nnpm = "@ai-sdk/openai-compatible"\n');
    await Bun.write(path.join(root, "models/lab/m.toml"), `schema = 2
name = "Example"
description = "Test"
release_date = "2026-01-01"
open_weights = false
[modalities]
input = ["text"]
output = ["text"]
[capabilities]
tools = { supported = false }
reasoning = { supported = true }
temperature = true
top_p = true
top_k = true
[limit]
context = 10000
output = 2000
`);
    const file = path.join(modelsDir, "lab/m.toml");
    await Bun.write(file, `# Manual source
schema = 2
base_model = "lab/m"
[modalities]
input = ["text"]
output = ["text"]
[capabilities]
reasoning = { supported = true, effort = ["none", "high"], default = { type = "effort", value = "high" } }
cache = { implicit = true }
stream_usage = true
[api.chat-completions]
`);
    const source = { ...row, id: "lab/m" };
    const provider = { ...fortytwo, modelsDir, async fetchModels() { return { models: [source] }; } };
    const sync = () => syncProvider(provider, { openIssues: false });
    expect((await sync()).updated).toBe(1);
    const text = await Bun.file(file).text();
    expect(text).toStartWith("# Manual source");
    expect(Bun.TOML.parse(text)).toMatchObject({
      base_model: "lab/m",
      modalities: { input: ["text", "image/jpeg", "image/png"] },
      capabilities: {
        reasoning: { effort: ["none", "high"], default: { type: "effort", value: "high" } },
        cache: { implicit: true }, tools: { supported: true }, structured_output: true, stream_usage: true,
      },
      cost: { text: { input: { price: 0.06, cache: { read: 0.003 } }, output: { price: 0.36 } } },
      limit: { context: 1_048_576, output: 131_072 },
    });
    expect(text).not.toContain("web_search");
    expect((await sync()).files).toEqual([]);
    source.standard_prices = { ...row.standard_prices, output_usd_per_million: "0.42" };
    expect((await sync()).updated).toBe(1);
    expect(Bun.TOML.parse(await Bun.file(file).text())).toMatchObject({
      cost: { text: { output: { price: 0.42 } } },
      capabilities: { reasoning: { default: { value: "high" } } },
    });
    source.capabilities = {
      ...row.capabilities,
      input_modalities: ["text"],
      image_mime_types: [],
      function_calling: false,
      reasoning: false,
      structured_outputs: false,
    };
    expect((await sync()).updated).toBe(1);
    const changed = Bun.TOML.parse(await Bun.file(file).text());
    expect(changed).toMatchObject({ modalities: { input: ["text"] }, capabilities: { reasoning: { supported: false } } });
    expect((await sync()).files).toEqual([]);
    const missing = await syncProvider({
      ...provider,
      async fetchModels() { return { models: [{ ...row, id: "lab/future" }] }; },
    }, { openIssues: false });
    expect(missing.files).toEqual([]);
    expect(missing.notices.join(" ")).toContain("lab/m.toml");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
