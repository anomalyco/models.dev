import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { copyFile, mkdir, readdir } from "node:fs/promises";
import { syncProvider, syncProviderMatrix } from "../src/sync/index.js";
import { fetchKimchiModels, KimchiResponse, kimchi, toggleWirePath, type KimchiModel } from "../src/sync/providers/kimchi.js";

test("reasoning toggles own wire documentation and missing paths fail closed", () => {
  expect(toggleWirePath({ supported: true, toggle: true, toggle_wire: "reasoning_effort = none" })).toBe("reasoning_effort = none");
  expect(toggleWirePath({ supported: true, toggle: true, toggle_wire: "thinking.type = adaptive|disabled" })).toBe("thinking.type = adaptive|disabled");
  expect(() => toggleWirePath({ supported: true, toggle: true })).toThrow("wire-path");
  expect(() => toggleWirePath({ supported: true, toggle_wire: "reasoning_effort = none" })).toThrow("enabled");
});

function model(overrides: Partial<KimchiModel> = {}): KimchiModel {
  return KimchiResponse.parse({ modelPrices: [{
    model: "kimi-k3.1-pro",
    displayName: "Kimi K3.1 Pro",
    type: "chat",
    inputModalities: ["text", "image"],
    toolCallSupported: true,
    reasoningSupported: true,
    contextWindow: 1048576,
    maxOutputTokens: 131072,
    inputPriceUsd: "0.000002",
    outputPriceUsd: "0.00001",
    cachedInputPriceUsd: "0.0000002",
    status: "MODEL_STATUS_ACTIVE",
    sunsetTime: null,
    replacementModel: "",
    ...overrides,
  }] }).modelPrices[0]!;
}

test("Kimchi sync fetches public pricing with Accept JSON and supports number/string prices", async () => {
  expect(syncProviderMatrix().include.some((p) => p.provider === "kimchi")).toBe(true);
  let request: Request | undefined;
  const { modelPrices } = await Bun.file(path.join(import.meta.dir, "fixtures/kimchi-catalog.json")).json() as { modelPrices: KimchiModel[] };
  const fetcher = async (input: string | URL | Request, init?: RequestInit) => {
    request = new Request(input instanceof Request ? input.url : input.toString(), init);
    return Response.json({ modelPrices: modelPrices.map((m) => ({ ...m, inputPriceUsd: 0.000002 })) });
  };
  const parsed = await fetchKimchiModels(fetcher as typeof fetch);
  expect(request!.headers.get("accept")).toBe("application/json");
  expect(request!.headers.get("authorization")).toBeNull();
  expect(parsed.modelPrices[0]!.inputPriceUsd).toBe(0.000002);
});

test("served prices have exact per-million token values", () => {
  const result = kimchi.translateModel(model(), { existing: () => undefined, authored: () => undefined });
  expect(result && "v2" in result ? result.v2.cost : undefined).toEqual({
    text: {
      input: { price: 2, cache: { read: 0.2 } },
      output: { price: 10 },
    },
  });
});

test("truncated and duplicate catalog responses fail instead of deleting models", async () => {
  expect(() => KimchiResponse.parse({ modelPrices: [] })).toThrow();
  expect(() => KimchiResponse.parse({ modelPrices: [model(), model()] })).toThrow("duplicate model IDs");
  expect(() => KimchiResponse.parse({ modelPrices: [{ ...model(), inputPriceUsd: -1 }] })).toThrow();
  await expect(fetchKimchiModels(async () => Response.json({ modelPrices: [model()] }))).rejects.toThrow("undersized catalog");
});

