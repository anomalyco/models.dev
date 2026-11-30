import { expect, test } from "bun:test";

import {
  fetchHubrisModels,
  hubris,
  hubrisHeader,
  HubrisResponse,
  MIN_LIVE_MODELS,
  rubToUsd,
  type HubrisModel,
} from "../src/sync/providers/hubris.js";

const FX = { usd_rub: 82.2732, date: "2026-11-28", source: "Bank of Russia" };

function model(overrides: Omit<Partial<HubrisModel>, "pricing"> & { pricing?: Partial<HubrisModel["pricing"]> } = {}): HubrisModel {
  const { pricing, ...rest } = overrides;
  return {
    id: "anthropic/claude-sonnet-5.5",
    object: "model",
    owned_by: "anthropic",
    context_length: 1_000_000,
    input_modalities: ["text", "image", "file"],
    output_modalities: ["text"],
    supported_parameters: ["tools", "tool_choice", "reasoning", "reasoning_effort", "structured_outputs", "max_tokens"],
    max_completion_tokens: 128_000,
    reasoning: { mandatory: true, supported_efforts: ["low", "medium", "high", "xhigh", "max"] },
    pricing: {
      unit: "token",
      input_rub_per_million: 252.47,
      output_rub_per_million: 1262.36,
      currency: "RUB",
      is_free: false,
      input_cache_read_rub_per_million: 12.62,
      input_cache_write_rub_per_million: 315.59,
      input_cache_write_1h_rub_per_million: 504.95,
      web_search_rub_per_request: 1.26,
      ...pricing,
    },
    ...rest,
  } as HubrisModel;
}

/** Ответ, который проходит проверки модуля: нужное число строк добивают псевдонимы, они всегда пропускаются. */
function response(data: HubrisModel[], extra: Record<string, unknown> = {}) {
  const filler = Array.from({ length: MIN_LIVE_MODELS }, (_, i) => model({ id: `~filler/alias-${i}-latest` }));
  return { object: "list", data: [...data, ...filler], fx: FX, ...extra };
}

const context = { existing: () => undefined, authored: () => undefined };
const translate = (m: HubrisModel) => hubris.translateModel({ ...m, fx: FX }, context as never);

test("fetches the public catalog without credentials", async () => {
  let request: Request | undefined;
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    request = input instanceof Request ? new Request(input, init) : new Request(input.toString(), init);
    return Response.json(response([model()]));
  }) as unknown as typeof fetch;
  await fetchHubrisModels(fetcher);
  expect(request!.url).toBe("https://api.hubris.pro/v1/models");
  expect(request!.headers.get("authorization")).toBeNull();

  const unavailable = (async () => new Response("Unavailable", { status: 503 })) as unknown as typeof fetch;
  expect(fetchHubrisModels(unavailable)).rejects.toThrow("503");
});

test("a response without fx, too short or with duplicate ids is rejected before any write", () => {
  const { fx: _fx, ...withoutFx } = response([model()]);
  expect(() => HubrisResponse.parse(withoutFx)).toThrow();
  expect(() => HubrisResponse.parse({ object: "list", data: [model()], fx: FX })).toThrow();
  expect(() => HubrisResponse.parse(response([model(), model()]))).toThrow("duplicate");
});

test("rubles convert at the published rate, a paid price never rounds to zero", () => {
  expect(rubToUsd(252.47, 82.2732)).toBe(3.0687);
  expect(rubToUsd(0.001, 82.2732)).toBe(0.0001);
  expect(rubToUsd(0, 82.2732)).toBe(0);
});

test("prices, cache writes and web search come from the catalogue row", () => {
  const out = translate(model())!;
  expect("model" in out).toBe(true);
  const synced = out as unknown as { model: { cost: Record<string, number> }; v2Set: Record<string, unknown> };
  expect(synced.model.cost).toMatchObject({
    input: rubToUsd(252.47, 82.2732),
    output: rubToUsd(1262.36, 82.2732),
    cache_read: rubToUsd(12.62, 82.2732),
    cache_write: rubToUsd(315.59, 82.2732),
  });
  expect(synced.v2Set["cost.text.input.cache.write"]).toEqual({ "5m": rubToUsd(315.59, 82.2732), "1h": rubToUsd(504.95, 82.2732) });
  expect(synced.v2Set["cost.web_search.price"]).toBe(Math.round((1.26 * 1000 / 82.2732) * 100) / 100);
});

test("aliases, own routes, free and non-token rows and models without a lab are skipped", () => {
  for (const m of [
    model({ id: "~anthropic/claude-sonnet-latest" }),
    model({ id: "hubris/free" }),
    model({ id: "route/my-chain" }),
    model({ id: "nvidia/nemotron-3.5-super-vl:free" }),
    model({ pricing: { is_free: true } }),
    model({ pricing: { unit: "unit" } }),
    model({ id: "example/no-such-lab-model" }),
    model({ output_modalities: ["embeddings"] }),
  ]) {
    expect(translate(m)).toBeUndefined();
  }
});

test("reasoning controls come from the feed for a new file", () => {
  const luna = translate(model({
    id: "openai/gpt-6-luna",
    owned_by: "openai",
    reasoning: { mandatory: false, supported_efforts: ["none", "low", "medium", "high", "xhigh", "max"] },
  })) as { model: { reasoning_options?: unknown } };
  expect(luna.model.reasoning_options).toEqual([{ type: "effort", values: ["none", "low", "medium", "high", "xhigh", "max"] }]);

  const sonnet = translate(model()) as { model: { reasoning_options?: unknown } };
  expect(sonnet.model.reasoning_options).toEqual([{ type: "effort", values: ["low", "medium", "high", "xhigh", "max"] }]);
});

test("tools, structured output and temperature follow supported_parameters", () => {
  const out = translate(model({ id: "openai/gpt-6-luna", owned_by: "openai" })) as { model: Record<string, unknown> };
  expect(out.model.temperature).toBe(false);
  const withTemperature = translate(model({
    id: "openai/gpt-6-luna",
    owned_by: "openai",
    supported_parameters: ["tools", "temperature", "reasoning"],
  })) as { model: Record<string, unknown> };
  expect(withTemperature.model.temperature).not.toBe(false);
});

test("the header is deterministic, carries the rate and never names a supplier", () => {
  const a = hubrisHeader(model(), FX);
  expect(a).toBe(hubrisHeader(model(), FX));
  expect(a).toContain("82.2732 RUB/USD (2026-11-28)");
  expect(a).toContain("# RUB/MTok: input 252.47, output 1262.36, cache read 12.62, cache write 315.59 (5m) / 504.95 (1h).");
  expect(a.toLowerCase()).not.toContain("openrouter");
});
