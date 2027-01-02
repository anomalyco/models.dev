import { expect, test } from "bun:test";
import { gptSucks, parseGptSucks, translateGptSucks } from "../src/sync/providers/gpt-sucks.js";

const item = {
  id: "openai/gpt-5.4",
  canonical_model_id: "openai/gpt-5.4",
  name: "GPT 5.4",
  available: true,
  context_length: 1050000,
  max_output_tokens: 128000,
  pricing: { prompt: "0.0000024", completion: "0.000012", input_cache_read: "0" },
  capabilities: { vision: true, tool_calling: true, reasoning: true },
  reasoning_options: [{ type: "effort", values: ["low", "high"] }],
};
const snapshot = { schema_version: 1, generated_at: "2026-12-26T00:00:00Z", complete: true, data: [item] };

test("imports exact IDs, effort levels and retail rates once, preserving manual fields", () => {
  const [source] = parseGptSucks(snapshot);
  const result = translateGptSucks(source!)!;
  expect(result.id).toBe(item.id);
  expect(result.v2).toMatchObject({
    schema: 2,
    base_model: item.canonical_model_id,
    cost: { text: { input: { price: 2.4, cache: { read: 0 } }, output: { price: 12 } } },
    capabilities: { reasoning: { supported: true, effort: ["low", "high"] } },
  });
  expect(translateGptSucks(source!, result.v2)).toEqual(result);
  const manual = { ...result.v2, status: "beta", capabilities: { ...result.v2.capabilities!, cache: { implicit: true } } };
  const changed = translateGptSucks({ ...source!, pricing: { ...item.pricing, prompt: "0.000001" } }, manual);
  expect(changed?.v2).toMatchObject({ status: "beta", capabilities: { cache: { implicit: true } }, cost: { text: { input: { price: 1 } } } });
});

test("rejects incomplete, empty, malformed or colliding feeds before writes", () => {
  for (const patch of [{ complete: false }, { data: [] }, { data: [item, { ...item, id: item.id.toUpperCase() }] },
    { data: [{ ...item, pricing: { ...item.pricing, prompt: "-1" } }] }]) {
    expect(() => parseGptSucks({ ...snapshot, ...patch })).toThrow();
  }
});

test("retains unavailable, unknown and ambiguously priced entries for review", () => {
  expect(gptSucks.deleteMissing).toBe(false);
  const [source] = parseGptSucks(snapshot);
  for (const patch of [{ available: false }, { pricing_variable: true }, { canonical_model_id: undefined },
    { canonical_model_id: "unknown/missing" }, { id: "../unsafe" }, { capabilities: { vision: true }, reasoning_options: undefined }]) {
    expect(translateGptSucks({ ...source!, ...patch })).toBeUndefined();
  }
});

test("does not turn per-million prices into per-token prices on refresh", () => {
  const [source] = parseGptSucks(snapshot);
  const existing = translateGptSucks(source!)!.v2;
  for (const prompt of ["2.4", "0", "0.000000001"]) {
    expect(translateGptSucks({ ...source!, pricing: { ...item.pricing, prompt } }, existing)).toBeUndefined();
  }
});

test("imports explicit reasoning without inventing levels or clearing manual controls", () => {
  const [source] = parseGptSucks(snapshot);
  const automatic = { ...source!, reasoning_options: undefined };
  const model = translateGptSucks(automatic)!;
  expect(model.v2.capabilities).toMatchObject({ reasoning: { supported: true } });
  expect(translateGptSucks(automatic, model.v2)).toEqual(model);
  const manual = translateGptSucks(source!)!;
  expect(translateGptSucks(automatic, manual.v2)).toEqual(manual);
});

test("GLM-OCR exposes RedPill chat input and keeps the published lab modalities separate", () => {
  const [source] = parseGptSucks(snapshot);
  const route = {
    ...source!, id: "z-ai/glm-ocr", name: "GLM-OCR", canonical_model_id: "zhipuai/glm-ocr",
    context_length: 8192, max_output_tokens: 8192, capabilities: { vision: true, reasoning: false },
    reasoning_options: undefined,
  };
  const result = translateGptSucks(route)!;
  expect(result.v2.modalities).toEqual({ input: ["text", "image/jpeg", "image/png"], output: ["text"] });
  expect(translateGptSucks(route, result.v2)).toEqual(result);
  expect(translateGptSucks({ ...route, id: "other/ocr" })).toBeUndefined();
});

