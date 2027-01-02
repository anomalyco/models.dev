import { expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { syncProvider } from "../src/sync/index.js";
import { infronai } from "../src/sync/providers/infronai.js";

const route = {
  provider_slug: "azure",
  service_tier: "standard",
  endpoint_name: "gpt-5-mini",
  prompt_price: 0.2,
  completion_price: 1.6,
  cache_read_price: 0.024,
};
const row = {
  id: "openai/gpt-5-mini",
  category_type: "LLM",
  output_modalities: ["text"],
  supported_endpoint_types: ["openai"],
  deprecated: false,
  is_display_only: false,
  min_prompt_price: 0.2,
  min_completion_price: 1.6,
  provider_count: 1,
  providers: [route],
};

test("rejects unsuccessful, empty and duplicate catalogs", () => {
  expect(() => infronai.parseModels({ success: false, data: [row] })).toThrow();
  expect(() => infronai.parseModels({ success: true, data: [] })).toThrow();
  expect(() => infronai.parseModels({ success: true, data: [row, row] })).toThrow();
});

test.each([
  { deprecated: true },
  { is_display_only: true },
  { category_type: "Text To Speech" },
  { output_modalities: ["audio"] },
  { supported_endpoint_types: [] },
  { provider_count: 2 },
  { providers: [route, route] },
  { providers: [{ ...route, endpoint_name: "gpt-5" }] },
  { providers: [{ ...route, provider_slug: "other" }] },
  { providers: [{ ...route, service_tier: "priority" }] },
  { providers: [{ ...route, cache_read_price: null }] },
  { providers: [{ ...route, cache_read_price: 0.25 }] },
  { min_prompt_price: 0.1 },
  { min_completion_price: 0.8 },
])("retains locally checked prices when the route is ambiguous or changes: %o", (patch) => {
  const [source] = infronai.parseModels({ success: true, data: [{ ...row, ...patch }] });
  if (!source) throw new Error("Missing model fixture");
  const local = { base_model: row.id, cost: { input: 1, output: 5, cache_read: 0.1 } };
  expect(infronai.translateModel(source, { existing: () => local, authored: () => local })).toBeUndefined();
});

test("patches only three prices, converges and reports a missing listing without deleting it", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "infronai-sync-"));
  try {
    const dir = path.join(root, "providers/infronai");
    const modelsDir = path.join(dir, "models");
    await mkdir(path.join(modelsDir, "openai"), { recursive: true });
    await mkdir(path.join(root, "models/openai"), { recursive: true });
    const lab = "models/openai/gpt-5-mini.toml";
    await copyFile(path.resolve(import.meta.dir, "../../..", lab), path.join(root, lab));
    await Bun.write(path.join(dir, "provider.toml"), 'name = "Infron"\nnpm = "@ai-sdk/openai-compatible"\n');
    const file = path.join(modelsDir, row.id + ".toml");
    await Bun.write(file, `# Verified separately
schema = 2
base_model = "openai/gpt-5-mini"
[capabilities]
cache = { implicit = { min_tokens = 1024 } }
tools = { supported = true, strict = true, choice = ["auto", "none", "required", "tool"], freeform = ["text", "lark", "regex"] }
structured_output = true
reasoning = { supported = true, effort = ["minimal", "low", "medium", "high"] }
[api.chat-completions]
[cost.text.input]
price = 1
cache = { read = 0.1 }
[cost.text.output]
price = 5
`);
    const initial = Bun.TOML.parse(await Bun.file(file).text());
    const other = { ...row, id: "openai/gpt-5", providers: [{ ...route, endpoint_name: "gpt-5" }] };
    const sync = (data: unknown[]) => syncProvider({
      ...infronai, modelsDir, async fetchModels() { return { success: true, data }; },
    }, { openIssues: false });
    expect(await sync([other, row])).toMatchObject({ updated: 1, created: 0, deleted: 0 });
    const text = await Bun.file(file).text();
    expect(text).toStartWith("# Verified separately");
    expect(Bun.TOML.parse(text)).toEqual({
      ...initial,
      cost: { text: { input: { price: 0.2, cache: { read: 0.024 } }, output: { price: 1.6 } } },
    });
    expect((await sync([row])).files).toEqual([]);
    for (const data of [[other], [{ ...row, provider_count: 2 }]]) {
      const result = await sync(data);
      expect(result.files).toEqual([]);
      expect(result.notices.join(" ")).toContain("openai/gpt-5-mini.toml");
      expect(await Bun.file(file).text()).toEqual(text);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
