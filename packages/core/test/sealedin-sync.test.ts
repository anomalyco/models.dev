import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { syncProvider, type SyncProvider } from "../src/sync/index.js";
import { parseSealedInModels, sealedin } from "../src/sync/providers/sealedin.js";

const row = (changes: Record<string, unknown> = {}) => ({
  id: "chutes/thinkingmachines/Inkling-2-Mini-TEE",
  input_usd_per_mtok: "0.0241",
  output_usd_per_mtok: "0.0965",
  ...changes,
});
const lab = `schema = 2
name = "Fixture reasoner"
description = "Fixture for preserving lab inheritance during a provider price update"
open_weights = true
release_date = "2026-11-20"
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
context = 1_048_576
output = 65_536
`;
const file = `# Source header must survive a price update.
schema = 2
base_model = "fixture/reasoner"
status = "beta"
[capabilities]
reasoning = { supported = true }
[limit]
context = 262_144
[api.chat-completions]
compatibility = { reasoning_field = "reasoning_content" }
[cost.text.input]
price = 1
[cost.text.output]
price = 2
[experimental.modes.low]
body = { thinking = { type = "enabled", budget_tokens = 1024 } }
`;

async function fixture(run: (modelsDir: string, modelPath: string) => Promise<void>) {
  const root = await mkdtemp(path.join(tmpdir(), "models-dev-sealedin-"));
  const modelsDir = path.join(root, "providers/sealedin/models");
  const modelPath = path.join(modelsDir, `${row().id}.toml`);
  try {
    await mkdir(path.dirname(modelPath), { recursive: true });
    await mkdir(path.join(root, "models/fixture"), { recursive: true });
    await writeFile(path.join(root, "models/fixture/reasoner.toml"), lab);
    await writeFile(path.join(root, "providers/sealedin/provider.toml"), `name = "SealedIn"
npm = "@ai-sdk/openai-compatible"
opencodeai = "@opencode/ai/providers/openai-compatible"
env = ["SEALEDIN_API_KEY"]
api = "https://api.sealedin.ai/v1"
doc = "https://sealedin.ai/docs"
`);
    await writeFile(modelPath, file);
    await run(modelsDir, modelPath);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function provider(modelsDir: string, models: unknown[]): SyncProvider<any> {
  return { ...sealedin, modelsDir, async fetchModels() { return { models }; } };
}

test("USD-per-million prices are not multiplied by a million; unknown fields are accepted", () => {
  expect(parseSealedInModels({ models: [row({ future_field: true })], issued_at: 123 })[0])
    .toMatchObject({ input_usd_per_mtok: 0.0241, output_usd_per_mtok: 0.0965 });
});

test("a malformed feed fails before changing any files", async () => {
  await fixture(async (dir, modelPath) => {
    const invalid = [
      [], [row(), row()], [row({ id: "../escape" })], [row({ id: " " })],
      [row({ input_usd_per_mtok: "" })], [row({ input_usd_per_mtok: "NaN" })],
      [row({ input_usd_per_mtok: "-1" })], [row({ input_usd_per_mtok: "9".repeat(400) })],
      [row(), row({ id: "other", output_usd_per_mtok: null })],
    ];
    for (const models of invalid) {
      await expect(syncProvider(provider(dir, models))).rejects.toThrow();
      expect(await readFile(modelPath, "utf8")).toBe(file);
    }
  });
});

test("price refresh preserves base_model, limits, beta status, API compatibility and header; rerun is a no-op", async () => {
  await fixture(async (dir, modelPath) => {
    const source = provider(dir, [row()]);
    expect(await syncProvider(source)).toMatchObject({ created: 0, updated: 1, deleted: 0 });
    const text = await readFile(modelPath, "utf8");
    const expected = Bun.TOML.parse(file) as any;
    expected.cost.text.input.price = 0.0241;
    expected.cost.text.output.price = 0.0965;
    expect(Bun.TOML.parse(text)).toEqual(expected);
    expect(text).toStartWith("# Source header must survive a price update.");
    expect(await syncProvider(source)).toMatchObject({ created: 0, updated: 0, deleted: 0, unchanged: 1 });
    expect(await readFile(modelPath, "utf8")).toBe(text);
  });
});

test("unseen routes are not invented and missing local models are not deleted", async () => {
  await fixture(async (dir, modelPath) => {
    const result = await syncProvider(provider(dir, [row({ id: "unreviewed-uncensored-route" })]));
    expect(result).toMatchObject({ created: 0, updated: 0, deleted: 0 });
    expect(result.notices.join("\n")).toContain("manual");
    expect(await readFile(modelPath, "utf8")).toBe(file);
  });
});


test("price refresh keeps a host-specific composite alias standalone", async () => {
  await fixture(async (dir, modelPath) => {
    const standalone = lab
      .replace('open_weights = true', 'open_weights = false')
      .replace('release_date = "2026-11-20"', 'release_date = "2026-12-14"');
    // Use a full host-specific entry: it must not acquire a canonical checkpoint,
    // foundation-model weights or benchmark scores while refreshing prices.
    const source = standalone + `
[api.chat-completions]
compatibility = { reasoning_field = "reasoning_content" }
[cost.text.input]
price = 1
[cost.text.output]
price = 2
`;
    await writeFile(modelPath, source);
    expect(await syncProvider(provider(dir, [row()]))).toMatchObject({ updated: 1, created: 0, deleted: 0 });
    const expected = Bun.TOML.parse(source) as any;
    expected.cost.text.input.price = 0.0241;
    expected.cost.text.output.price = 0.0965;
    const actual = Bun.TOML.parse(await readFile(modelPath, "utf8")) as any;
    expect(actual).toEqual(expected);
    expect(actual.base_model).toBeUndefined();
    expect(actual.weights).toBeUndefined();
    expect(actual.benchmarks).toBeUndefined();
    expect(actual.open_weights).toBe(false);
  });
});
