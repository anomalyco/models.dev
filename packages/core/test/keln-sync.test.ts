import { expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { generate } from "../src/generate.js";
import { syncProvider, syncProviderMatrix } from "../src/sync/index.js";
import {
  exactInput,
  fetchKelnModels,
  keln,
  kelnBaseModel,
  kelnReasoningControls,
  KelnResponse,
  type KelnModel,
  type KelnTextModel,
} from "../src/sync/providers/keln.js";

function model(overrides: Partial<KelnModel> = {}): KelnTextModel {
  return {
    id: "deepseek-ai/deepseek-v4.1-flash",
    object: "model",
    context_length: 1_048_576,
    input_modalities: ["text", "image"],
    output_modalities: ["text"],
    pricing: { prompt: "0.0000003", completion: "0.0000012", input_cache_read: "0.000000036" },
    reasoning: { mandatory: false, supported_efforts: ["none", "low", "high", "max"], default_effort: "max" },
    ...overrides,
  } as KelnTextModel;
}

const context = { existing: () => undefined, authored: () => undefined };

test("Keln is registered for scheduled sync and fetches its public catalog without credentials", async () => {
  expect(syncProviderMatrix().include.some((entry) => entry.provider === keln.id)).toBe(true);
  let request: Request | undefined;
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    request = input instanceof Request ? new Request(input, init) : new Request(input.toString(), init);
    return Response.json({ object: "list", data: [model()] });
  }) as unknown as typeof fetch;
  await fetchKelnModels(fetcher);
  expect(request!.url).toBe("https://api.keln.ai/v1/models");
  expect(request!.headers.get("authorization")).toBeNull();

  const unavailable = (async () => new Response("Unavailable", { status: 503 })) as unknown as typeof fetch;
  expect(fetchKelnModels(unavailable)).rejects.toThrow("503");
});

test("empty, duplicate and malformed upstream inventories fail before any catalog writes", () => {
  expect(() => KelnResponse.parse({ object: "list", data: [] })).toThrow("empty catalog");
  expect(() => KelnResponse.parse({ object: "list", data: [model(), model()] })).toThrow("duplicate model IDs");
  expect(() => KelnResponse.parse({ object: "list", data: [model({ context_length: -1 })] })).toThrow();
  expect(() => KelnResponse.parse({ object: "list", data: [model({ pricing: { prompt: "-0.1", completion: "0" } })] }))
    .toThrow();
  expect(() => KelnResponse.parse({ object: "list", data: [model({ pricing: { prompt: "1e-7", completion: "0" } })] }))
    .toThrow();
});

test("rows whose output_modalities lack text never sync", () => {
  const decisions = model({ id: "cloudflare/clef", output_modalities: ["decisions"], reasoning: null });
  const rows = keln.parseModels({ object: "list", data: [model(), decisions] });
  expect(rows.map((row) => row.id)).toEqual([model().id]);
  // Speech rows list no context window; they're left out instead of failing the parse.
  const tts = model({ id: "google/gemini-3.8-flash-tts", output_modalities: ["audio"], context_length: undefined as never, reasoning: null });
  expect(keln.parseModels({ object: "list", data: [model(), tts] }).map((row) => row.id)).toEqual([model().id]);
  // A text row without one is malformed and fails, instead of being dropped and its file deleted.
  expect(() => keln.parseModels({ object: "list", data: [model({ context_length: undefined as never })] })).toThrow("without context_length");
  expect(() => KelnResponse.parse({ object: "list", data: [model({ output_modalities: [] })] })).toThrow();
});

test("Hugging Face organisations resolve to the metadata labs", () => {
  expect(kelnBaseModel("deepseek-ai/deepseek-v4.1-flash")).toBe("deepseek/deepseek-v4.1-flash");
  expect(kelnBaseModel("minimaxai/minimax-m3")).toBe("minimax/MiniMax-M3");
  expect(kelnBaseModel("zai-org/glm-5.3")).toBe("zhipuai/glm-5.3");
  expect(kelnBaseModel("qwen/qwen3.8-27b")).toBe("alibaba/qwen3.8-27b");
  expect(kelnBaseModel("amazon-fmr/ergo")).toBe("amazon/ergo-1.0");
  expect(kelnBaseModel("example/unknown-chat")).toBeUndefined();
});

