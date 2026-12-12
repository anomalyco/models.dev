import { afterEach, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { syncProvider, type ExistingModel } from "../src/sync/index.js";
import { buildParanineModel, fetchParanineModels, isTextModel, MIN_TEXT_ROUTES, paranine, type ParanineModel } from "../src/sync/providers/paranine.js";

function context(entries: Record<string, ExistingModel>) {
  return { existing: (id: string) => entries[id], authored: (id: string) => entries[id] };
}

function route(overrides: Partial<ParanineModel> = {}): ParanineModel {
  return {
    id: "paranine/qwen-3.8-27b",
    type: "chat",
    status: "live",
    pool: ["pk"],
    context_window: 1_048_576,
    max_output_tokens: 262_144,
    pricing: { currency: "USD", unit: "token", input_per_million: "3.240000", output_per_million: "16.200000", cached_input_per_million: "0.324000" },
    ...overrides,
  };
}

// A full-size list: the fixture route plus enough other Open chat routes to clear the truncation floor.
function catalog(...extra: ParanineModel[]): ParanineModel[] {
  const others = Array.from({ length: MIN_TEXT_ROUTES - 1 }, (_, i) => route({ id: `paranine/other-${i}` }));
  return [route(), ...others, ...extra];
}

function authored(overrides: Record<string, unknown> = {}): ExistingModel {
  return {
    name: "Qwen3.8 27B",
    reasoning: true,
    reasoning_options: [{ type: "effort", values: ["low", "high", "max"] }],
    tool_call: true,
    open_weights: true,
    cost: { input: 1, output: 1, cache_read: 0.1 },
    limit: { context: 1_048_576, output: 131_072 },
    modalities: { input: ["text", "image"], output: ["text"] },
    ...overrides,
  } as ExistingModel;
}

test("takes prices, cache rate and limits from the list, keeping authored reasoning", () => {
  expect(buildParanineModel(route(), authored())).toMatchObject({
    reasoning_options: [{ type: "effort", values: ["low", "high", "max"] }],
    cost: { input: 3.24, output: 16.2, cache_read: 0.324 },
    limit: { context: 1_048_576, output: 262_144 },
  });
});

test("drops the cache price when the list has none, and caps output at the context window", () => {
  const built = buildParanineModel(route({ context_window: 202_000, max_output_tokens: 262_144, pricing: { currency: "USD", unit: "token", input_per_million: "0.1", output_per_million: "0.5", cached_input_per_million: null } }), authored());
  expect(built.cost).toMatchObject({ input: 0.1, output: 0.5, cache_read: undefined });
  expect(built.limit).toMatchObject({ context: 202_000, output: 202_000 });
});

test("only syncs token-priced text routes that already have a file", () => {
  const existing = context({ "paranine/qwen-3.8-27b": authored() });
  expect(paranine.translateModel(route(), existing)?.id).toBe("paranine/qwen-3.8-27b");
  expect(paranine.translateModel(route({ id: "paranine/New-Model" }), existing)).toBeUndefined();
  const speech = route({ id: "paranine/kokoro", type: "speech", pricing: { currency: "USD", unit: "character", input_per_million: "1.2" } });
  expect(isTextModel(speech)).toBe(false);
  expect(paranine.translateModel(speech, existing)).toBeUndefined();
});

test("treats a max_output_tokens equal to the context window as no output cap", () => {
  const echo = route({ context_window: 262_144, max_output_tokens: 262_144 });
  expect(buildParanineModel(echo, authored({ limit: { context: 262_144, output: 65_536 } })).limit).toMatchObject({ context: 262_144, output: 65_536 });
  expect(buildParanineModel(echo, authored({ limit: { context: 262_144, output: 300_000 } })).limit).toMatchObject({ output: 262_144 });
  expect(buildParanineModel(route({ context_window: 262_144, max_output_tokens: 32_768 }), authored({ limit: { context: 262_144, output: 65_536 } })).limit).toMatchObject({ output: 32_768 });
});

test("refuses an empty or truncated list", () => {
  expect(() => paranine.parseModels({ data: [] })).toThrow("looks truncated");
  expect(() => paranine.parseModels({ data: catalog().slice(1) })).toThrow(`only ${MIN_TEXT_ROUTES - 1} chat/OCR routes`);
  const speech = route({ id: "paranine/voice-1", type: "speech", pricing: { currency: "USD", unit: "character", input_per_million: "15.000000" } });
  expect(() => paranine.parseModels({ data: [...catalog().slice(1), speech] })).toThrow("looks truncated");
  expect(paranine.parseModels({ data: catalog() })).toHaveLength(MIN_TEXT_ROUTES);
});

test("syncs a list of Open routes, and warns when the key also sees partner (Request-access) routes", () => {
  expect(paranine.sourceNotices([route()])).toEqual([]);
  const notices = paranine.sourceNotices([route(), route({ id: "paranine/GLM-5.3", pool: null })]);
  expect(notices).toHaveLength(1);
  expect(notices[0]).toContain("`paranine/GLM-5.3`");
  expect(notices[0]).toContain("no Request-access grants");
});

test("keeps files for non-text routes the sync doesn't own", () => {
  const speech = route({ id: "paranine/voice-1", type: "tts", pricing: { currency: "USD", unit: "character", input_per_million: "15.000000" } });
  expect(paranine.missingModelID(speech)).toBe("paranine/voice-1");
  expect(paranine.sourceID(speech)).toBeUndefined();
  expect(paranine.missingModelID(route())).toBeUndefined();
  expect(paranine.missingModelID(route({ id: "other/voice-1", type: "tts" }))).toBeUndefined();
});

test("needs P9_API_KEY and sends it as a bearer token", async () => {
  const saved = process.env.P9_API_KEY;
  try {
    delete process.env.P9_API_KEY;
    await expect(fetchParanineModels()).rejects.toThrow("P9_API_KEY is required");
    process.env.P9_API_KEY = "test-key";
    let auth = null as string | null;
    const fetcher = (async (_url: string, init?: RequestInit) => {
      auth = new Headers(init?.headers).get("Authorization");
      return new Response(JSON.stringify({ data: [route()] }));
    }) as unknown as typeof fetch;
    expect((await fetchParanineModels(fetcher)).data[0]?.id).toBe("paranine/qwen-3.8-27b");
    expect(auth).toBe("Bearer test-key");
  } finally {
    if (saved === undefined) delete process.env.P9_API_KEY;
    else process.env.P9_API_KEY = saved;
  }
});

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

test("runner is a no-op on an unchanged list, keeps MIME modalities on a price update, and removes delisted routes", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "paranine-sync-test-"));
  roots.push(root);
  const modelsDir = path.join(root, "providers/paranine/models");
  await mkdir(path.join(modelsDir, "paranine"), { recursive: true });
  await Bun.write(path.join(root, "providers/paranine/provider.toml"), await Bun.file("providers/paranine/provider.toml").text());
  const qwen = await Bun.file("providers/paranine/models/paranine/qwen-3.8-27b.toml").text();
  const lab = Bun.TOML.parse(qwen) as { base_model: string };
  await Bun.write(path.join(root, "models", `${lab.base_model}.toml`), await Bun.file(`models/${lab.base_model}.toml`).text());
  const qwenFile = path.join(modelsDir, "paranine/qwen-3.8-27b.toml");
  const voiceFile = path.join(modelsDir, "paranine/voice-1.toml");
  await Bun.write(qwenFile, qwen);
  await Bun.write(voiceFile, qwen);
  // The route as /v1/models listed it on 2026-12-09, so the committed file is already in sync with it.
  const live = route({
    context_window: 131_072,
    max_output_tokens: 131_072,
    pricing: { currency: "USD", unit: "token", input_per_million: "0.287253", output_per_million: "2.333932", cached_input_per_million: null },
  });
  const others = Array.from({ length: MIN_TEXT_ROUTES - 1 }, (_, i) => route({ id: `paranine/other-${i}` }));
  const speech = route({ id: "paranine/voice-1", type: "speech", pricing: { currency: "USD", unit: "character", input_per_million: "15.000000" } });
  const sync = (data: ParanineModel[]) => syncProvider({ ...paranine, modelsDir, fetchModels: async () => ({ data }) }, { openIssues: false });

  expect(await sync([live, ...others, speech])).toMatchObject({ created: 0, updated: 0, deleted: 0 });
  expect(await Bun.file(qwenFile).text()).toBe(qwen);
  expect(await Bun.file(voiceFile).text()).toBe(qwen);

  const repriced = { ...live, pricing: { ...live.pricing, output_per_million: "2.5" } };
  expect(await sync([repriced, ...others, speech])).toMatchObject({ created: 0, updated: 1, deleted: 0 });
  const updated = await Bun.file(qwenFile).text();
  expect(updated).toBe(qwen.replace("[cost.text.output]\nprice = 2.333932", "[cost.text.output]\nprice = 2.5"));
  expect(updated).toContain('input = ["text", "image/bmp", "image/jpeg", "image/png", "image/tiff", "image/webp", "image/heic"]');
  expect(await sync([repriced, ...others, speech])).toMatchObject({ created: 0, updated: 0, deleted: 0 });

  expect(await sync([repriced, ...others])).toMatchObject({ created: 0, deleted: 1 });
  expect(await Bun.file(voiceFile).exists()).toBe(false);
  expect(await Bun.file(qwenFile).text()).toBe(updated);
});
