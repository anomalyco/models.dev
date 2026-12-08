import { createHash } from "node:crypto";
import path from "node:path";
import { describe, expect, test } from "bun:test";

import {
  buildCatalogIndexV2,
  buildProviderShardsV2,
  CatalogIndexV2,
  generateV2,
  OPT_IN_PROVIDERS,
  ProviderV2,
  providerView,
  type ModelV2,
} from "../src/index.js";

function fixtureModel(id: string, type: ModelV2["type"] = "chat", apis?: ModelV2["api"]): ModelV2 {
  const api: ModelV2["api"] = apis ?? {
    responses: { base_url: "https://api.example.com/v1", sdk: { aisdk: "@ai-sdk/openai" } },
    "chat-completions": { base_url: "https://api.example.com/v1", sdk: { aisdk: "@ai-sdk/openai" } },
  };
  return {
    id,
    type,
    name: id,
    description: `${id} description`,
    open_weights: false,
    release_date: "2026-01-01",
    last_updated: "2026-01-01",
    modalities: { input: ["text"], output: ["text"] },
    capabilities: {
      tools: { supported: true },
      system_updates: false,
      effort_updates: false,
      message_threads: false,
      reasoning: { supported: false },
    },
    api,
    recommended_api: Object.keys(api)[0] as ModelV2["recommended_api"],
  };
}

function fixtureProvider(id: string, models: Record<string, ModelV2>): ProviderV2 {
  return {
    id,
    name: id.toUpperCase(),
    doc: `https://docs.${id}.example`,
    env: [`${id.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_API_KEY`],
    models,
  };
}

describe("v2 provider shards", () => {
  test("produces deterministic bytes, hashes, and index metadata regardless of key insertion order", () => {
    const modelA = fixtureModel("alpha", "chat");
    const modelB = fixtureModel("beta", "image");

    const first = buildProviderShardsV2({
      "wafer.ai": fixtureProvider("wafer.ai", { beta: modelB, alpha: modelA }),
      acme: fixtureProvider("acme", { alpha: modelA }),
    });
    const second = buildProviderShardsV2({
      acme: fixtureProvider("acme", { alpha: modelA }),
      "wafer.ai": fixtureProvider("wafer.ai", { alpha: modelA, beta: modelB }),
    });

    expect(Object.keys(first)).toEqual(["acme", "wafer.ai"]);
    expect(first["wafer.ai"]!.json).toBe(second["wafer.ai"]!.json);
    expect(first["wafer.ai"]!.entry).toEqual(second["wafer.ai"]!.entry);

    const parsed = JSON.parse(first["wafer.ai"]!.json) as ProviderV2;
    expect(Object.keys(parsed.models)).toEqual(["alpha", "beta"]);
    // Model API key order defines the default API and must not be reordered.
    expect(Object.keys(parsed.models.alpha!.api)).toEqual(["responses", "chat-completions"]);

    const expectedHash = createHash("sha256")
      .update(first["wafer.ai"]!.json, "utf8")
      .digest("hex")
      .slice(0, 16);
    expect(first["wafer.ai"]!.entry).toEqual({
      id: "wafer.ai",
      name: "WAFER.AI",
      doc: "https://docs.wafer.ai.example",
      env: ["WAFER_AI_API_KEY"],
      hash: expectedHash,
      bytes: Buffer.byteLength(first["wafer.ai"]!.json, "utf8"),
      model_count: 2,
      types: ["chat", "image"],
    });
  });

  test("composes with providerView for opt-in index variants", () => {
    const shards = buildProviderShardsV2({
      openai: fixtureProvider("openai", { gpt: fixtureModel("gpt") }),
      "openai-codex": fixtureProvider("openai-codex", { codex: fixtureModel("codex") }),
      "openai-chatgpt": fixtureProvider("openai-chatgpt", { chatgpt: fixtureModel("chatgpt") }),
      "google-ai-plan": fixtureProvider("google-ai-plan", { gemini: fixtureModel("gemini") }),
    });

    const defaults = buildCatalogIndexV2(providerView(shards, []));
    expect(CatalogIndexV2.parse(defaults)).toEqual(defaults);
    expect(Object.keys(defaults.providers)).toEqual(["openai"]);

    const codex = buildCatalogIndexV2(providerView(shards, ["openai-codex"]));
    expect(Object.keys(codex.providers)).toEqual(["openai", "openai-codex"]);

    const google = buildCatalogIndexV2(providerView(shards, ["google-ai-plan"]));
    expect(Object.keys(google.providers)).toEqual(["google-ai-plan", "openai"]);

    const all = buildCatalogIndexV2(providerView(shards, OPT_IN_PROVIDERS));
    expect(Object.keys(all.providers)).toEqual(["google-ai-plan", "openai", "openai-chatgpt", "openai-codex"]);
  });

  test("validates shards and index built from the real catalog", async () => {
    const root = path.join(import.meta.dir, "..", "..", "..");
    const providers = await generateV2(path.join(root, "providers"));
    const shards = buildProviderShardsV2(providers);
    const defaultIndex = buildCatalogIndexV2(providerView(shards, []));
    const fullIndex = buildCatalogIndexV2(providerView(shards, OPT_IN_PROVIDERS));

    expect(CatalogIndexV2.parse(defaultIndex)).toEqual(defaultIndex);
    expect(CatalogIndexV2.parse(fullIndex)).toEqual(fullIndex);
    expect(Object.keys(fullIndex.providers).length).toBe(Object.keys(providers).length);
    for (const id of OPT_IN_PROVIDERS) {
      expect(defaultIndex.providers[id]).toBeUndefined();
      expect(fullIndex.providers[id]).toBeDefined();
    }

    for (const sampleID of ["anthropic", "openai", "opencode", "wafer.ai"]) {
      const shard = shards[sampleID]!;
      expect(shard).toBeDefined();
      const parsed = ProviderV2.parse(JSON.parse(shard.json));
      expect(parsed.id).toBe(sampleID);
      expect(Object.keys(parsed.models).length).toBe(shard.entry.model_count);
      expect(Buffer.byteLength(shard.json, "utf8")).toBe(shard.entry.bytes);
    }
  }, 30_000);
});
