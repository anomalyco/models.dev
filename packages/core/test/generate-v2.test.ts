import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  CacheSupportV2,
  DurationStringV2,
  generateV2,
  ProviderV2,
  toModelV2,
} from "../src/index.js";
import type { Model, Provider } from "../src/index.js";

describe("v2 catalog generation", () => {
  test("translates v1 model fields into v2 shape", () => {
    const provider: Provider = {
      id: "openai",
      name: "OpenAI",
      doc: "https://platform.openai.com/docs/models",
      env: ["OPENAI_API_KEY"],
      npm: "@ai-sdk/openai",
      models: {},
    };

    const model: Model = {
      id: "gpt-5.6-sol",
      canonical_model_id: "openai/gpt-5.6-sol",
      name: "GPT-5.6 Sol",
      description: "Frontier GPT model",
      family: "gpt",
      attachment: true,
      reasoning: true,
      reasoning_options: [
        { type: "toggle" },
        { type: "effort", values: [null, "low", "medium", "high"] },
        { type: "budget_tokens", min: 1024, max: 32000 },
      ],
      tool_call: true,
      structured_output: true,
      temperature: true,
      knowledge: "2025-12",
      release_date: "2026-06-01",
      last_updated: "2026-06-01",
      modalities: {
        input: ["text", "image", "pdf"],
        output: ["text"],
      },
      open_weights: false,
      limit: {
        context: 1050000,
        input: 922000,
        output: 128000,
      },
      cost: {
        input: 4,
        output: 20,
        cache_read: 0.4,
        cache_write: 5,
        context_over_200k: {
          input: 8,
          output: 30,
        },
        tiers: [
          {
            tier: { type: "context", size: 272000 },
            input: 8,
            output: 30,
          },
        ],
      },
      experimental: {
        modes: {
          fast: {
            cost: { input: 8, output: 40 },
            provider: {
              body: { service_tier: "priority" },
              headers: { "x-tier": "fast" },
            },
          },
        },
      },
    };

    const translated = toModelV2(model, provider);

    expect(translated.id).toBe("gpt-5.6-sol");
    expect(translated.canonical_id).toBe("openai/gpt-5.6-sol");
    expect(translated.type).toBe("chat");
    expect(translated.modalities).toEqual({
      input: ["text", "image", "application/pdf"],
      output: ["text"],
    });
    expect(translated.capabilities).toEqual({
      tools: { supported: true },
      reasoning: {
        supported: true,
        toggle: true,
        effort: ["default", "low", "medium", "high"],
        budget: { min: 1024, max: 32000 },
      },
      structured_output: true,
      temperature: true,
      system_updates: false,
      effort_updates: false,
    });
    expect(translated.api).toEqual({
      responses: {
        base_url: "https://api.openai.com/v1",
        sdk: { aisdk: "@ai-sdk/openai" },
        capabilities: { tools: { updates: [], async: false } },
      },
    });
    expect(translated.recommended_api).toBe("responses");
    expect(translated.cost).toEqual({
      text: {
        input: {
          price: 4,
          cache: { read: 0.4, write: 5 },
          overrides: [{ when: { context: { gt: 272000 } }, price: 8 }],
        },
        output: {
          price: 20,
          overrides: [{ when: { context: { gt: 272000 } }, price: 30 }],
        },
      },
    });
    expect(translated.experimental).toEqual({
      modes: {
        fast: {
          cost: { text: { input: { price: 8 }, output: { price: 40 } } },
          body: { service_tier: "priority" },
          headers: { "x-tier": "fast" },
        },
      },
    });
  });

  test("generates entire v2 catalog from TOMLs into valid ProviderV2 entries", async () => {
    const providersDir = path.join(import.meta.dir, "..", "..", "..", "providers");
    const providersV2 = await generateV2(providersDir);

    expect(Object.keys(providersV2).length).toBeGreaterThan(0);
    expect(providersV2["snowflake-cortex"]?.models["claude-sonnet-5"]?.limit).toMatchObject({
      output: 64_000,
      request_bytes: 20_971_520,
      image: { max_per_request: 20 },
    });
    expect(providersV2["azure-cognitive-services"]).toBeUndefined();
    expect(providersV2["google-vertex-anthropic"]).toBeUndefined();
    // deprecation_date authored on the provider file is published on the resolved v2 model.
    expect(providersV2.mistral?.models["codestral-2508"]?.deprecation_date).toBe("2026-12-31");
    expect(providersV2.mistral?.models["mistral-medium-2604"]?.deprecation_date).toBe("2027-04-30");
    expect(providersV2.mistral?.models["voxtral-mini-latest"]?.deprecation_date).toBe("2027-04-30");
    expect(providersV2.mistral?.models["voxtral-mini-tts-latest"]?.deprecation_date).toBe("2027-04-30");
    expect(providersV2.mistral?.models["mistral-large-4"]?.deprecation_date).toBeUndefined();
    expect(providersV2.opencode?.models["jev-1.13"]?.api).toEqual({
      systemone: {
        base_url: "https://opencode.ai/inference/systemone/v1",
        sdk: {
          aisdk: "@ai-sdk/typesafe-ai",
          opencodeai: "@opencode/ai/providers/opencode/decisions",
        },
      },
    });
    expect(providersV2.openrouter?.models["typesafe/jev-1.13"]).toMatchObject({
      type: "decision",
      api: {
        systemone: {
          base_url: "https://openrouter.ai/api/v1",
          sdk: { opencodeai: "@opencode/ai/providers/openrouter/decisions" },
        },
      },
    });
    expect(providersV2["cloudflare-workers-ai"]?.models["@cf/cloudflare/clairic"]?.type).toBe("extraction");
    const graded = ["low", "medium", "high", "xhigh", "max"];
    for (const provider of ["openai", "azure"]) {
      const astra = providersV2[provider]?.models["gpt-6.3-astra"];
      expect(astra?.capabilities.reasoning).toMatchObject({ effort: graded });
      expect(astra?.api.responses?.capabilities?.reasoning).toMatchObject({ effort: [...graded, "disabled"] });
      expect(astra?.api["chat-completions"]?.capabilities?.reasoning).toMatchObject({ effort: graded.slice(0, -1) });
    }

    // Without its own recommended_api, a model recommends its first API.
    expect(providersV2.openai?.models["gpt-5.5"]?.recommended_api).toBe("responses");
    // An explicit one wins, and the table order (the default) is unchanged.
    const gemini = providersV2.google?.models["gemini-3.8-flash"];
    expect(gemini?.recommended_api).toBe("interactions");
    expect(Object.keys(gemini?.api ?? {})).toEqual(["generate-content", "chat-completions", "interactions"]);
    expect(
      providersV2["google-vertex"]?.models["gemini-3.8-flash"]?.api[
        "generate-content"
      ]?.base_url,
    ).toBe(
      "https://${GOOGLE_VERTEX_ENDPOINT}/v1beta1/projects/${GOOGLE_VERTEX_PROJECT}/locations/${GOOGLE_VERTEX_LOCATION}/publishers/google",
    );
    expect(
      providersV2["google-vertex"]?.models["claude-haiku-5-5@default"]?.api
        .messages?.base_url,
    ).toBe(
      "https://${GOOGLE_VERTEX_ENDPOINT}/v1/projects/${GOOGLE_VERTEX_PROJECT}/locations/${GOOGLE_VERTEX_LOCATION}/publishers/anthropic/models",
    );
    // @aihubmix/ai-sdk-provider appends /v1 itself; the openai-compatible image tables need it in the base URL.
    expect(providersV2.aihubmix?.models["gpt-5.5"]?.api["chat-completions"]?.base_url).toBe("https://aihubmix.com");
    expect(providersV2.aihubmix?.models["gpt-image-2"]?.api.images).toEqual({
      base_url: "https://aihubmix.com/v1",
      sdk: {
        aisdk: "@ai-sdk/openai-compatible",
        opencodeai: "@opencode/ai/providers/openai-compatible/images",
      },
    });
  }, 15_000);

  test("validates cache capabilities and duration strings", () => {
    expect(DurationStringV2.safeParse("5m").success).toBe(true);
    expect(DurationStringV2.safeParse("30m").success).toBe(true);
    expect(DurationStringV2.safeParse("1h").success).toBe(true);
    expect(DurationStringV2.safeParse("24h").success).toBe(true);
    expect(DurationStringV2.safeParse("500ms").success).toBe(true);
    expect(DurationStringV2.safeParse("5min").success).toBe(false);

    expect(
      CacheSupportV2.safeParse({
        implicit: { ttl: ["30m"], min_tokens: 1024 },
        explicit: {
          ttl: ["5m", "1h"],
          max_breakpoints: 4,
          targets: ["tools", "system", "messages"],
          min_tokens: 4096,
        },
      }).success,
    ).toBe(true);

    expect(CacheSupportV2.safeParse({ implicit: true }).success).toBe(true);
    expect(CacheSupportV2.safeParse(false).success).toBe(true);
    expect(CacheSupportV2.safeParse(true).success).toBe(false);
    expect(CacheSupportV2.safeParse({}).success).toBe(false);
    expect(CacheSupportV2.safeParse({ implicit: true, explicit: false }).success).toBe(false);
    expect(CacheSupportV2.safeParse({ supported: true, implicit: true }).success).toBe(false);
  });

  test("propagates top-level system_updates and effort_updates to every API entry without leaking or emitting false", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "models-dev-api-updates-"));
    const write = async (rel: string, content: string) => {
      const target = path.join(root, rel);
      await mkdir(path.dirname(target), { recursive: true });
      await Bun.write(target, content);
    };
    const modelToml = (caps: string, apis = "") => `schema = 2
name = "Test Model"
description = "Test"
open_weights = false
release_date = "2026-01-01"
last_updated = "2026-01-01"

[modalities]
input = ["text"]
output = ["text"]

[capabilities]
tools = { supported = true }
reasoning = { supported = true, effort = ["low", "high"] }
${caps}
[limit]
context = 128000
output = 8192
${apis}`;

    try {
      await write(
        "providers/test/provider.toml",
        `name = "Test"
npm = "@ai-sdk/openai-compatible"
env = ["TEST_API_KEY"]
api = "https://api.example.com/v1"
doc = "https://example.com/docs"
`,
      );
      // 1a. Top-level flags on explicit [api.*] tables (and API-level explicit override preserved).
      await write(
        "providers/test/models/explicit-apis.toml",
        modelToml(
          `system_updates = true
effort_updates = true
`,
          `
[api.messages]
base_url = "https://api.example.com/anthropic/v1"
sdk = { aisdk = "@ai-sdk/anthropic" }

[api.responses]

[api.chat-completions]
capabilities = { effort_updates = false }
`,
        ),
      );
      // 1b. Top-level flags on a synthesized default API (no [api.*] tables).
      await write(
        "providers/test/models/default-api.toml",
        modelToml(`system_updates = true
effort_updates = true
`),
      );
      // 2. API-level flags on one API do not leak onto sibling APIs (and top-level stays false).
      await write(
        "providers/test/models/api-only.toml",
        modelToml(
          "",
          `
[api.messages]
capabilities = { system_updates = true, effort_updates = true }

[api.chat-completions]
`,
        ),
      );
      // 3. Omitted top-level flags (false) do not emit false on api.<protocol>.capabilities.
      await write("providers/test/models/default-false.toml", modelToml(""));

      const models = (await generateV2(path.join(root, "providers"))).test?.models;

      expect(models?.["explicit-apis"]?.api.messages?.capabilities).toEqual({
        tools: { updates: [], async: false },
        system_updates: true,
        effort_updates: true,
      });
      expect(models?.["explicit-apis"]?.api.responses?.capabilities).toEqual({
        tools: { updates: [], async: false },
        system_updates: true,
        effort_updates: true,
      });
      expect(models?.["explicit-apis"]?.api["chat-completions"]?.capabilities).toEqual({
        tools: { updates: [], async: false },
        system_updates: true,
        effort_updates: false,
      });

      expect(models?.["default-api"]?.api["chat-completions"]?.capabilities).toEqual({
        tools: { updates: [], async: false },
        system_updates: true,
        effort_updates: true,
      });

      expect(models?.["api-only"]?.capabilities.system_updates).toBe(false);
      expect(models?.["api-only"]?.capabilities.effort_updates).toBe(false);
      expect(models?.["api-only"]?.api.messages?.capabilities).toEqual({
        tools: { updates: [], async: false },
        system_updates: true,
        effort_updates: true,
      });
      expect(models?.["api-only"]?.api["chat-completions"]?.capabilities).toEqual({
        tools: { updates: [], async: false },
      });

      expect(models?.["default-false"]?.capabilities.system_updates).toBe(false);
      expect(models?.["default-false"]?.capabilities.effort_updates).toBe(false);
      expect(models?.["default-false"]?.api["chat-completions"]?.capabilities).toEqual({
        tools: { updates: [], async: false },
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
