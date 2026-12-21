import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { classifyAutoMerge } from "../src/sync/auto-merge.js";
import { syncProvider } from "../src/sync/index.js";
import { nebius, NebiusModel } from "../src/sync/providers/nebius.js";

const roots: string[] = [];
afterEach(async () => {
  for (const dir of roots.splice(0)) await rm(dir, { recursive: true, force: true });
});

const lab = `schema = 2
name = "Example"
description = "Test lab model"
release_date = "2026-01-01"
open_weights = true
[modalities]
input = ["text", "image/png", "video/mp4", "application/pdf"]
output = ["text"]
[capabilities]
reasoning = { supported = true }
tools = { supported = true }
temperature = true
top_p = true
top_k = true
[limit]
context = 1_000_000
output = 131_072
`;

const peer = (base: string) => `schema = 2
base_model = "${base}"
[capabilities]
reasoning = { supported = true, effort = ["low", "high", "max"] }
structured_output = true
cache = { implicit = true }
[api.chat-completions]
[api.responses]
sdk = { aisdk = "@ai-sdk/openai" }
[cost.text.input]
price = 3
cache = { read = 0.3 }
[cost.text.output]
price = 15
`;

function row(id: string, overrides: Record<string, unknown> = {}) {
  return {
    model_id: id, model_type: "image2text", deprecated: false, external_provider: false,
    use_cases: ["text", "image", "function_calling", "reasoning", "responses_api"],
    max_model_len: 1_048_576, input_price_per_million_tokens: 0.6, output_price_per_million_tokens: 2.4,
    ...overrides,
  };
}

async function setup(flavors: ReturnType<typeof row>[], status = "active") {
  const dir = await mkdtemp(path.join(os.tmpdir(), "nebius-onboard-"));
  roots.push(dir);
  const modelsDir = path.join(dir, "providers/nebius/models");
  const put = (file: string, text: string) => Bun.write(path.join(dir, file), text);
  const model = (id: string) => Bun.file(path.join(modelsDir, `${id}.toml`));
  await put("providers/nebius/provider.toml", await Bun.file("providers/nebius/provider.toml").text());
  const provider = {
    ...nebius, modelsDir,
    fetchModels: async () => ({ name: "Example", status, flavors }),
    parseModels: (raw: unknown) => NebiusModel.parse(raw).flavors,
  };
  const run = (dryRun = false) => syncProvider(provider, { dir, dryRun, openIssues: dryRun });
  return { put, model, run };
}

test("a fast tier gets independent prices, keeps the lab output limit and requires manual review", async () => {
  const id = "deepseek-ai/DeepSeek-V4.1-Flash-1017";
  const base = "deepseek/deepseek-v4.1-flash-1017";
  const fast = id + "-fast";
  const { put, model, run } = await setup([row(fast)]);
  await put(`models/${base}.toml`, lab);
  await Bun.write(model(id), peer(base));

  expect(await run(true)).toMatchObject({ created: 1, updated: 0, deleted: 0 });
  expect(await model(fast).exists()).toBe(false);
  expect(await run()).toMatchObject({ created: 1, updated: 0, deleted: 0 });
  const file = await model(fast).text();
  const created = Bun.TOML.parse(file) as Record<string, unknown>;
  expect(created).toMatchObject({ base_model: base, modalities: { input: ["text", "image/png"] } });
  expect(created.limit).toEqual({ context: 1_048_576 });
  expect(created.cost).toEqual({ text: { input: { price: 0.6 }, output: { price: 2.4 } } });
  expect(created.capabilities).not.toHaveProperty("cache");
  expect(await model(id).text()).toBe(peer(base));
  const decision = await classifyAutoMerge(
    [{ status: "created", path: `providers/nebius/models/${fast}.toml` }], async () => file,
  );
  expect(decision.safe).toBe(false);
  expect(decision.reasons[0]).toContain("requires manual review");
  expect(await run()).toMatchObject({ created: 0, updated: 0, deleted: 0 });
});

test("a minor version needs matching host and lab effort levels, otherwise it keeps the issue path", async () => {
  const id = "zai-org/GLM-5.4";
  const { put, model, run } = await setup([row(id, { input_cached_price_per_million_tokens: 0.26 })]);
  await put("models/zhipuai/glm-5.3.toml", lab);
  await Bun.write(model("zai-org/GLM-5.3"), peer("zhipuai/glm-5.3"));
  const native = "providers/zhipuai/models/glm-5.4.toml";
  const reference = peer("zhipuai/glm-5.4");
  expect((await run(true)).created).toBe(0);
  await put("models/zhipuai/glm-5.4.toml", lab);
  await put(native, reference.replace('"max"', '"medium"'));
  const skipped = await run(true);
  expect(skipped.created).toBe(0);
  expect(skipped.notices.join(" ")).toContain("[missing-model] nebius: zai-org/GLM-5.4");
  await put(native, reference);
  const preview = await run(true);
  expect(preview.created).toBe(1);
  expect(preview.notices.join(" ")).not.toContain("[missing-model]");
  expect((await run()).created).toBe(1);
  expect(Bun.TOML.parse(await model(id).text())).toMatchObject({
    base_model: "zhipuai/glm-5.4", cost: { text: { input: { cache: { read: 0.26 } } } },
  });
});

test("ambiguous or ineligible launches never generate provider files", async () => {
  const id = "vendor/example";
  const fast = row(id + "-fast");
  const { put, model, run } = await setup([
    row("vendor/unknown"), row("vendor/deprecated", { deprecated: true }),
    row("vendor/external", { external_provider: true }),
    { ...fast, model_type: "text2text" }, { ...fast, max_model_len: 1000 },
    { ...fast, use_cases: ["text", "video"] },
  ]);
  await put("models/lab/example.toml", lab);
  await Bun.write(model(id), peer("lab/example"));
  const result = await run(true);
  expect(result.created).toBe(0);
  const issues = result.notices.filter((s) => s.includes("Would open GitHub issue"));
  expect(issues).toHaveLength(2);
  expect(issues.join(" ")).not.toMatch(/deprecated|external/);
});

test("a preview catalog row cannot create an otherwise eligible fast tier", async () => {
  const { put, model, run } = await setup([row("vendor/example-fast")], "preview");
  await put("models/lab/example.toml", lab);
  await Bun.write(model("vendor/example"), peer("lab/example"));
  expect((await run(true)).created).toBe(0);
});
