import { expect, test } from "bun:test";
import { copyFile, cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { generate } from "../src/generate.js";
import { syncProvider, syncProviderMatrix } from "../src/sync/index.js";
import { fetchWormGPTModels, wormgpt, WormGPTPricing, type WormGPTModel } from "../src/sync/providers/wormgpt.js";

function row(overrides: Partial<WormGPTModel> = {}): WormGPTModel {
  return {
    id: "wormgpt-line-v8",
    name: "WormGPT V8",
    input: 2.45,
    output: 4.9,
    context: 1_000_000,
    max_output: 131_072,
    reasoning_effort: ["high", "low", "max"],
    reasoning_default: "high",
    thinking_toggle: true,
    ...overrides,
  };
}

// The published catalog, trimmed to the shape the module reads (https://wormgpt.app/api-pricing.json).
function catalog(models: WormGPTModel[]) {
  return { schema: "wormgpt.api-pricing/1", currency: "USD", unit: "per_1m_tokens", models };
}

const context = { existing: () => undefined, authored: () => undefined };

async function root() {
  const dir = await mkdtemp(path.join(tmpdir(), "models-dev-wormgpt-sync-"));
  const modelsDir = path.join(dir, "providers/wormgpt/models");
  await mkdir(path.join(dir, "providers"), { recursive: true });
  await cp(path.join(import.meta.dirname, "../../../providers/wormgpt"), path.join(dir, "providers/wormgpt"), { recursive: true });
  // Each provider file is a `base_model` override, so the catalog entries it points at must be there too.
  await cp(path.join(import.meta.dirname, "../../../models/wormgpt"), path.join(dir, "models/wormgpt"), { recursive: true });
  return { dir, modelsDir };
}

test("WormGPT is registered for scheduled sync and reads the public catalog without credentials", async () => {
  expect(syncProviderMatrix().include.some((entry) => entry.provider === wormgpt.id)).toBe(true);
  let request: Request | undefined;
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    request = input instanceof Request ? new Request(input, init) : new Request(input.toString(), init);
    return Response.json(catalog([row()]));
  }) as unknown as typeof fetch;
  await fetchWormGPTModels(fetcher);
  expect(request!.url).toBe("https://wormgpt.app/api-pricing.json");
  expect(request!.headers.get("authorization")).toBeNull();

  const unavailable = (async () => new Response("Unavailable", { status: 503 })) as unknown as typeof fetch;
  await expect(fetchWormGPTModels(unavailable)).rejects.toThrow("503");
});

test("empty, duplicate and malformed catalogs fail before any file is written", () => {
  expect(() => wormgpt.parseModels({ ...catalog([]) })).toThrow("empty catalog");
  expect(() => wormgpt.parseModels({ ...catalog([row(), row()]) })).toThrow();
  expect(() => wormgpt.parseModels({ ...catalog([row({ context: -1 })]) })).toThrow();
  expect(() => wormgpt.parseModels({ ...catalog([row({ input: -2.45 })]) })).toThrow();
  expect(() => wormgpt.parseModels({ schema: "other/1", currency: "USD", unit: "per_1m_tokens", models: [row()] })).toThrow();
  expect(() => wormgpt.parseModels({ schema: "wormgpt.api-pricing/1", models: [row()] })).toThrow();
  expect(() => wormgpt.parseModels({ ...catalog([row({ name: "" })]) })).toThrow();
});

test("rows without a local file are reported, never invented", () => {
  expect(wormgpt.translateModel(row({ id: "wormgpt-line-v9" }), context)).toBeUndefined();
  expect(wormgpt.sourceID(row({ id: "wormgpt-line-v9" }))).toBe("wormgpt-line-v9");
  expect(wormgpt.skippedNotice(["wormgpt-line-v9"])[0]).toContain("1 WormGPT catalog models have no local file");
  expect(wormgpt.missingNotice([])).toEqual([]);
});

