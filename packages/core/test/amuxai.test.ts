import { describe, expect, test } from "bun:test";

import { MissingReasoningOptionsError } from "../src/sync/missing-reasoning-options.js";
import {
  amuxai,
  amuxReasoning,
  buildAmuxModel,
  resolveAmuxBaseModel,
  type AmuxModel,
} from "../src/sync/providers/amuxai.js";

const ALL_CHAT_PROTOCOLS = ["openai_chat", "openai_responses", "anthropic_messages", "gemini_generate"];

const tokenQuote = (value: number, tiers?: Array<{ value: number; variant: Record<string, unknown> }>) => ({
  value: String(value / 1_000_000),
  unit: "token",
  currency: "USD",
  ...(tiers ? { tiers: tiers.map((t) => ({ value: String(t.value / 1_000_000), variant: t.variant })) } : {}),
});

const requestQuote = (valuePerThousand: number, feature = "web_search", tiers?: Array<{ valuePerThousand: number; variant: Record<string, unknown> }>) => ({
  value: String(valuePerThousand / 1_000),
  unit: "request",
  currency: "USD",
  variant: { feature },
  ...(tiers ? { tiers: tiers.map((t) => ({ value: String(t.valuePerThousand / 1_000), variant: t.variant })) } : {}),
});

function offer(options: {
  slug?: string;
  protocols?: string[];
  context_length?: number | null;
  max_output?: number | null;
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  pricing?: Record<string, unknown>;
} = {}) {
  const pricing = options.pricing ?? {
    input_text: tokenQuote(options.input ?? 1),
    output_text: tokenQuote(options.output ?? 4),
    ...(options.cacheRead !== undefined ? { cache_read: tokenQuote(options.cacheRead) } : {}),
    ...(options.cacheWrite !== undefined ? { cache_write: tokenQuote(options.cacheWrite) } : {}),
  };
  return {
    slug: options.slug ?? "official",
    protocols: options.protocols ?? ALL_CHAT_PROTOCOLS,
    context_length: options.context_length ?? 1_000_000,
    max_output: options.max_output ?? 128_000,
    pricing,
  };
}

function model(
  canonical_id: string,
  overrides: Partial<AmuxModel> = {},
): AmuxModel {
  return {
    id: canonical_id.split("/").slice(1).join("/"),
    canonical_id,
    model_type: "chat",
    status: "active",
    context_length: 1_000_000,
    max_output: 128_000,
    input_modalities: ["text", "image"],
    output_modalities: ["text"],
    protocols: ALL_CHAT_PROTOCOLS,
    capabilities: {
      tools: true,
      reasoning: true,
      structuredOutput: true,
      streaming: true,
      vision: true,
      caching: true,
    },
    providers: [offer()],
    ...overrides,
  } as AmuxModel;
}

const v2 = (entry: AmuxModel) => (buildAmuxModel(entry) as { v2: Record<string, any> }).v2;

