import { describe, expect, test } from "bun:test";

import { buildConcentrateModel, concentrate, type ConcentrateModel, resolveConcentrateBaseModel } from "../src/sync/providers/concentrate.js";

const all = { none: true, low: true, medium: true, high: true, xhigh: true, max: true };
const usd = (USD: number, units = 1_000_000) => ({ price: { USD }, units });
const tokens = (input: number, output: number, read?: number) => ({ input: usd(input), output: usd(output), ...(read === undefined ? {} : { cache: { read: usd(read) } }) });
const route = (o: { pricing?: unknown[]; tools?: boolean; custom?: boolean; effort?: Record<string, boolean>; chat?: boolean } = {}) => ({
  pricing: o.pricing ?? [{ tokens: tokens(1, 2) }],
  supports: { endpoint: { chat: o.chat ?? true, decisions: !(o.chat ?? true) }, tools: { function_calling: o.tools ?? true, custom_tools: o.custom ?? false }, reasoning: { effort: o.effort ?? all }, input: { image: {}, file: {} } },
});
const model = (id: string, author: string, providers: Record<string, unknown>, thinks = true) => ({
  id, author: { slug: author }, max_input_tokens: 10_000_000, max_tokens: 10_000_000, providers,
  capabilities: { effort: { supported: thinks }, thinking: { supported: false }, structured_outputs: { supported: true } },
}) as ConcentrateModel;
const v2 = (entry: ConcentrateModel) => (buildConcentrateModel(entry) as { v2: Record<string, any> }).v2;