test("translation writes v1 reasoning_options and the v2-only default, and nothing else", () => {
  // `authored()` is v1-shaped and carries no `capabilities` key, so reasoning arrives as `reasoning_options`.
  const authored = {
    name: "WormGPT V8",
    reasoning: true,
    limit: { context: 1, output: 1 },
    cost: { input: 9, output: 9 },
    reasoning_options: [{ type: "toggle" }, { type: "effort", values: ["low", "medium", "high", "xhigh", "max"] }],
    modalities: { input: ["text"], output: ["text"] },
  } as never;
  const translated = wormgpt.translateModel(row(), { authored: () => authored } as never)!;
  // The effort ladder is written low to high whatever order the catalog lists it in, and no `capabilities` key is added.
  expect(translated.model).toMatchObject({
    limit: { context: 1_000_000, output: 131_072 },
    cost: { input: 2.45, output: 4.9 },
    reasoning_options: [{ type: "toggle" }, { type: "effort", values: ["low", "high", "max"] }],
  });
  expect("capabilities" in translated.model).toBe(false);
  // `capabilities.reasoning.default` is v2-only, so it travels through v2Set.
  const set = translated.v2Set as Record<string, () => unknown>;
  expect(set["capabilities.reasoning.default"]!()).toEqual({ type: "effort", value: "high" });
  // "auto" is the gateway default, not an effort level, so it is never written as one.
  expect(wormgpt.translateModel(row({ reasoning_default: "auto" }), { authored: () => authored } as never)!.v2Set).toBeUndefined();
  // A line whose catalog publishes no ladder keeps the effort ladder its file already carries.
  expect(wormgpt.translateModel(row({ reasoning_effort: null }), { authored: () => authored } as never)!.model)
    .toMatchObject({ reasoning_options: [{ type: "toggle" }, { type: "effort", values: ["low", "medium", "high", "xhigh", "max"] }] });
  // A row that omits `thinking_toggle` says nothing about the toggle, so the authored one stays.
  expect(wormgpt.translateModel(row({ thinking_toggle: undefined }), { authored: () => authored } as never)!.model)
    .toMatchObject({ reasoning_options: [{ type: "toggle" }, { type: "effort", values: ["low", "high", "max"] }] });
  // An explicit `false` clears it, and a line that then publishes no ladder is left with no caller control rather
  // than a control the catalog says is gone or an authored ladder kept as a non-host control.
  expect(wormgpt.translateModel(row({ thinking_toggle: false, reasoning_effort: null }), { authored: () => authored } as never)!.model)
    .toMatchObject({ reasoning_options: [] });
  // An explicit `false` does remove it.
  expect(wormgpt.translateModel(row({ thinking_toggle: false }), { authored: () => authored } as never)!.model)
    .toMatchObject({ reasoning_options: [{ type: "effort", values: ["low", "high", "max"] }] });
  // The budget control is the only one left when a line reasons without a published ladder and a toggle.
  const budgeted = { ...authored, reasoning_options: [{ type: "budget_tokens", min: 128, max: 4096 }] } as never;
  expect(wormgpt.translateModel(row({ thinking_toggle: false, reasoning_effort: null }), { authored: () => budgeted } as never)!.model)
    .toMatchObject({ reasoning_options: [{ type: "budget_tokens", min: 128, max: 4096 }] });
  // A catalog ladder with no value the schema can carry does not clear the authored one either.
  expect(wormgpt.translateModel(row({ reasoning_effort: ["auto"] }), { authored: () => authored } as never)!.model)
    .toMatchObject({ reasoning_options: [{ type: "toggle" }, { type: "effort", values: ["low", "medium", "high", "xhigh", "max"] }] });
});