test("source does not erase authored protocol/status details or exceed lab limits", () => {
  const result = kimchi.translateModel(model({ model: "gemma-4-31b" }), {
    existing: () => undefined,
    authored: () => undefined,
    v2: () => ({
      schema: 2,
      status: "deprecated",
      limit: { input: 245760 },
      cost: { multipliers: [{ match: "provider", multiplier: 0.5 }] },
      api: { "chat-completions": { headers: { "X-Test": "kept" }, compatibility: { custom: true } } },
    }),
  });
  if (!result || !("v2" in result)) throw new Error("missing result");
  expect(result.v2.status).toBe("deprecated");
  expect(result.v2.limit).toEqual({ input: 245760 });
  expect(result.v2.capabilities.reasoning).toEqual({ supported: true, toggle: true });
  expect(result.v2.cost.multipliers).toBeDefined();
  expect(result.v2.api["chat-completions"].headers["X-Test"]).toBe("kept");
  expect(result.v2.api["chat-completions"].compatibility.custom).toBe(true);
  expect(() => kimchi.translateModel(model({ model: "unknown", reasoningSupported: true }), { existing: () => undefined, authored: () => undefined })).not.toThrow();
});

test("withdrawn feed cache prices remove implicit caching, not authored explicit details", () => {
  const v2 = () => ({
    schema: 2,
    capabilities: { cache: { implicit: true } },
    cost: { text: { input: { price: 1, cache: { read: 0.1 } } } },
  });
  for (const row of [model(), model({ cachedInputPriceUsd: undefined })]) {
    const cacheCost = row.cachedInputPriceUsd === undefined ? 1 : 0.2;
    const result = kimchi.translateModel(row, { existing: () => undefined, authored: () => undefined, v2 });
    if (!result || !("v2" in result)) throw new Error("missing result");
    expect(result.v2.capabilities.cache).toEqual(row.cachedInputPriceUsd === undefined ? undefined : { implicit: true });
    expect(result.v2.cost.text.input.price).toBe(2);
    expect(result.v2.cost.text.input.cache).toEqual(row.cachedInputPriceUsd === undefined ? undefined : { read: cacheCost });
  }
});

test("cache sync keeps authored implicit detail and preserves explicit when prices withdraw", () => {
  const contexts = [{ implicit: { ttl: ["5m"] } }, { explicit: true }, undefined!] as any[];
  for (const original of contexts) {
    const result = kimchi.translateModel(model({ cachedInputPriceUsd: undefined }), {
      existing: () => undefined,
      authored: () => undefined,
      v2: () => ({ schema: 2, capabilities: { cache: original } }),
    });
    if (!result || !("v2" in result)) throw new Error("missing result");
    expect(result.v2.capabilities.cache).toEqual(original?.explicit ? { explicit: true } : undefined);
  }
  const retained = kimchi.translateModel(model(), {
    existing: () => undefined,
    authored: () => undefined,
    v2: () => ({ schema: 2, capabilities: { cache: { implicit: { ttl: ["5m"] } } } }),
  });
  if (!retained || !("v2" in retained)) throw new Error("missing result");
  expect(retained.v2.capabilities.cache).toEqual({ implicit: { ttl: ["5m"] } });
});

test("inherited lab output cannot exceed a reduced host context", () => {
  const result = kimchi.translateModel(model({ contextWindow: 262144 }), {
    existing: () => undefined,
    authored: () => undefined,
  });
  if (!result || !("v2" in result)) throw new Error("missing result");
  expect(result.v2.limit).toEqual({ context: 262144, output: 131072 });
});

