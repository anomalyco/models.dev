import { afterEach, expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { generate } from "../src/generate.js";
import { generateV2 } from "../src/generate-v2.js";
import { syncProvider } from "../src/sync/index.js";
import { tokenvalley } from "../src/sync/providers/tokenvalley.js";
import { formatModelV2 } from "../src/model-file-v2.js";

type Doc = Record<string, any>;
type Directory = {
  data: { models: Doc[]; channels: Doc[] };
  group_ratio: Record<string, number>;
  [key: string]: unknown;
};

const REPO = path.join(import.meta.dirname, "..", "..", "..");
const FIXTURE: Directory = JSON.parse(readFileSync(path.join(import.meta.dirname, "fixtures", "tokenvalley-model-directory.json"), "utf8"));
const roots: string[] = [];
const withoutCost = ({ cost: _cost, ...rest }: Doc) => rest;
const parsed = (text: string): Doc => Bun.TOML.parse(text);
const pricingHeader = (text: string) => text.split("# BEGIN TOKENVALLEY PRICING")[1]?.split("# END TOKENVALLEY PRICING")[0] ?? "";

test("retains a file with duplicate managed headers instead of keeping stale price commentary", async () => {
  const local = await setup();
  const id = "deepseek-v4-pro";
  const original = await local.read(id);
  const broken = "# BEGIN TOKENVALLEY PRICING\n# stale price\n# END TOKENVALLEY PRICING\n" + original;
  await writeFile(path.join(local.modelsDir, `${id}.toml`), broken);
  const result = await local.sync();
  expect(await local.read(id)).toBe(broken);
  expect(result.deleted).toBe(0);
  expect(result.notices.join("\n")).toContain("Duplicate TokenValley pricing headers");
});

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

// Use the shipped files so a future metadata addition cannot be silently dropped
// by an otherwise successful price update. No authenticated endpoint is called.
async function setup() {
  const root = await mkdtemp(path.join(tmpdir(), "tokenvalley-sync-"));
  roots.push(root);
  const providerDir = path.join(root, "providers", "tokenvalley");
  const modelsDir = path.join(providerDir, "models");
  await cp(path.join(REPO, "providers", "tokenvalley"), providerDir, { recursive: true });
  const files = (await readdir(modelsDir)).filter((file) => file.endsWith(".toml")).sort();
  const read = (id: string) => readFile(path.join(modelsDir, `${id}.toml`), "utf8");
  const snapshot = async (): Promise<Record<string, string>> => Object.fromEntries(
    await Promise.all(files.map(async (file) => [file, await readFile(path.join(modelsDir, file), "utf8")] as const)),
  );
  const original = await snapshot();

  const copied = new Set<string>();
  async function copyLab(id: string) {
    if (copied.has(id)) return;
    copied.add(id);
    const source = path.join(REPO, "models", `${id}.toml`);
    const target = path.join(root, "models", `${id}.toml`);
    await mkdir(path.dirname(target), { recursive: true });
    await cp(source, target);
    const doc = parsed(await readFile(source, "utf8"));
    if (typeof doc.base_model === "string") await copyLab(doc.base_model);
  }
  for (const text of Object.values(original)) {
    const doc = parsed(text);
    if (typeof doc.base_model === "string") await copyLab(doc.base_model);
  }

  const directory = structuredClone(FIXTURE);
  const row = (id: string) => {
    const model = directory.data.models.find((model) => model.model_name === id);
    if (model === undefined) throw new Error(`Fixture model missing: ${id}`);
    return model;
  };
  const sync = () => syncProvider({
    ...tokenvalley,
    modelsDir,
    fetchModels: async () => structuredClone(directory),
  }, { openIssues: false });
  return { root, modelsDir, files, original, directory, row, read, snapshot, sync };
}

test("the current public snapshot matches the shipped catalog and sync is idempotent", async () => {
  const local = await setup();
  expect(local.files).toEqual(FIXTURE.data.models.map((model) => `${model.model_name}.toml`).sort());
  expect(local.files).toHaveLength(13);
  expect(tokenvalley).toMatchObject({ skipCreates: true, trackMissingModels: false, deleteMissing: false, authoritativeHeaders: true });

  const first = await local.sync();
  expect(first).toMatchObject({ created: 0, updated: 0, deleted: 0, unchanged: local.files.length });
  const after = await local.snapshot();
  for (const file of local.files) {
    expect(withoutCost(parsed(after[file]!))).toEqual(withoutCost(parsed(local.original[file]!)));
    expect(after[file]!.match(/# BEGIN TOKENVALLEY PRICING/g)).toHaveLength(1);
    expect(after[file]!.match(/# END TOKENVALLEY PRICING/g)).toHaveLength(1);
    expect(pricingHeader(after[file]!)).toContain("https://tokenvalley.ai/api/model_directory");
  }
  expect(await local.sync()).toMatchObject({ created: 0, updated: 0, deleted: 0, unchanged: local.files.length });
  expect(await local.snapshot()).toEqual(after);
});

test("a price refresh preserves GLM and HY4 inputs and HY4 sampling controls in the published catalog", async () => {
  const local = await setup();
  const glm = ["glm-5.3-flash", "glm-5.3-flashx"];
  const hy = ["hy4", "hy4-flash"];
  for (const id of [...glm, ...hy]) {
    local.row(id).billing_expr = 'tier("flat", p * 2 + c * 6 + cr * 0.4)';
  }
  expect((await local.sync()).updated).toBe(4);

  const providers = path.join(local.root, "providers");
  const v1 = (await generate(providers)).tokenvalley!.models;
  const v2 = (await generateV2(providers)).tokenvalley!.models;
  for (const id of glm) {
    expect(v1[id]!.modalities.input).toEqual(["text", "image", "video"]);
    expect(v2[id]!.modalities.input).toEqual(["text", "image/jpeg", "image/png", "video/mp4", "video/x-matroska", "video/quicktime"]);
  }
  for (const id of hy) {
    expect(v1[id]!.modalities).toEqual({ input: ["text", "image", "video"], output: ["text"] });
    expect(v2[id]!.modalities).toEqual({
      input: [
        "text", "image/jpeg", "image/png", "image/webp", "image/gif",
        "video/mp4", "video/x-msvideo", "video/x-matroska", "video/quicktime",
      ],
      output: ["text"],
    });
    expect(v2[id]!.capabilities.top_k).toBe(false);
  }
});

test("refreshes selected-group provenance while preserving hand-authored header notes", async () => {
  const local = await setup();
  const id = "glm-5.3-flash";
  const file = path.join(local.modelsDir, `${id}.toml`);
  const note = "# Manual integration note: keep this provider-specific observation.\n";
  await writeFile(file, note + await local.read(id));
  await local.sync();
  expect(pricingHeader(await local.read(id))).toContain("ksyun/starflow/GLM-5.3-Flash");

  local.directory.group_ratio["ksyun/starflow/GLM-5.3-Flash"] = 1;
  await local.sync();
  const text = await local.read(id);
  expect(text).toContain(note);
  const header = pricingHeader(text);
  expect(header).toContain('Public group: "default"; multiplier: 0.9.');
  expect(header).not.toContain("0.506");
  expect(parsed(text).cost.text).toEqual({ input: { price: 0.135, cache: { read: 0.027 } }, output: { price: 0.45 } });
  expect(withoutCost(parsed(text))).toEqual(withoutCost(parsed(local.original[`${id}.toml`]!)));
});

test("updates expression and legacy prices including cache rates", async () => {
  const local = await setup();
  local.row("glm-5.3").billing_expr = 'v1:tier("flat", p * 2 + c * 6 + cr * 0.4)';
  // Simulate the older Fable catalog, which only supplied ratios.
  const fable = local.row("claude-fable-5-1");
  const current = structuredClone(fable);
  delete fable.billing_mode;
  delete fable.billing_expr;
  delete fable.ordinary_pricing;
  fable.model_ratio = 6;
  const result = await local.sync();
  expect(result.created).toBe(0);
  expect(parsed(await local.read("glm-5.3")).cost.text).toEqual({
    input: { price: 1.8, cache: { read: 0.36 } }, output: { price: 5.4 },
  });
  expect(parsed(await local.read("claude-fable-5-1")).cost.text).toEqual({
    input: { price: 12, cache: { read: 0.3, write: 15 } }, output: { price: 60 },
  });
  expect(pricingHeader(await local.read("glm-5.3"))).toContain(local.row("glm-5.3").billing_expr);

  Object.assign(fable, current);
  expect((await local.sync()).updated).toBe(1);
  const restored = await local.read("claude-fable-5-1");
  expect(parsed(restored).cost.text.input.cache.write).toEqual({ "5m": 12.5, "1h": 20 });
  expect(pricingHeader(restored)).toContain(current.billing_expr);
  expect(pricingHeader(restored)).not.toContain("Legacy ratios");
});

test("updates a cache TTL price invisible in the v1 view without changing cache capabilities", async () => {
  const local = await setup();
  await local.sync();
  const before = parsed(await local.read("claude-opus-5-5"));
  local.row("claude-opus-5-5").billing_expr = local.row("claude-opus-5-5").billing_expr.replace("cc1h * 8", "cc1h * 9");
  const result = await local.sync();
  expect(result.updated).toBe(1);
  const after = parsed(await local.read("claude-opus-5-5"));
  expect(after.cost.text.input.cache.write).toEqual({ "5m": 5, "1h": 9 });
  expect(withoutCost(after)).toEqual(withoutCost(before));
  expect(pricingHeader(await local.read("claude-opus-5-5"))).toContain("cc1h * 9");
});

test("preserves manually authored non-token charges and non-time multipliers", async () => {
  const local = await setup();
  const id = "glm-5.3";
  const doc = parsed(await local.read(id));
  const manualMultipliers = [
    { when: { service_tier: { equals: "flex" } }, factor: { text: 0.5 } },
    { when: { region: { equals: "us" } }, factor: 1.1 },
  ];
  doc.cost.web_search = { price: 7 };
  doc.cost.multipliers = [
    { when: { utc_hours: { gte: "01:00" } }, factor: { text: 2 } },
    ...manualMultipliers,
  ];
  await writeFile(path.join(local.modelsDir, `${id}.toml`), "# Manual web-search surcharge is not in the token catalog.\n" + formatModelV2(doc));
  local.row(id).billing_expr = 'tier("flat", p * 2 + c * 6 + cr * 0.4)';
  await local.sync();
  const text = await local.read(id);
  const after = parsed(text);
  expect(after.cost.web_search).toEqual({ price: 7 });
  expect(after.cost.multipliers).toEqual(manualMultipliers);
  expect(after.cost.text.input.price).toBe(1.8);
  expect(withoutCost(after)).toEqual(withoutCost(doc));
  expect(text).toContain("# Manual web-search surcharge is not in the token catalog.");
});

test("updates weekday windows and removes obsolete multipliers when the source becomes flat", async () => {
  const local = await setup();
  const id = "deepseek-v4.1-flash";
  local.row(id).billing_expr = local.row(id).billing_expr
    .replace('hour("Asia/Shanghai") >= 9', 'hour("Asia/Shanghai") >= 10')
    .replaceAll("? 2 : 1", "? 3 : 1");
  await local.sync();
  expect(parsed(await local.read(id)).cost.multipliers).toEqual([{
    when: {
      utc_days: { in: ["mon", "tue", "wed", "thu", "fri"] },
      any: [
        { all: [{ utc_hours: { gte: "02:00" } }, { utc_hours: { lt: "04:00" } }] },
        { all: [{ utc_hours: { gte: "06:00" } }, { utc_hours: { lt: "10:00" } }] },
      ],
    },
    factor: { text: 3 },
  }]);

  local.row(id).billing_expr = 'tier("base", p * 0.15 + c * 0.6 + cr * 0.003)';
  await local.sync();
  const text = await local.read(id);
  expect(parsed(text).cost).not.toHaveProperty("multipliers");
  expect(text).not.toContain("weekday 09:00-12:00");
  expect(pricingHeader(text)).not.toContain('hour("Asia/Shanghai")');
});

test("updates video per-second tiers and the unrepresented extra-image fee provenance", async () => {
  const local = await setup();
  const id = "wand-vega-video-1.0-lite";
  local.row(id).billing_expr = local.row(id).billing_expr
    .replaceAll("0.0457", "0.05").replaceAll("0.0769", "0.08").replaceAll("0.03", "0.04");
  await local.sync();
  const text = await local.read(id);
  const doc = parsed(text);
  expect(doc.v2_only).toBe(true);
  expect(withoutCost(doc)).toEqual(withoutCost(parsed(local.original[`${id}.toml`]!)));
  for (const direction of ["input", "output"]) {
    // The DSL's final else branch is 4K, including omitted/unknown resolution.
    expect(doc.cost.video[direction]).toMatchObject({ unit: "second", price: 0.088858 });
    expect(doc.cost.video[direction].overrides.map((entry: Doc) => entry.when.resolution.equals).sort())
      .toEqual(["480P", "768P", "1080P", "2K"].sort());
    expect(doc.cost.video[direction].overrides.find((entry: Doc) => entry.when.resolution.equals === "480P").price).toBe(0.0385);
    expect(doc.cost.video[direction].overrides.find((entry: Doc) => entry.when.resolution.equals === "1080P").price).toBe(0.0616);
  }
  expect(doc.cost).not.toHaveProperty("image");
  expect(pricingHeader(text)).toContain("0.0308");
  expect(text).not.toContain("USD 0.0231");
});

test("keeps an unsupported expression's file byte-for-byte and reports it while updating supported rows", async () => {
  const local = await setup();
  await local.sync();
  const id = "glm-5.3";
  const before = await local.read(id);
  local.row(id).billing_expr = 'tier("flat", p * 2 + c * 6 + mystery * 3)';
  local.row("claude-opus-5-5").billing_expr = local.row("claude-opus-5-5").billing_expr.replace("p * 4", "p * 5");
  const result = await local.sync();
  expect(await local.read(id)).toBe(before);
  expect(parsed(await local.read("claude-opus-5-5")).cost.text.input.price).toBe(5);
  expect(result.created).toBe(0);
  expect(result.deleted).toBe(0);
  expect(result.notices.some((notice) => notice.includes(id) && /unsupported|unchanged|retain|skip/i.test(notice))).toBe(true);
});

test("reports new and missing IDs without creating or removing curated files", async () => {
  const local = await setup();
  await local.sync();
  const before = await local.snapshot();
  local.directory.data.models.push({ ...structuredClone(local.row("glm-5.3")), model_name: "new-unreviewed-model" });
  local.directory.data.models = local.directory.data.models.filter((model) => model.model_name !== "hy4");
  const result = await local.sync();
  expect(result).toMatchObject({ created: 0, updated: 0, deleted: 0, unchanged: local.files.length });
  expect(await local.snapshot()).toEqual(before);
  expect((await readdir(local.modelsDir)).sort()).toEqual(local.files);
  expect(result.notices.join("\n")).toContain("new-unreviewed-model");
  expect(result.notices.join("\n")).toContain("hy4");
});

test.each(["empty", "duplicate", "case-folded duplicate", "missing public-group ratio", "non-ordinary pricing"])("rejects a %s feed before any file is written", async (failure) => {
  const local = await setup();
  const before = await local.snapshot();
  // An otherwise valid early-row change must not be committed before detecting
  // a malformed later row in the same response.
  local.row("claude-opus-5-5").billing_expr = local.row("claude-opus-5-5").billing_expr.replace("p * 4", "p * 5");
  if (failure === "empty") local.directory.data.models = [];
  else if (failure === "missing public-group ratio") delete local.directory.group_ratio["ksyun/starflow/GLM-5.3-Flash"];
  else if (failure === "non-ordinary pricing") local.row("kimi-k3").ordinary_pricing = false;
  else {
    const duplicate = structuredClone(local.row("glm-5.3"));
    if (failure === "case-folded duplicate") duplicate.model_name = duplicate.model_name.toUpperCase();
    local.directory.data.models.push(duplicate);
  }
  await expect(local.sync()).rejects.toThrow();
  expect(await local.snapshot()).toEqual(before);
  expect((await readdir(local.modelsDir)).sort()).toEqual(local.files);
});