test("reserves the qwen directory spelling, excludes conflicting Kimi and image IDs", () => {
  const retained = ["qwen/qwen3.8-flash", "qwen/qwen4-max", "moonshotai/kimi-k2.7-code", "EVA-UNIT-01/EVA-Qwen2.5-72B-v0.2"];
  const omitted = [
    "Qwen/Qwen3-30B-A3B-Instruct-2507-TEE", "Qwen/Qwen3-Coder-Next-TEE",
    "Qwen/Qwen3-VL-30B-A3B-Instruct-TEE", "QWEN/another-model",
    "Qwen/Qwen3.5-27B-TEE", "Qwen/Qwen3.6-27B-TEE", "Qwen/Qwen3.8-2.4T-A95B",
    "Qwen/Qwen3.8-27B-TEE", "Qwen/Qwen3.8-Flash", "Qwen/Qwen3.8-Max-0902",
    "Qwen/Qwen4-35B-A3B-TEE", "Qwen/Qwen4-Max", "moonshotai/Kimi-K2.7-Code",
    "google/gemini-nano-banana-3", "gemini-3-pro-image-preview",
  ];
  const data = [...omitted, ...retained].map((id) => ({ ...item, id }));
  expect(parseGptSucks({ ...snapshot, data }).map((row) => row.id)).toEqual(retained);
  expect(() => parseGptSucks({ ...snapshot, data: [item, item] })).toThrow();
  expect(() => parseGptSucks({ ...snapshot, data: [item, { ...item, id: "OpenAI/other" }] })).toThrow();
  expect(() => parseGptSucks({ ...snapshot, data: [{ ...item, id: omitted[0] }] })).toThrow();
});

test("a new Qwen path cannot block unrelated imports or create a renamed API ID", () => {
  const incoming = { ...item, id: "Qwen/New-TEE" };
  const valid = [item, { ...item, id: "qwen/Case-Sensitive" }, { ...item, id: "TEE/Qwen3" }];
  for (const data of [[incoming, ...valid], [...valid, incoming]]) {
    expect(parseGptSucks({ ...snapshot, data }).map(({ id }) => id)).toEqual(valid.map(({ id }) => id));
  }
  expect(translateGptSucks({ ...parseGptSucks(snapshot)[0]!, id: incoming.id })).toBeUndefined();
});

test("variable retail rates cannot overwrite verified prices or seed a new model", () => {
  const [stable, variable] = parseGptSucks({
    ...snapshot,
    data: [item, { ...item, id: "other/model", pricing_variable: true }],
  });
  const existing = translateGptSucks(stable!)!.v2;
  expect(translateGptSucks(variable!)).toBeUndefined();
  expect(translateGptSucks({ ...stable!, pricing_variable: true }, existing)).toBeUndefined();
  expect(() => parseGptSucks({ ...snapshot, data: [variable] })).toThrow();
});

test("converts both retail cache prices exactly once", () => {
  const pricing = { ...item.pricing, input_cache_read: "0.0000003125", input_cache_write: "0.00000375" };
  const [source] = parseGptSucks({ ...snapshot, data: [{ ...item, pricing }] });
  const translated = translateGptSucks(source!)!;
  expect(translated.v2.cost).toMatchObject({
    text: { input: { cache: { read: 0.3125, write: 3.75 } } },
  });
  expect(translateGptSucks(source!, translated.v2)).toEqual(translated);
});

test("only reviewed variants fill missing lab IDs, and the feed takes priority", () => {
  const [source] = parseGptSucks(snapshot);
  const variant = { ...source!, id: "mindlab/macaron-v1.1-venti-max", canonical_model_id: undefined,
    context_length: 1048576, max_output_tokens: 131072 };
  for (const id of [variant.id, "mindlab/macaron-v1.1-venti-ultra"]) {
    const result = translateGptSucks({ ...variant, id })!;
    expect(result.v2.base_model).toBe("mindlab/macaron-v1.1-venti");
    expect(result.v2.modalities).toEqual({ input: ["text", "image"], output: ["text"] });
    expect(translateGptSucks({ ...variant, id, pricing_variable: true })).toBeUndefined();
  }
  expect(translateGptSucks({ ...variant, id: variant.id.toUpperCase() })).toBeUndefined();
  expect(translateGptSucks({ ...variant, canonical_model_id: "unknown/missing" })).toBeUndefined();
  expect(translateGptSucks({ ...variant, capabilities: { vision: false, reasoning: true } })!.v2.modalities).toBeUndefined();
});