describe("Concentrate sync", () => {
  test("a rebuilt file keeps the existing file's mid-conversation flags, API-table capabilities and their header lines", () => {
    const entry = model("claude-opus-4-8", "anthropic", { anthropic: route() });
    const current = {
      ...v2(entry),
      capabilities: { ...v2(entry).capabilities, system_updates: true, effort_updates: true },
      api: { messages: { ...v2(entry).api.messages, capabilities: { tools: { updates: ["add", "remove", "replace"] } } } },
    };
    const header = "# Mid-conversation: system_updates, effort_updates and tools.updates per Anthropic's docs\n#   https://example.com/docs\n";
    const translated = concentrate.translateModel(entry, {
      existing: () => undefined,
      authored: () => undefined,
      v2: () => current,
      header: () => header,
    }) as { v2: Record<string, any>; header?: string };
    expect(translated.v2.capabilities.system_updates).toBe(true);
    expect(translated.v2.capabilities.effort_updates).toBe(true);
    expect(translated.v2.api.messages.capabilities).toEqual({ tools: { updates: ["add", "remove", "replace"] } });
    expect(translated.header).toEndWith(header);
    // A model without an existing file is built as before.
    const fresh = concentrate.translateModel(entry, { existing: () => undefined, authored: () => undefined }) as { v2: Record<string, any> };
    expect(fresh.v2).toEqual(v2(entry));
  });

  test("embedding models are built for /v1/embeddings, text only, in v2 only", () => {
    const embed = (pricing: unknown[]) => ({ ...route({ chat: false, pricing }), supports: { ...route({ chat: false }).supports, endpoint: { chat: false, decisions: false, embeddings: true } } });
    const entry = { ...model("embed-v4.0", "cohere", {
      // A region surcharge is not the standard price; the most expensive route's standard price is.
      azure: embed([{ condition: { region: "us" }, tokens: tokens(0.5, 0) }, { tokens: tokens(0.1, 0) }]),
      cohere: embed([{ tokens: tokens(0.12, 0) }]),
    }, false), max_input_tokens: 100_000 };
    const built = buildConcentrateModel(entry) as { v2: Record<string, any>; header: string };
    expect(built.v2).toEqual({
      schema: 2,
      v2_only: true,
      base_model: "cohere/embed-v4.0",
      // The lab takes images, but /v1/embeddings takes text only.
      modalities: { input: ["text"], output: ["embedding"] },
      limit: { context: 100_000 },
      api: { embeddings: { sdk: { opencodeai: "@opencode/ai/providers/openai-compatible/embeddings" } } },
      cost: { text: { input: { price: 0.12 }, output: { price: 0 } } },
    });
    expect(built.header).toContain("POST /v1/embeddings");
    expect(resolveConcentrateBaseModel(model("codestral-embed", "mistral", {}))).toBe("mistral/codestral-embed-2505");
  });

  test("maps Concentrate IDs onto models.dev lab IDs", () => {
    const resolve = (id: string, author: string) => resolveConcentrateBaseModel(model(id, author, {}));
    expect(resolve("gpt-5.5", "openai")).toBe("openai/gpt-5.5");
    expect(resolve("kimi-k2-6", "moonshot")).toBe("moonshotai/kimi-k2.6");
    expect(resolve("gemma-3-12b", "google")).toBe("google/gemma-3-12b-it");
    expect(resolve("deepseek-v4-1-flash-fast", "deepseek")).toBe("deepseek/deepseek-v4.1-flash");
    expect(resolve("kimi-k3-1-pro-highspeed", "moonshot")).toBe("moonshotai/kimi-k3.1-pro-highspeed");
    expect(resolve("mistral-small-4", "mistral")).toBe("mistral/mistral-small-2603");
    expect(resolve("not-a-real-model", "nobody")).toBeUndefined();
  });

  test("prices from the most expensive route, with context tiers and web search", () => {
    const lab = route({ custom: true, effort: { ...all, none: false }, pricing: [
      { condition: { service_tier: "priority" }, tokens: tokens(10, 60) },
      { condition: { input_gte: 272_000 }, tokens: tokens(10, 45, 1) },
      // A tier above the context the model can take never applies, so it is left out.
      { condition: { input_gte: 50_000_000 }, tokens: tokens(20, 90) },
      { condition: { date_gte: Date.now() + 86_400_000 }, tokens: tokens(99, 99) },
      { condition: { date_gte: 0 }, tokens: tokens(5, 30, 0.5), tool_calls: { web_search: usd(14, 1000) } },
    ] });
    const doc = v2(model("gpt-5.5", "openai", { openai: lab, cheap: route({ tools: false, effort: { none: true }, pricing: [{ tokens: tokens(0.1, 0.2) }] }) }));
    expect(doc.cost).toEqual({
      text: {
        input: { price: 5, cache: { read: 0.5 }, overrides: [{ when: { context: { gte: 272_000 } }, price: 10, cache: { read: 1 } }] },
        output: { price: 30, overrides: [{ when: { context: { gte: 272_000 } }, price: 45 }] },
      },
      web_search: { price: 14 },
    });
    // Any route's levels count (Concentrate routes by feature), limited to the lab's own; limits capped to the lab's.
    expect(doc.capabilities.reasoning).toEqual({ supported: true, effort: ["none", "low", "medium", "high", "xhigh"] });
    // A route that takes custom tools gets the lab's free-form formats.
    expect(doc.capabilities.tools).toEqual({ supported: true, freeform: ["text", "lark", "regex"] });
    // Formats listed on the reference's Responses table count too (OpenAI's gpt-6-luna).
    expect(v2(model("gpt-6-luna", "openai", { openai: route({ custom: true }) })).capabilities.tools?.freeform).toEqual(["text", "lark", "regex"]);
    // A model without a grammar probe publishes no free-form formats.
    expect(v2(model("gpt-5.2-pro", "openai", { openai: route({ custom: true }) })).capabilities.tools?.freeform).toBeUndefined();
    expect(doc.api).toBeUndefined();
    expect(doc.limit).toBeUndefined();
  });

  test("takes a cheaper route's context tier when it costs more than the top route there", () => {
    const doc = v2(model("grok-4.6", "xai", {
      bedrock: route({ pricing: [{ tokens: tokens(2.2, 6.6) }] }),
      xai: route({ pricing: [{ tokens: tokens(2, 6) }, { condition: { input_gte: 200_000 }, tokens: tokens(4, 12) }, { condition: { input_gte: 300_000 }, tokens: tokens(4, 12) }] }),
    }));
    expect(doc.cost.text).toEqual({
      input: { price: 2.2, overrides: [{ when: { context: { gte: 200_000 } }, price: 4 }] },
      output: { price: 6.6, overrides: [{ when: { context: { gte: 200_000 } }, price: 12 }] },
    });
  });

  test("takes each price from the route that charges most for it", () => {
    const doc = v2(model("kimi-k3-1-pro", "moonshot", {
      moonshot: route({ pricing: [{ tokens: tokens(2, 10) }] }),
      relace: route({ pricing: [{ tokens: tokens(1.6, 11.2, 0.3) }] }),
    }));
    expect(doc.cost.text).toEqual({ input: { price: 2, cache: { read: 0.3 } }, output: { price: 11.2 } });
  });

  test("marks a host that bills cache reads as caching, implicitly when the reference has no details", () => {
    const priced = route({ pricing: [{ tokens: tokens(1, 2, 0.1) }] });
    expect(v2(model("kimi-k2-5", "moonshot", { moonshot: priced })).capabilities.cache).toEqual({ implicit: true });
    expect(v2(model("kimi-k2-5", "moonshot", { moonshot: route() })).capabilities.cache).toBeUndefined();
  });

  test("keeps the reference's explicit caching only on routes that take breakpoints or bill cache writes", () => {
    const priced = { pricing: [{ tokens: tokens(1, 2, 0.1) }] };
    // Alibaba's Qwen caching is implicit and explicit; Concentrate's Alibaba route takes no breakpoints and bills no writes.
    expect(v2(model("qwen4-max", "alibaba", { alibaba: route(priced) })).capabilities.cache).toEqual({ implicit: { min_tokens: 1_024 } });
    const breakpoints = route(priced);
    (breakpoints.supports as Record<string, unknown>).prompt_cache_breakpoint = true;
    expect(v2(model("qwen4-max", "alibaba", { alibaba: breakpoints })).capabilities.cache.explicit).toBeDefined();
    const writes = route({ pricing: [{ tokens: { ...tokens(1, 2), cache: { read: usd(0.1), write: { ephemeral_5m_input_tokens: usd(1.25) } } } }] });
    expect(v2(model("qwen4-max", "alibaba", { alibaba: writes })).capabilities.cache.explicit).toBeDefined();
  });

  test("keys cache writes by the TTLs the reference offers, or a plain price when it lists none", () => {
    const write = (key: string, USD: number) => ({ tokens: { ...tokens(1, 2, 0.1), cache: { read: usd(0.1), write: { [key]: usd(USD) } } } });
    // OpenAI caches for 30m/12h; an unnamed write price is the first.
    expect(v2(model("gpt-5.6-luna", "openai", { openai: route({ pricing: [write("cache_write_tokens", 0.25)] }) })).cost.text.input.cache).toEqual({ read: 0.1, write: { "30m": 0.25 } });
    // MiniMax publishes its write price without a TTL.
    expect(v2(model("minimax-m2-7", "minimax", { minimax: route({ pricing: [write("ephemeral_5m_input_tokens", 0.375)] }) })).cost.text.input.cache).toEqual({ read: 0.1, write: 0.375 });
    // TTLs follow the reference's order (v1 publishes only the first), even when the catalog lists 1h before 5m.
    const claude = route({ pricing: [{ tokens: { ...tokens(5, 25), cache: { read: usd(0.5), write: { ephemeral_1h_input_tokens: usd(10), ephemeral_5m_input_tokens: usd(6.25) } } } }] });
    const cache = v2(model("claude-opus-4-7", "anthropic", { anthropic: claude })).cost.text.input.cache;
    expect(Object.keys(cache.write)).toEqual(["5m", "1h"]);
    expect(cache).toEqual({ read: 0.5, write: { "5m": 6.25, "1h": 10 } });
  });

  test("leaves out a reasoning model with no controls where the reference has them, unless probed always on", () => {
    // Google's entry has effort levels; with no route levels and no probe, it isn't published as having no caller control.
    expect(buildConcentrateModel(model("gemini-3.1-pro-preview", "google", { vertex: route({ effort: {} }) }))).toBeUndefined();
    expect(v2(model("mistral-large-4", "mistral", { mistral: route({ effort: {} }) })).capabilities.reasoning).toEqual({ supported: true });
  });

  test("serves Claude over Messages with Anthropic's toggle", () => {
    const result = buildConcentrateModel(model("claude-sonnet-5", "anthropic", { anthropic: route({ effort: all }) }));
    expect(Object.keys((result as { v2: Record<string, any> }).v2.api)).toEqual(["messages"]);
    expect((result as { v2: Record<string, any> }).v2.capabilities.reasoning.toggle).toBe(true);
    expect((result as { header?: string }).header).toBe("# Toggle: thinking.type = enabled|disabled");
    // Claude without effort support (toggle and budget only) takes no effort levels, whatever the routes list (Messages rejects output_config.effort).
    expect(v2(model("claude-haiku-4-5", "anthropic", { anthropic: route({ effort: all }) })).capabilities.reasoning).toEqual({ supported: true, toggle: true, budget: { min: 1_024 } });
  });

  test("serves decision models over System One", () => {
    expect(Object.keys(v2(model("jev-1.14.0", "typesafe", { typesafe: route({ chat: false }) })).api)).toEqual(["systemone"]);
    // System One takes no sampling parameters, and its answers are structured.
    expect(v2(model("clef", "cloudflare", { cloudflare: route({ chat: false }) })).capabilities).toEqual({ structured_output: true, temperature: false, top_p: false, top_k: false });
    // Concentrate's own image types and a smaller context than the lab's.
    const clef = { ...model("clef-flash", "cloudflare", { cloudflare: route({ chat: false }) }), max_input_tokens: 24_576 };
    expect(v2(clef).modalities).toEqual({ input: ["text"], output: ["text"] });
    expect(v2(clef).limit).toEqual({ context: 24_576 });
  });

  test("a decision model's narrower image input keeps the lab's decision output", () => {
    const decision = model("gemini-decision-1", "google", { google: { ...route({ chat: false }), supports: { ...route({ chat: false }).supports, input: { image: { png: true }, file: {} } } } });
    expect(v2(decision).modalities).toEqual({ input: ["text", "image/png"], output: ["decision"] });
  });

  test("publishes a chat model listed on decision routes only as a decision model", () => {
    const entry = { ...model("gpt-6-luna-decisions", "openai", { openai: route({ chat: false, pricing: [{ tokens: tokens(0.1, 0, 0.01) }] }) }), name: "GPT-6 Luna Decisions", max_input_tokens: 600_000 };
    const doc = v2(entry);
    expect(doc).toMatchObject({ v2_only: true, base_model: "openai/gpt-6-luna", base_model_omit: ["limit.input"], type: "decision", name: "GPT-6 Luna Decisions", limit: { context: 600_000, output: 0 } });
    expect(doc.modalities).toEqual({ input: ["text"], output: ["decision"] });
    expect(doc.capabilities).toMatchObject({ tools: { supported: false }, reasoning: { supported: false }, cache: { implicit: { min_tokens: 1_024 } } });
    expect(Object.keys(doc.api)).toEqual(["systemone"]);
  });

  test("takes controls that several peers agree on, not one peer's or the first file's", () => {
    // DeepSeek V3.1: five hosts publish a thinking toggle, six leave controls unstated, so the toggle stands.
    expect(v2(model("deepseek-v3-1", "deepseek", { deepinfra: route() })).capabilities.reasoning).toMatchObject({ toggle: true });
  });

  test("takes a retired model's controls from the host it's routed to when the lab's own file is gone", () => {
    // Anthropic retired Claude Sonnet 4.5 (no providers/anthropic file); Concentrate still serves it on Bedrock, which lists
    // it under the dated snapshot in the catalog's aliases.
    const sonnet = { ...model("claude-sonnet-4-5", "anthropic", { bedrock: route({ effort: {} }) }), aliases: ["claude-sonnet-4-5-20250929"] };
    expect(v2(sonnet).capabilities.reasoning).toEqual({ supported: true, toggle: true, budget: { min: 1_024 } });
    const cached = { ...sonnet, providers: { bedrock: route({ effort: {}, pricing: [{ tokens: { ...tokens(3, 15), cache: { read: usd(0.3), write: { ephemeral_5m_input_tokens: usd(3.75) } } } }] }) } };
    expect(v2(cached).capabilities.cache.explicit).toMatchObject({ targets: ["tools", "system", "messages"] });
    // A route with no file of its own falls back to the peers (OpenRouter's toggle).
    expect(v2(model("claude-sonnet-4-5", "anthropic", { elsewhere: route({ effort: {} }) })).capabilities.reasoning).toEqual({ supported: true, toggle: true });
    // Other labs keep the peers' baseline: Baseten's own levels for DeepSeek (xhigh) aren't the lab's.
    expect(v2(model("deepseek-v4-1-fast", "deepseek", { baseten: route() })).capabilities.reasoning).toEqual({ supported: true, effort: ["none", "low", "high", "max"] });
  });

  test("refuses an empty or truncated catalog instead of deleting every file", () => {
    expect(() => concentrate.parseModels({ data: [], has_more: false })).toThrow("fewer than 20");
  });

  test("skips services and unmapped models, and marks non-reasoners", () => {
    expect(buildConcentrateModel(model("redact-v1", "concentrate", { concentrate: route() }))).toBeUndefined();
    expect(buildConcentrateModel(model("not-a-real-model", "nobody", { nobody: route() }))).toBeUndefined();
    expect(concentrate.missingModelID?.(model("redact-v1", "concentrate", {}))).toBeUndefined();
    // A non-reasoning model inherits the lab's `reasoning = { supported = false }` instead of restating it.
    expect(v2(model("gpt-4.1", "openai", { openai: route() }, false)).capabilities?.reasoning).toBeUndefined();
    // A lab reasoner stays one even when Concentrate flags no reasoning control: always-on.
    expect(v2(model("deepseek-r1", "deepseek", { deepseek: route({ effort: {} }) }, false)).capabilities.reasoning).toEqual({ supported: true });
  });
});