describe("Amux AI sync", () => {
  test("maps Amux canonical IDs onto models.dev lab base models", () => {
    expect(resolveAmuxBaseModel("openai/gpt-6-astra")).toBe("openai/gpt-6-astra");
    expect(resolveAmuxBaseModel("anthropic/claude-opus-5")).toBe("anthropic/claude-opus-5");
    expect(resolveAmuxBaseModel("google/gemini-4-argon")).toBe("google/gemini-4-argon");
    expect(resolveAmuxBaseModel("x-ai/grok-4.6")).toBe("xai/grok-4.6");
    expect(resolveAmuxBaseModel("z-ai/glm-5.2")).toBe("zhipuai/glm-5.2");
    expect(resolveAmuxBaseModel("qwen/qwen3.8-max")).toBe("alibaba/qwen3.8-max");
    expect(resolveAmuxBaseModel("bytedance/seed-2.1-pro")).toBe("bytedance-seed/seed-2.1-pro");
    expect(resolveAmuxBaseModel("minimax/minimax-m3")).toBe("minimax/MiniMax-M3");
    expect(resolveAmuxBaseModel("minimax/minimax-m3.1-flash")).toBe("minimax/MiniMax-M3.1-Flash");
    expect(resolveAmuxBaseModel("minimax/minimax-m4")).toBe("minimax/MiniMax-M4");
    expect(resolveAmuxBaseModel("typesafe-ai/jev")).toBe("typesafe/jev-latest");
    expect(resolveAmuxBaseModel("unknown-vendor/does-not-exist")).toBeUndefined();
  });

  test("takes conservative upper-bound prices across active providers, excludes inactive routes, and adds GPT-5+ freeform header", () => {
    const entry = model("openai/gpt-6-astra", {
      context_length: 1_050_000,
      providers: [
        offer({ slug: "amux-special", context_length: 1_050_000, input: 1.5, output: 7.5, cacheRead: 0.15, cacheWrite: 1.875 }),
        offer({ slug: "azure", context_length: 1_050_000, input: 8, output: 40, cacheRead: 0.8, cacheWrite: 10 }),
        // Inactive route (empty protocols) must be ignored even though its price is higher and context is tiny.
        offer({ slug: "disabled", protocols: [], context_length: 8_000, input: 99, output: 999 }),
      ],
    });
    const result = buildAmuxModel(entry)!;
    const doc = result.v2 as Record<string, any>;
    expect(doc.cost).toEqual({
      text: {
        input: { price: 8, cache: { read: 0.8, write: { "30m": 10 } } },
        output: { price: 40 },
      },
    });
    expect(doc.limit).toBeUndefined();
    expect(result.header).toContain("Freeform:");

    const unroutable = model("openai/gpt-6-astra", { providers: [offer({ protocols: [] })] });
    expect(buildAmuxModel(unroutable)).toBeUndefined();
    expect(amuxai.missingModelID?.(unroutable)).toBeUndefined();
  });

  test("emits strict gt context overrides, merges across providers, deduplicates, and skips unreachable tiers", () => {
    const entry = model("openai/gpt-5.5", {
      context_length: 1_050_000,
      max_output: 128_000,
      providers: [
        offer({
          slug: "flat-route",
          context_length: 1_050_000,
          max_output: 128_000,
          input: 3,
          output: 20,
          cacheRead: 0.3,
        }),
        offer({
          slug: "tiered-route",
          context_length: 1_050_000,
          max_output: 128_000,
          pricing: {
            input_text: tokenQuote(2.5, [
              { value: 2.5, variant: {} },
              { value: 5, variant: { minContext: 272_000 } },
              // Same price at 400_000 should be deduplicated.
              { value: 5, variant: { minContext: 400_000 } },
              // Above the model's context limit should be omitted.
              { value: 50, variant: { minContext: 2_000_000 } },
            ]),
            output_text: tokenQuote(15, [
              { value: 15, variant: {} },
              { value: 22.5, variant: { minContext: 272_000 } },
              { value: 22.5, variant: { minContext: 400_000 } },
              { value: 200, variant: { minContext: 2_000_000 } },
            ]),
            cache_read: tokenQuote(0.25, [
              { value: 0.25, variant: {} },
              { value: 0.5, variant: { minContext: 272_000 } },
            ]),
            per_request: requestQuote(10, "web_search"),
          },
        }),
      ],
    });
    const doc = v2(entry);
    expect(doc.cost).toEqual({
      text: {
        input: {
          price: 3,
          cache: { read: 0.3 },
          overrides: [{ when: { context: { gt: 272_000 } }, price: 5, cache: { read: 0.5 } }],
        },
        output: {
          price: 20,
          overrides: [{ when: { context: { gt: 272_000 } }, price: 22.5 }],
        },
      },
      web_search: { price: 10 },
    });
  });

  test("handles Alibaba/Qwen split implicit and explicit cache pricing and asymmetric tiers", () => {
    const entry = model("alibaba/qwen3.7-plus", {
      context_length: 1_000_000,
      max_output: 64_000,
      providers: [
        offer({
          context_length: 1_000_000,
          max_output: 64_000,
          pricing: {
            input_text: tokenQuote(0.26, [
              { value: 0.26, variant: {} },
              { value: 0.78, variant: { minContext: 256_000 } },
            ]),
            output_text: tokenQuote(1.04, [
              { value: 1.04, variant: {} },
              { value: 3.12, variant: { minContext: 256_000 } },
            ]),
            cache_read: {
              value: "0.000000026",
              unit: "token",
              currency: "USD",
              variant: { cacheType: "explicit" },
              tiers: [
                { value: "0.000000026", variant: { cacheType: "explicit" } },
                { value: "0.000000052", variant: { cacheType: "implicit" } },
              ],
            },
            cache_write: tokenQuote(0.325, [
              { value: 0.325, variant: {} },
              { value: 0.975, variant: { minContext: 256_000 } },
            ]),
          },
        }),
      ],
    });
    const result = buildAmuxModel(entry)!;
    const doc = result.v2 as Record<string, any>;
    expect(doc.cost.text).toEqual({
      input: {
        price: 0.26,
        cache: { read: 0.052, explicit: { read: 0.026, write: 0.325 } },
        overrides: [
          {
            when: { context: { gt: 256_000 } },
            price: 0.78,
            cache: { read: 0.052, explicit: { read: 0.026, write: 0.975 } },
          },
        ],
      },
      output: {
        price: 1.04,
        overrides: [{ when: { context: { gt: 256_000 } }, price: 3.12 }],
      },
    });
    expect(doc.capabilities.cache.explicit).toBeDefined();
    // Preserves unbounded budget `{}` from Alibaba's qwen3.7-plus reference.
    expect(doc.capabilities.reasoning).toEqual({ supported: true, toggle: true, budget: {} });
    expect(result.header).toContain("# Toggle: enable_thinking = true|false");
    expect(doc.limit).toEqual({ output: 64_000 });
  });

  test("orders Anthropic cache write TTLs 5m before 1h and uses Messages API", () => {
    const entry = model("anthropic/claude-opus-5", {
      providers: [
        offer({
          pricing: {
            input_text: tokenQuote(5),
            output_text: tokenQuote(25),
            cache_read: tokenQuote(0.5),
            cache_write: {
              value: "0.00001",
              unit: "token",
              currency: "USD",
              variant: { ttl: "1h" },
              tiers: [
                { value: "0.00001", variant: { ttl: "1h" } },
                { value: "0.00000625", variant: { ttl: "5m" } },
              ],
            },
          },
        }),
      ],
    });
    const result = buildAmuxModel(entry)!;
    const doc = result.v2 as Record<string, any>;
    expect(Object.keys(doc.api)).toEqual(["messages"]);
    expect(doc.api.messages.sdk.aisdk).toBe("@ai-sdk/anthropic");
    expect(Object.keys(doc.cost.text.input.cache.write)).toEqual(["5m", "1h"]);
    expect(doc.cost.text.input.cache).toEqual({ read: 0.5, write: { "5m": 6.25, "1h": 10 } });
    expect(result.header).toBe("# Toggle: thinking.type = enabled|disabled");
    // Override-only: never restates tools = { supported = true } when lab already sets it.
    expect(doc.capabilities.tools).toBeUndefined();
  });

  test("keeps Google Gemini 4 implicit-only cache capability while publishing catalog cache_write rate", () => {
    const gemini4Result = buildAmuxModel(model("google/gemini-4-argon", {
      providers: [offer({ input: 3.4, output: 17, cacheRead: 0.17, cacheWrite: 4.25 })],
    }))!;
    const gemini4 = gemini4Result.v2 as Record<string, any>;
    expect(gemini4.api).toEqual({
      "generate-content": {
        base_url: "https://gateway.amux.ai/v1beta",
        sdk: { aisdk: "@ai-sdk/google", opencodeai: "@opencode/ai/providers/google" },
      },
    });
    expect(gemini4.cost.text.input.cache).toEqual({ read: 0.17, write: 4.25 });
    // Does not fabricate explicit = true when Google documents implicit-only caching for Gemini 4.
    expect(gemini4.capabilities.cache).toEqual({ implicit: { min_tokens: 4_096 } });
    expect(gemini4Result.header).toContain("implicit caching");

    // Read-only cache strips explicit caching from reference capability.
    const gemini35 = v2(model("google/gemini-3.5-flash", {
      providers: [offer({ input: 0.4, output: 2.5, cacheRead: 0.04 })],
    }));
    expect(gemini35.capabilities.cache).toEqual({ implicit: true });
  });

  test("filters per_request strictly to web_search and ignores other xAI tool fees", () => {
    const entry = model("x-ai/grok-4.6", {
      providers: [
        offer({
          pricing: {
            input_text: tokenQuote(1.6),
            output_text: tokenQuote(4.8),
            cache_read: tokenQuote(0.16),
            per_request: requestQuote(5, "mcp", [
              { valuePerThousand: 20, variant: { feature: "code_interpreter" } },
              { valuePerThousand: 4, variant: { feature: "web_search" } },
              { valuePerThousand: 8, variant: { feature: "x_search" } },
            ]),
          },
        }),
      ],
    });
    const doc = v2(entry);
    expect(doc.cost.web_search).toEqual({ price: 4 });
    expect(doc.api).toEqual({ "chat-completions": { compatibility: { reasoning_field: "reasoning_content" } } });
  });

  test("preserves lab reasoners when Amux reports reasoning: false and supports always-on grok-build-0.1", () => {
    const qwen38 = buildAmuxModel(model("qwen/qwen3.8-max", {
      capabilities: { tools: true, reasoning: false, structuredOutput: true },
    }))!;
    expect((qwen38.v2 as any).capabilities.reasoning).toEqual({
      supported: true,
      toggle: true,
      effort: ["low", "medium", "xhigh"],
      budget: { min: 0, max: 262_144 },
    });
    expect(qwen38.header).toContain("# Toggle: enable_thinking = true|false");

    const grokBuild = buildAmuxModel(model("x-ai/grok-build-0.1", {
      capabilities: { tools: true, reasoning: false, structuredOutput: true },
    }))!;
    expect((grokBuild.v2 as any).capabilities.reasoning).toEqual({ supported: true });
    expect(grokBuild.header).toContain("always on");
  });

  test("resolves first-party mapped providers, DeepSeek V4.1 majority baseline, and MiniMax native Messages surface", () => {
    const seed = v2(model("bytedance/seed-2.1-pro", {
      providers: [offer({ context_length: 1_000_000, max_output: 256_000 })],
    }));
    expect(seed.capabilities.reasoning).toEqual({ supported: true, effort: ["none", "low", "medium", "high"] });
    expect(seed.limit).toEqual({ context: 1_000_000 });

    const hy3 = v2(model("tencent/hy3"));
    expect(hy3.capabilities.reasoning).toEqual({ supported: true, effort: ["none", "low", "high"] });

    // DeepSeek V4.1 Flash follows AGENTS.md / majority baseline (toggle + low/high/max), matching deepseek-v4-pro.
    const dsFlash = buildAmuxModel(model("deepseek/deepseek-v4.1-flash"))!;
    expect((dsFlash.v2 as any).capabilities.reasoning).toEqual({
      supported: true,
      toggle: true,
      effort: ["low", "high", "max"],
    });
    expect(dsFlash.header).toContain("# Toggle: thinking.type = enabled|disabled");

    // MiniMax routes natively over Messages (matching api.minimax.io/anthropic/v1/messages & adaptive|disabled wire path).
    const minimax = buildAmuxModel(model("minimax/minimax-m3", {
      capabilities: { tools: true, reasoning: true, structuredOutput: false },
    }))!;
    const minimaxDoc = minimax.v2 as Record<string, any>;
    expect(Object.keys(minimaxDoc.api)).toEqual(["messages"]);
    expect(minimaxDoc.capabilities.structured_output).toBe(false);
    expect(minimaxDoc.capabilities.reasoning).toEqual({ supported: true, toggle: true });
    expect(minimax.header).toContain("# Toggle: thinking.type = adaptive|disabled");
  });

  test("never combines toggle with none in effort and fails closed when reasoning controls are missing", () => {
    expect(amuxReasoning("deepseek/test", "deepseek", { supported: true, toggle: true, effort: ["none", "low", "high"] }))
      .toEqual({ supported: true, toggle: true, effort: ["low", "high"] });
    expect(() => amuxReasoning("unknown/reasoner", "unknown", { supported: true }))
      .toThrow(MissingReasoningOptionsError);
    expect(() => amuxReasoning("unknown/reasoner", "unknown", undefined))
      .toThrow(MissingReasoningOptionsError);
  });

  test("serves decision models over System One with text-only modality override when narrowed", () => {
    const result = buildAmuxModel(model("typesafe-ai/jev", {
      model_type: "decision",
      context_length: 32_000,
      max_output: null,
      input_modalities: ["text"],
      output_modalities: ["text"],
      capabilities: { tools: false, reasoning: false, structuredOutput: false },
      providers: [
        offer({
          slug: "typesafe-ai",
          protocols: ["typesafe_systemone"],
          context_length: 32_000,
          max_output: null,
          input: 0.0336,
          output: 0,
        }),
      ],
    }))!;
    const doc = result.v2 as Record<string, any>;
    expect(doc).toEqual({
      schema: 2,
      base_model: "typesafe/jev-latest",
      modalities: { input: ["text"], output: ["decision"] },
      capabilities: { structured_output: true },
      limit: { context: 32_000 },
      api: {
        systemone: {
          sdk: {
            aisdk: "@ai-sdk/typesafe-ai",
            opencodeai: "@opencode/ai/providers/typesafe-ai/decisions",
          },
        },
      },
      cost: {
        text: {
          input: { price: 0.0336 },
          output: { price: 0 },
        },
      },
    });
    expect(result.header).toContain("text only");
  });

  test("emits base_model_omit = ['limit.input'] when context is smaller than lab limit.input, and preserves deprecated status", () => {
    const entry = model("alibaba/qwen3.7-flash", {
      status: "deprecated",
      providers: [offer({ context_length: 500_000, max_output: 64_000 })],
    });
    const doc = v2(entry);
    expect(doc.base_model_omit).toEqual(["limit.input"]);
    expect(doc.limit).toEqual({ context: 500_000, output: 64_000 });
    expect(doc.status).toBe("deprecated");
  });

  test("refuses truncated or duplicate catalogs and skips non-chat/non-decision models silently", () => {
    expect(() => amuxai.parseModels({ data: [] })).toThrow("fewer than 20");
    const dupes = Array.from({ length: 20 }, (_, i) =>
      model(i === 19 ? "OPENAI/GPT-6-ASTRA" : `openai/model-${i === 0 ? "gpt-6-astra" : i}`),
    );
    dupes[0] = model("openai/gpt-6-astra");
    expect(() => amuxai.parseModels({ data: dupes })).toThrow("duplicate canonical_id");

    const video = model("alibaba/wan3.0-video", { model_type: "video" });
    const embedding = model("jina/jina-embeddings-v5-text-nano", { model_type: "embedding" });
    expect(buildAmuxModel(video)).toBeUndefined();
    expect(buildAmuxModel(embedding)).toBeUndefined();
    expect(amuxai.missingModelID?.(video)).toBeUndefined();
    expect(amuxai.missingModelID?.(embedding)).toBeUndefined();
    expect(amuxai.missingModelID?.(model("openai/gpt-6-astra"))).toBe("openai/gpt-6-astra");
  });
});