test("reasoning options follow the published controls and are never invented", () => {
  // graded levels with an off switch: effort including "none", no separate toggle
  expect(kelnReasoningControls(model().reasoning)?.options)
    .toEqual([{ type: "effort", values: ["none", "low", "high", "max"] }]);
  // always on with levels: effort without "none"
  expect(kelnReasoningControls({ mandatory: true, supported_efforts: ["low", "high", "max"] })?.options)
    .toEqual([{ type: "effort", values: ["low", "high", "max"] }]);
  // on/off only: a toggle, and the header names the wire field
  const toggle = kelnReasoningControls({ mandatory: false });
  expect(toggle?.options).toEqual([{ type: "toggle" }]);
  expect(toggle?.header).toContain('reasoning_effort = "none"');
  expect(kelnReasoningControls({ mandatory: false, default_effort: "none" })?.header).toContain("off unless a level");
  // always on with no levels: no caller control
  expect(kelnReasoningControls({ mandatory: true })?.options).toEqual([]);
  // levels are written low to high whatever order the catalog lists them in
  expect(kelnReasoningControls({ mandatory: true, supported_efforts: ["max", "low", "high"] })?.options)
    .toEqual([{ type: "effort", values: ["low", "high", "max"] }]);
  // switchable without "none" among the levels: a toggle plus the levels
  const switchable = kelnReasoningControls({ mandatory: false, supported_efforts: ["high", "low"] });
  expect(switchable?.options).toEqual([{ type: "toggle" }, { type: "effort", values: ["low", "high"] }]);
  expect(switchable?.header).toContain('reasoning_effort = "none" turns thinking off');
  // "xhigh" is an alias of "max" on Keln, stated where the levels top out at max
  expect(kelnReasoningControls(model().reasoning)?.header).toContain("xhigh: accepted as an alias of max");
  expect(kelnReasoningControls({ mandatory: true, supported_efforts: ["low", "medium", "xhigh"] })?.header)
    .not.toContain("alias");
  // unknown or missing controls
  expect(kelnReasoningControls({ mandatory: false, supported_efforts: ["future-effort"] })).toBeUndefined();
  expect(kelnReasoningControls(null)).toBeUndefined();

  for (const source of [
    model({ id: "example/unknown-chat" }),
    model({ reasoning: null }),
    model({ reasoning: { mandatory: false, supported_efforts: ["future-effort"] } }),
    model({ input_modalities: ["image"] }),
  ]) {
    expect(keln.translateModel(source, context)).toBeUndefined();
    expect(keln.missingModelID(source)).toBe(source.id);
  }
});

test("prices convert exactly from per-token strings and only real overrides are written", () => {
  const translated = keln.translateModel(
    model({ id: "moonshotai/kimi-k2.7-code", context_length: 262_144, reasoning: { mandatory: true },
      pricing: { prompt: "0.00000095", completion: "0.000004", input_cache_read: "0.0000002375" } }),
    context,
  )!;
  expect(translated.model).toEqual({
    base_model: "moonshotai/kimi-k2.7-code",
    reasoning_options: [],
    cost: { input: 0.95, output: 4, cache_read: 0.2375 },
    modalities: { input: ["text", "image"] },
  });
  expect(translated.header).toContain("Always on");
});

test("input that differs from the lab takes the lab's exact MIME types and names the kinds it drops", () => {
  expect(exactInput(["text", "image"], ["text", "image/png", "image/jpeg", "video/mp4", "application/pdf"]))
    .toEqual(["text", "image/png", "image/jpeg"]);
  expect(exactInput(["text", "image"], ["text"])).toEqual(["text", "image"]);

  // Kimi K3's lab also takes video; Keln lists text and image only.
  const kimi = keln.translateModel(model({ id: "moonshotai/kimi-k3" }), context)!;
  const input = (kimi.v2Set?.["modalities.input"] ?? []) as string[];
  expect(input[0]).toBe("text");
  expect(input.length).toBeGreaterThan(1);
  expect(input.slice(1).every((item) => item.startsWith("image/"))).toBe(true);
  expect(kimi.header).toContain("takes no video on Keln");

  // Same kinds as the lab: nothing written, the lab's list is inherited.
  const same = keln.translateModel(model(), context)!;
  expect(same.v2Set).toBeUndefined();
  expect(same.header).not.toContain("# Input:");
});

test("a model note Keln states outside its catalog lands in the header", () => {
  const nemotron = keln.translateModel(model({
    id: "nvidia/nemotron-3-ultra-550b-a55b",
    input_modalities: ["text"],
    reasoning: { mandatory: false, supported_efforts: ["none", "medium", "high"], default_effort: "high" },
  }), context)!;
  expect(nemotron.header).toContain("Keln applies no thinking budget on this model");
});

