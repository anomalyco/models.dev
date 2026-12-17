import { describe, expect, test } from "bun:test";

import { buildEdgeeModel, edgee, type EdgeeModel, resolveEdgeeBaseModel, selectEdgeeRoute } from "../src/sync/providers/edgee.js";

const route = (input: number, output: number, extra: Record<string, unknown> = {}) => ({
  input_token_cost_per_million: input,
  output_token_cost_per_million: output,
  context_max_size: 200_000,
  passthrough_only: false,
  ...extra,
});
const model = (id: string, providers: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
  const [author_id, model_id] = id.split("/");
  return {
    author_id, model_id, active: true, input_modalities: ["text"], output_modalities: ["text"], providers, ...extra,
  } as EdgeeModel;
};
const v2 = (entry: EdgeeModel) => (buildEdgeeModel(entry) as { v2: Record<string, any> }).v2;

describe("Edgee sync", () => {
  test("prices from the author's own route, else the cheapest route Edgee serves", () => {
    const own = model("anthropic/claude-opus-5", {
      bedrock_us_east_1: route(1, 2),
      anthropic: route(5, 25),
    });
    expect(selectEdgeeRoute(own)?.name).toBe("anthropic");
    // Edgee names some authors' APIs differently (Qwen's is alibaba_cloud).
    expect(selectEdgeeRoute(model("qwen/qwen4-max", { tensorx: route(1, 1), alibaba_cloud: route(2, 2) }))?.name).toBe("alibaba_cloud");

    const relayed = model("qwen/qwen3-coder-next", {
      bedrock_eu_west_3: route(0.6, 1.4),
      bedrock_us_east_1: route(0.5, 1.2),
    });
    expect(selectEdgeeRoute(relayed)?.name).toBe("bedrock_us_east_1");
    expect(v2(relayed).cost.text.input.price).toBe(0.5);
  });

  test("skips routes only a caller's own subscription or credential can use", () => {
    const appOnly = model("anthropic/claude-opus-5", { cursor: route(5, 25, { passthrough_only: true }) });
    expect(buildEdgeeModel(appOnly)).toBeUndefined();
    const byokOnly = model("anthropic/claude-opus-5", { anthropic: route(5, 25, { byok_required: true }) });
    expect(buildEdgeeModel(byokOnly)).toBeUndefined();
    // A passthrough route never wins the price, even when it is the author's own name.
    const mixed = model("anthropic/claude-opus-5", {
      anthropic: route(1, 1, { passthrough_only: true }),
      bedrock_us_east_1: route(5, 25),
    });
    expect(selectEdgeeRoute(mixed)?.name).toBe("bedrock_us_east_1");
    // Neither kind of skip asks models.dev for the missing model.
    expect(edgee.missingModelID(appOnly)).toBeUndefined();
  });

  test("skips inactive, non-chat and duplicate IDs", () => {
    expect(buildEdgeeModel(model("anthropic/claude-opus-5", { anthropic: route(5, 25) }, { active: false }))).toBeUndefined();
    expect(buildEdgeeModel(model("openai/text-embedding-3-small", { openai: route(0.02, 0) }, { output_modalities: ["embedding"] }))).toBeUndefined();
    const duplicate = model("deepseek/v3.2", { bedrock_us_east_1: route(0.62, 1.85) });
    expect(buildEdgeeModel(duplicate)).toBeUndefined();
    expect(edgee.missingModelID(duplicate)).toBeUndefined();
    // A servable model with no lab file yet is reported, so it can get one.
    expect(edgee.missingModelID(model("newlab/new-model", { newlab: route(1, 1) }))).toBe("newlab/new-model");
  });

  test("maps Edgee IDs onto models.dev lab IDs", () => {
    const resolve = (id: string) => resolveEdgeeBaseModel(model(id, {}));
    expect(resolve("anthropic/claude-opus-5")).toBe("anthropic/claude-opus-5");
    expect(resolve("qwen/qwen3-coder-next")).toBe("alibaba/qwen3-coder-next");
    expect(resolve("minimax/minimax-m4")).toBe("minimax/MiniMax-M4");
    expect(resolve("xai/grok-4.20")).toBe("xai/grok-4.20-0309-reasoning");
    expect(resolve("nobody/not-a-model")).toBeUndefined();
  });

  test("keeps an existing file's base model", () => {
    const entry = model("mistral/mistral-medium-3.5-128b", { mistral: route(1.5, 7.5) });
    expect((buildEdgeeModel(entry, "mistral/mistral-medium-3-5") as { v2: Record<string, any> }).v2.base_model).toBe("mistral/mistral-medium-3-5");
  });

  test("publishes long-context tiers and cache prices from the chosen route", () => {
    const doc = v2(model("openai/gpt-6.2-sol", {
      openai: route(2, 10, {
        context_max_size: 1_050_000,
        max_output_tokens: 128_000,
        cached_input_token_cost_per_million: 0.1,
        cache_creation_input_token_cost_per_million: 2.5,
        pricing_tiers: [{ threshold_tokens: 272_000, input_token_cost_per_million: 4, output_token_cost_per_million: 15, cached_input_token_cost_per_million: 0.2 }],
      }),
    }));
    expect(doc.capabilities.cache).toEqual({ implicit: true });
    expect(doc.cost.text.input).toEqual({
      price: 2,
      cache: { read: 0.1, write: 2.5 },
      // A tier's omitted rate (here the cache write) keeps the route's base rate.
      overrides: [{ when: { context: { gt: 272_000 } }, price: 4, cache: { read: 0.2, write: 2.5 } }],
    });
    expect(doc.cost.text.output).toEqual({ price: 10, overrides: [{ when: { context: { gt: 272_000 } }, price: 15 }] });
  });

  test("writes Anthropic-style cache TTL prices and rounds catalog float noise", () => {
    const doc = v2(model("anthropic/claude-opus-5", {
      anthropic: route(5, 25, {
        cached_input_token_cost_per_million: 0.5,
        cache_creation_5m_input_token_cost_per_million: 6.25,
        cache_creation_1h_input_token_cost_per_million: 10,
      }),
    }));
    expect(doc.cost.text.input.cache).toEqual({ read: 0.5, write: { "5m": 6.25, "1h": 10 } });
    expect(v2(model("meta/llama-3-3-70b-instruct", { bedrock_us_east_1: route(0.7020000000000001, 0.702) })).cost.text.input.price).toBe(0.702);
  });

  test("reasoning efforts come from the catalog, sorted, with no toggle", () => {
    const doc = v2(model("anthropic/claude-opus-5", { anthropic: route(5, 25) }, { reasoning_efforts: ["max", "none", "high", "low"] }));
    expect(doc.capabilities.reasoning).toEqual({ supported: true, effort: ["none", "low", "high", "max"] });
  });

  test("marks a model deprecated once Edgee reports it retired", () => {
    expect(v2(model("anthropic/claude-opus-5", { anthropic: route(5, 25) }, { status: "deprecated", deprecation_date: "2020-01-15" })).status).toBe("deprecated");
    expect(v2(model("anthropic/claude-opus-5", { anthropic: route(5, 25) })).status).toBeUndefined();
  });

  test("an announced retirement date alone does not deprecate a model", () => {
    expect(v2(model("anthropic/claude-opus-5", { anthropic: route(5, 25) }, { deprecation_date: "2999-01-15" })).status).toBeUndefined();
  });

  test("narrows input modalities only when Edgee accepts less than the lab", () => {
    const textOnly = v2(model("anthropic/claude-opus-5", { anthropic: route(5, 25) }));
    expect(textOnly.modalities).toEqual({ input: ["text"], output: ["text"] });
  });

  test("rejects a catalog that predates passthrough_only rather than misreading app routes", () => {
    const { passthrough_only: _, ...legacy } = route(5, 25);
    const many = Array.from({ length: 60 }, (_, i) => model(`anthropic/m${i}`, { anthropic: legacy }));
    expect(() => edgee.parseModels(many)).toThrow();
  });

  test("refuses a degraded catalog response instead of deleting every file", () => {
    expect(() => edgee.parseModels([model("anthropic/claude-opus-5", { anthropic: route(5, 25) })])).toThrow(/refusing/);
  });
});