test("prices and limits refresh in place, and a per-credit line drops its token cost", async () => {
  const { dir, modelsDir } = await root();
  // Every line the catalog does not list is retired: `deleteMissing` is on.
  let data = [
    row({ id: "wormgpt-line-v5", input: 1.5, output: 3, context: 128_000, max_output: 8192, reasoning_effort: ["low", "high"], reasoning_default: "low" }),
    row({ id: "wormgpt-vision", input: null, output: null, context: 128_000, max_output: 4096, reasoning_effort: null, reasoning_default: null, thinking_toggle: false }),
  ];
  const provider = { ...wormgpt, modelsDir, fetchModels: async () => catalog(data) };
  try {
    // Lines the catalog drops are retained and reported, never deleted.
    const first = await syncProvider(provider, { openIssues: false });
    expect(first).toMatchObject({ created: 0, updated: 1, deleted: 0 });
    expect(first.notices.join(" ")).toContain("were kept");

    const file = Bun.file(path.join(modelsDir, "wormgpt-line-v5.toml"));
    const v5 = Bun.TOML.parse(await file.text()) as Record<string, any>;
    expect(v5.cost.text).toMatchObject({ input: { price: 1.5 }, output: { price: 3 } });
    // Both caps differ from this line's catalog entry (200k / 24k), so both are written as deltas.
    expect(v5.limit).toMatchObject({ context: 128_000, output: 8192 });
    const generated = (await generate(path.join(dir, "providers"))).wormgpt!.models["wormgpt-line-v5"]!;
    expect(generated.reasoning_options).toEqual([{ type: "toggle" }, { type: "effort", values: ["low", "high"] }]);
    // The v2-only default follows the catalog's published default.
    expect(v5.capabilities.reasoning).toMatchObject({ supported: true, default: { type: "effort", value: "low" } });
    // Host deltas only: the provider file inherits name, description, tools and modalities from
    // `models/wormgpt/*`, so nothing the catalog does not own is authored here.
    expect(v5.name).toBeUndefined();
    expect(v5.capabilities.tools).toBeUndefined();
    expect(v5.base_model).toBe("wormgpt/wormgpt-v5");
    // The hand-written wire note survives the rewrite because it lives in the header block, not beside `reasoning`.
    expect(await file.text()).toContain("# Wire (line-owned): thinking = true|false");

    // A per-credit line publishes no token price, so its cost pairs are dropped. (Its caps match the committed
    // catalog entry and stay inherited: `wormgpt-vision.toml` carries no `[limit]` in the tree.)
    const vision = Bun.TOML.parse(await Bun.file(path.join(modelsDir, "wormgpt-vision.toml")).text()) as Record<string, any>;
    expect(vision.cost).toBeUndefined();
    expect(Bun.TOML.parse(await Bun.file(path.join(import.meta.dirname, "../../../providers/wormgpt/models/wormgpt-vision.toml")).text()).limit)
      .toBeUndefined();
    const resolvedVision = (await generate(path.join(dir, "providers"))).wormgpt!.models["wormgpt-vision"]!;
    expect(resolvedVision.limit.context).toBe(128_000);

    // Nothing the catalog publishes changed: no writes at all.
    expect(await syncProvider(provider, { openIssues: false })).toMatchObject({ created: 0, updated: 0, deleted: 0, unchanged: 9 });
    const previous = await file.text();

    // An empty catalog is refused and the files are left alone.
    data = [];
    await expect(syncProvider(provider, { openIssues: false })).rejects.toThrow("empty catalog");
    expect(await file.text()).toBe(previous);

    // A line the catalog stops listing keeps its file.
    data = [row({ id: "wormgpt-line-v5", input: 1.5, output: 3, context: 128_000, max_output: 8192, reasoning_effort: ["low", "high"], reasoning_default: "low" })];
    const dropped = await syncProvider(provider, { openIssues: false });
    expect(dropped.deleted).toBe(0);
    expect(await Bun.file(path.join(modelsDir, "wormgpt-vision.toml")).exists()).toBe(true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the committed files already match what sync writes", async () => {
  const { dir } = await root();
  try {
    const catalogModels = [
      row({ id: "wormgpt-line-v1", input: 2.45, output: 4.9, context: 128_000, max_output: 4096, reasoning_effort: null, reasoning_default: null, thinking_toggle: false }),
      row({ id: "wormgpt-line-v2", input: 0.35, output: 1.35, context: 128_000, max_output: 8192, reasoning_effort: null, reasoning_default: null, thinking_toggle: false }),
      row({ id: "wormgpt-line-v3", input: 1.25, output: 2.6, context: 128_000, max_output: 32_768, reasoning_effort: null, reasoning_default: "auto" }),
      row({ id: "wormgpt-line-v4", input: 5.4, output: 10.8, context: 128_000, max_output: 32_768, reasoning_effort: null, reasoning_default: "auto" }),
      row({ id: "wormgpt-line-v5", input: 2.19, output: 4.375, context: 200_000, max_output: 24_000, reasoning_effort: ["low", "medium", "high"], reasoning_default: "low" }),
      row({ id: "wormgpt-line-v6", input: 2.45, output: 4.9, context: 262_144, max_output: 65_536, reasoning_effort: ["low", "medium", "xhigh"], reasoning_default: "xhigh" }),
      row({ id: "wormgpt-line-v7", input: 2.45, output: 4.9, context: 64_000, max_output: 4096, reasoning_effort: null, reasoning_default: null, thinking_toggle: false }),
      row(),
      row({ id: "wormgpt-vision", input: null, output: null, context: 128_000, max_output: 4096, reasoning_effort: null, reasoning_default: null, thinking_toggle: false }),
    ];
    const provider = { ...wormgpt, modelsDir: path.join(dir, "providers/wormgpt/models"), fetchModels: async () => catalog(catalogModels) };
    expect(await syncProvider(provider, { openIssues: false })).toMatchObject({ created: 0, updated: 0, deleted: 0, unchanged: 9 });
    const generated = (await generate(path.join(dir, "providers"))).wormgpt!.models;
    expect(generated["wormgpt-line-v8"]!.reasoning_options).toEqual([
      { type: "toggle" },
      { type: "effort", values: ["low", "high", "max"] },
    ]);
    expect(generated["wormgpt-line-v8"]!.cost).toEqual({ input: 2.45, output: 4.9 });
    // v3/v4 publish `passthrough` effort: a toggle and no enumerated ladder.
    expect(generated["wormgpt-line-v3"]!.reasoning_options).toEqual([{ type: "toggle" }]);
    expect(generated["wormgpt-vision"]!.cost).toBeUndefined();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