function perMillionToPerToken(value: number): string {
  const [integer = "0", fraction = ""] = value.toFixed(12).replace(/\.?0+$/, "").split(".");
  const decimalPlaces = fraction.length + 6;
  const padded = `${integer}${fraction}`.padStart(decimalPlaces + 1, "0");
  return `${padded.slice(0, -decimalPlaces)}.${padded.slice(-decimalPlaces)}`.replace(/\.?0+$/, "") || "0";
}

test("amazon-fmr/ergo syncs to the authored Ergo file", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "models-dev-keln-ergo-"));
  const modelsDir = path.join(root, "providers/keln/models");
  await mkdir(modelsDir, { recursive: true });
  const authoredText = await Bun.file(
    path.join(import.meta.dirname, "../../../providers/keln/models/amazon-fmr/ergo.toml"),
  ).text();
  const authored = Bun.TOML.parse(authoredText) as {
    cost: { text: { input: { price: number; cache?: { read?: number } }; output: { price: number } } };
  };
  const cacheRead = authored.cost.text.input.cache?.read;
  const ergo = model({
    id: "amazon-fmr/ergo",
    input_modalities: ["text"],
    pricing: {
      prompt: perMillionToPerToken(authored.cost.text.input.price),
      completion: perMillionToPerToken(authored.cost.text.output.price),
      ...(cacheRead !== undefined && { input_cache_read: perMillionToPerToken(cacheRead) }),
    },
    reasoning: { mandatory: true },
  });
  const provider = { ...keln, modelsDir, fetchModels: async () => ({ object: "list", data: [ergo] }) };
  try {
    expect((await syncProvider(provider, { openIssues: false })).created).toBe(1);
    expect(await Bun.file(path.join(modelsDir, "amazon-fmr/ergo.toml")).text()).toBe(authoredText);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("discovery generates the provider, updates prices, keeps incomplete live rows and removes retired models", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "models-dev-keln-sync-"));
  const modelsDir = path.join(root, "providers/keln/models");
  await mkdir(modelsDir, { recursive: true });
  await mkdir(path.join(root, "models/deepseek"), { recursive: true });
  await copyFile(
    path.join(import.meta.dirname, "../../../models/deepseek/deepseek-v4.1-flash.toml"),
    path.join(root, "models/deepseek/deepseek-v4.1-flash.toml"),
  );
  await copyFile(path.join(import.meta.dirname, "../../../providers/keln/provider.toml"), path.join(root, "providers/keln/provider.toml"));
  let data = [model()];
  const provider = { ...keln, modelsDir, fetchModels: async () => ({ object: "list", data }) };
  const file = Bun.file(path.join(modelsDir, "deepseek-ai/deepseek-v4.1-flash.toml"));
  try {
    const first = await syncProvider(provider, { openIssues: false });
    expect(first.created).toBe(1);
    const authored = Bun.TOML.parse(await file.text()) as Record<string, unknown>;
    expect(authored.base_model).toBe("deepseek/deepseek-v4.1-flash");
    expect(authored.release_date).toBeUndefined();
    const generated = (await generate(path.join(root, "providers"))).keln!.models[model().id]!;
    expect(generated.limit.context).toBe(1_048_576);
    expect(generated.cost).toEqual({ input: 0.3, output: 1.2, cache_read: 0.036 });
    expect(generated.reasoning_options).toEqual([{ type: "effort", values: ["none", "low", "high", "max"] }]);
    const second = await syncProvider(provider, { openIssues: false });
    expect(second).toMatchObject({ created: 0, updated: 0, deleted: 0, unchanged: 1 });

    data = [model({ pricing: { prompt: "0.00000025", completion: "0.000001", input_cache_read: "0.00000003" } })];
    expect((await syncProvider(provider, { openIssues: false })).updated).toBe(1);
    const updated = Bun.TOML.parse(await file.text()) as Record<string, unknown>;
    expect(updated.cost).toEqual({ text: { input: { price: 0.25, cache: { read: 0.03 } }, output: { price: 1 } } });
    const previous = await file.text();

    data = [model({ reasoning: null })];
    expect((await syncProvider(provider, { openIssues: false })).deleted).toBe(0);
    expect(await file.text()).toBe(previous);
    data = [];
    expect(syncProvider(provider, { openIssues: false })).rejects.toThrow("empty catalog");
    expect(await file.text()).toBe(previous);

    data = [model({ id: "example/new-unresolved-route" })];
    expect((await syncProvider(provider, { openIssues: false })).deleted).toBe(1);
    expect(await file.exists()).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
