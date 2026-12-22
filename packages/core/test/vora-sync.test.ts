import { expect, test } from "bun:test";

import { parseVoraModels, vora } from "../src/sync/providers/vora.js";

const model = {
  id: "qwen4-35b-a3b",
  type: "chat",
  deployment: "live",
  invitation_required: false,
  context_window: 1_000_000,
  max_output_tokens: 32_768,
  modalities: ["text", "image"],
  reasoning: { supported: true, control: "effort", supported_efforts: ["off", "low", "high", "xhigh"], default_effort: "high" },
  pricing: { type: "subscription", input_per_m_tokens: 0, output_per_m_tokens: 0 },
};
const catalog = { object: "list", data: [model] };
const current = {
  schema: 2,
  base_model: "alibaba/qwen4-35b-a3b",
  limit: { context: 1, output: 1, image: { max_per_request: 8 }, request_bytes: 15_728_640 },
  capabilities: { reasoning: { supported: true, effort: ["low"] }, cache: { implicit: true }, store: false },
  modalities: { input: ["text", "image/jpeg", "image/png", "image/webp"], output: ["text"] },
  api: { "chat-completions": { compatibility: { reasoning_field: "reasoning_content" } }, messages: {}, responses: {} },
  cost: { text: { input: { price: 0 }, output: { price: 0 } } },
};
function translate(input: unknown, existing: Record<string, unknown> | undefined) {
  return vora.translateModel(parseVoraModels(input)[0]!, {
    v2: () => existing, existing: () => undefined, authored: () => undefined,
  });
}

test("Vora refreshes live limits and effort settings while retaining MIME restrictions, API protocols and billing", () => {
  const next = translate(catalog, current)!.v2;
  expect(next).toEqual({
    ...current,
    limit: { ...current.limit, context: 1_000_000, output: 32_768 },
    capabilities: {
      ...current.capabilities,
      reasoning: { supported: true, default: { type: "effort", value: "high" }, effort: ["none", "low", "high", "xhigh"] },
    },
  });
  expect(current.limit.output).toBe(1);
  expect(translate(catalog, next)!.v2).toEqual(next);
  const reordered = { ...model.reasoning, supported_efforts: ["xhigh", "low", "off", "high", "low"] };
  expect(translate({ ...catalog, data: [{ ...model, reasoning: reordered }] }, next)!.v2).toEqual(next);
  expect(translate(catalog, undefined)).toBeUndefined();
});

test("Vora inherits a context equal to the lab's and overrides any other", () => {
  const glimmer = { ...current, base_model: "meta/muse-glimmer-1.5" };
  const { context: _, ...inherited } = { ...current.limit, output: 32_768 };
  const same = { ...catalog, data: [{ ...model, context_window: 1_048_576 }] };
  const next = translate(same, glimmer)!.v2;
  expect(next.limit).toEqual(inherited);
  expect(translate(same, next)!.v2).toEqual(next);
  expect(translate(catalog, next)!.v2.limit).toEqual({ ...inherited, context: 1_000_000 });
});

test("Vora never broadens image input to unverified types", () => {
  const text = translate({ ...catalog, data: [{ ...model, modalities: ["text"] }] }, current)!.v2;
  expect(text.modalities.input).toEqual(["text"]);
  expect(() => translate(catalog, text)).toThrow("MIME");
});

test("Vora only retires explicitly replaced or retired IDs outside the current catalog", () => {
  const entries = parseVoraModels({
    ...catalog,
    data: [model, { ...model, id: "preview", deployment: "preview" }, { ...model, id: "early", invitation_required: true }],
    replaced_models: { old: { status: "retired" }, previous: { status: "replaced" }, hold: { status: "paused" }, [model.id]: { status: "retired" } },
  });
  expect(entries.map(vora.sourceID).filter(Boolean)).toEqual([model.id]);
  expect(vora.retiredIDs(entries)).toEqual(["old", "previous"]);
  expect(vora.deleteMissing).toBe(false);
  expect(vora.skipCreates).toBe(true);
});

test("Vora refuses empty, malformed and inconsistent public catalogs", () => {
  for (const data of [[], [model, model], [{ ...model, deployment: "staged" }], [{ ...model, context_window: 1 }],
    [{ ...model, pricing: { ...model.pricing, input_per_m_tokens: 1 } }],
    [{ ...model, reasoning: { ...model.reasoning, default_effort: "minimal" } }],
    [{ ...model, reasoning: { ...model.reasoning, supported_efforts: ["high", "unknown"] } }],
    [{ ...model, reasoning: { ...model.reasoning, default_effort: "unknown" } }]]) {
    expect(() => parseVoraModels({ object: "list", data })).toThrow();
  }
});