test("live-style Kimchi fixture produces all twelve entries and an idempotent second sync", async () => {
  const { modelPrices } = KimchiResponse.parse(await Bun.file(path.join(import.meta.dir, "fixtures/kimchi-catalog.json")).json());
  const root = await mkdtemp(path.join(tmpdir(), "kimchi-sync-"));
  try {
    await mkdir(path.join(root, "providers/kimchi/models"), { recursive: true });
    await copyFile("providers/kimchi/provider.toml", path.join(root, "providers/kimchi/provider.toml"));
    for (const lab of ["amazon", "deepseek", "google", "zhipuai", "moonshotai", "minimax", "meta"]) {
      await mkdir(path.join(root, "models", lab), { recursive: true });
      for (const file of await readdir(path.join("models", lab))) {
        if (["deepseek-v4-flash-0731.toml", "deepseek-v4.1-flash.toml", "deepseek-v4.1-flash-1017.toml", "ergo-1.0.toml", "gemma-4-31b-it.toml", "glm-5.3.toml", "glm-5.3-flash.toml", "kimi-k3.toml", "kimi-k3.1-pro.toml", "MiniMax-M3.toml", "MiniMax-M3.1-Flash.toml", "muse-spark-open.toml"].includes(file)) {
          await copyFile(path.join("models", lab, file), path.join(root, "models", lab, file));
        }
      }
    }
    const provider = { ...kimchi, skipCreates: false, modelsDir: path.join(root, "providers/kimchi/models"), fetchModels: async () => ({ modelPrices }) };
    const result = await syncProvider(provider, { openIssues: false, dir: root });
    expect(result.created).toBe(12);
    expect((await syncProvider(provider, { openIssues: false, dir: root })).unchanged).toBe(12);
    const content = await Bun.file(path.join(root, "providers/kimchi/models/kimi-k3.1-pro.toml")).text();
    expect(content).toContain('base_model = "moonshotai/kimi-k3.1-pro"');
    expect(content).toContain("image/png");
    expect(content).not.toContain("video");
    expect(content).toContain("price = 2");
    expect(content).not.toContain("0.19999999999999998");
    const ergo = await Bun.file(path.join(root, "providers/kimchi/models/ergo-1.0.toml")).text();
    expect(ergo).toContain('base_model = "amazon/ergo-1.0"');
    expect(ergo).toContain('effort = ["low", "medium", "high", "xhigh", "max"]');
    expect(ergo).toContain("# Model-specific controls: Ergo's native levels");
    expect(ergo).not.toContain("verified 2026-11-25");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("deprecated rows carry the feed's deprecation and shutdown dates in the header", () => {
  const result = kimchi.translateModel(model({
    model: "kimi-k3",
    status: "MODEL_STATUS_DEPRECATED",
    deprecatedTime: "2026-11-17T14:00:00Z",
    sunsetTime: "2026-12-17T14:00:00Z",
    replacementModel: "kimi-k3.1-pro",
  }), { existing: () => undefined, authored: () => undefined });
  if (!result || !("v2" in result)) throw new Error("missing result");
  expect(result.v2.status).toBe("deprecated");
  expect(result.header).toContain(
    "# Status: deprecated in the feed above (deprecated 2026-11-17 14:00 UTC; shutdown 2026-12-17 14:00 UTC; replacement kimi-k3.1-pro).",
  );
  const active = kimchi.translateModel(model(), { existing: () => undefined, authored: () => undefined });
  expect(active && "header" in active ? active.header : "").not.toContain("Status:");
});

test("top_k = false is set for DeepSeek and GLM with a source, other rows inherit their lab", () => {
  for (const [id, docs] of [["glm-5.3", "https://docs.z.ai/api-reference/llm/chat-completion"], ["deepseek-v4-flash-0731", "https://api-docs.deepseek.com/api/create-chat-completion"]]) {
    const result = kimchi.translateModel(model({ model: id, inputModalities: ["text"] }), { existing: () => undefined, authored: () => undefined });
    if (!result || !("v2" in result)) throw new Error("missing result");
    expect(result.v2.capabilities.top_k).toBe(false);
    expect(result.header).toContain(docs);
  }
  const kimi = kimchi.translateModel(model(), {
    existing: () => undefined,
    authored: () => undefined,
    v2: () => ({ schema: 2, capabilities: { top_k: true } }),
  });
  if (!kimi || !("v2" in kimi)) throw new Error("missing result");
  expect("top_k" in kimi.v2.capabilities).toBe(false);
  expect(kimi.header).not.toContain("top_k");
});

test("DeepSeek V4.1 Flash 1214 maps to its lab file with the 1017 controls and a sourced header", () => {
  const result = kimchi.translateModel(model({ model: "deepseek-v4.1-flash-1214", displayName: "DeepSeek-V4.1-Flash-1214" }), { existing: () => undefined, authored: () => undefined });
  if (!result || !("v2" in result)) throw new Error("missing result");
  expect(result.v2.base_model).toBe("deepseek/deepseek-v4.1-flash-1214");
  expect(result.v2.capabilities.reasoning).toEqual({ supported: true, effort: ["none", "low", "high", "max"] });
  expect(result.header).toContain("same as this host's deepseek-v4.1-flash-1017");
  expect(result.header).not.toContain("verified 2026-11-25");
});
