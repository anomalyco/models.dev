import { expect, test } from "bun:test";

import type { ExistingModel } from "../src/sync/index.js";
import {
  imagePrice,
  nexroute,
  NexrouteResponse,
  type NexrouteModel,
  tokenPrices,
} from "../src/sync/providers/nexroute.js";

function row(overrides: Partial<NexrouteModel> = {}): NexrouteModel {
  return {
    id: "glm-4.7-flash",
    object: "model",
    pricing: { currency: "USD", unit: "per_1m_tokens", input_per_1m_usd: 0.0165, output_per_1m_usd: 0.1090908 },
    ...overrides,
  };
}

function contextFor(models: Record<string, ExistingModel>, v2: Record<string, Record<string, unknown>> = {}) {
  return {
    existing: (id: string) => models[id],
    authored: (id: string) => models[id],
    v2: (id: string) => v2[id],
  };
}

function authored(overrides: Record<string, unknown> = {}): ExistingModel {
  return {
    name: "GLM 4.7 Flash",
    cost: { input: 0.01, output: 0.2 },
    ...overrides,
  } as ExistingModel;
}

test("tokenPrices reads both prices of a chat row", () => {
  expect(tokenPrices(row())).toEqual({ input: 0.0165, output: 0.1090908 });
});

test("tokenPrices reads the input price alone of an embedding row", () => {
  const embedding = row({ id: "bge-m3", pricing: { currency: "USD", unit: "per_1m_tokens", input_per_1m_usd: 0.004 } });

  expect(tokenPrices(embedding)).toEqual({ input: 0.004 });
});

test("tokenPrices refuses a row priced per image or with no usable input price", () => {
  expect(tokenPrices(row({ pricing: { currency: "USD", unit: "per_image", per_image_usd: 0.112 } }))).toBeUndefined();
  expect(tokenPrices(row({ pricing: { currency: "USD", unit: "per_1m_tokens" } }))).toBeUndefined();
  expect(tokenPrices(row({ pricing: { currency: "USD", unit: "per_1m_tokens", input_per_1m_usd: 0 } }))).toBeUndefined();
  expect(tokenPrices(row({ pricing: null }))).toBeUndefined();
});

test("imagePrice reads a per-image row and nothing else", () => {
  expect(imagePrice(row({ pricing: { currency: "USD", unit: "per_image", per_image_usd: 0.112 } }))).toBe(0.112);
  expect(imagePrice(row())).toBeUndefined();
  expect(imagePrice(row({ pricing: { currency: "USD", unit: "per_image", per_image_usd: 0 } }))).toBeUndefined();
});

test("a chat row is repriced on both prices and keeps the rest of the file", () => {
  const model = authored({ base_model: "zhipuai/glm-4.7-flash", limit: { context: 200_000 } });

  const translated = nexroute.translateModel(row(), contextFor({ "glm-4.7-flash": model }));

  expect(translated?.model).toMatchObject({
    base_model: "zhipuai/glm-4.7-flash",
    limit: { context: 200_000 },
    cost: { input: 0.0165, output: 0.1090908 },
  });
});

test("an embedding row sets its input price and keeps the authored output price", () => {
  const embedding = row({ id: "bge-m3", pricing: { currency: "USD", unit: "per_1m_tokens", input_per_1m_usd: 0.004 } });
  const model = authored({ cost: { input: 0.004, output: 0 } });

  const translated = nexroute.translateModel(embedding, contextFor({ "bge-m3": model }));

  expect(translated?.model.cost).toEqual({ input: 0.004, output: 0 });
  expect(translated?.v2Set).toBeUndefined();
});

test("an image row writes its price through v2Set, into the file's existing image cost", () => {
  const image = row({ id: "flux-2-dev", pricing: { currency: "USD", unit: "per_image", per_image_usd: 0.112 } });
  const model = authored({ cost: { image: { output: { unit: "image", price: 0.1 } } } });

  const translated = nexroute.translateModel(
    image,
    contextFor({ "flux-2-dev": model }, { "flux-2-dev": { cost: { image: { output: { unit: "image", price: 0.1 } } } } }),
  );

  expect(translated?.v2Set).toEqual({ "cost.image.output": { unit: "image", price: 0.112 } });
  expect(translated?.model.cost).toEqual({ image: { output: { unit: "image", price: 0.1 } } });
});

test("an image row whose file has no image cost is left as authored", () => {
  const image = row({ id: "flux-2-dev", pricing: { currency: "USD", unit: "per_image", per_image_usd: 0.112 } });
  const model = authored();

  const translated = nexroute.translateModel(image, contextFor({ "flux-2-dev": model }));

  expect(translated).toEqual({ id: "flux-2-dev", model });
});

test("a row priced per character or per minute comes back as authored, so it does not read as delisted", () => {
  const speech = row({ id: "aura-2-en", pricing: { currency: "USD", unit: "per_1k_chars", per_1k_chars_usd: 0.012 } });
  const minute = row({
    id: "whisper",
    pricing: { currency: "USD", unit: "per_minute", per_minute_usd: 0.00018, minimum_seconds: 6 },
  });
  const speechModel = authored({ cost: { input: 12 }, v2_only: true });
  const minuteModel = authored({ cost: { input: 11 }, v2_only: true });

  expect(nexroute.translateModel(speech, contextFor({ "aura-2-en": speechModel }))).toEqual({
    id: "aura-2-en",
    model: speechModel,
  });
  expect(nexroute.translateModel(minute, contextFor({ whisper: minuteModel }))).toEqual({ id: "whisper", model: minuteModel });
});

test("an id with no file is not translated, so it is never created", () => {
  expect(nexroute.translateModel(row({ id: "flux-1-schnell" }), contextFor({}))).toBeUndefined();
});

test("the sync creates nothing, removes nothing and reports a listed file it no longer prices", () => {
  expect(nexroute.skipCreates).toBe(true);
  expect(nexroute.trackMissingModels).toBe(false);
  expect(nexroute.deleteMissing).toBe(false);
  expect(nexroute.missingNotice?.(["providers/nexroute/models/old.toml"])).toEqual([
    "NexRoute /v1/models no longer lists providers/nexroute/models/old.toml; review for manual deprecation or removal.",
  ]);
});

test("parseModels takes the rows of a list and refuses an empty catalog", () => {
  const list = { object: "list", data: [row()] };

  expect(nexroute.parseModels(list)).toEqual([row()]);
  expect(() => nexroute.parseModels({ object: "list", data: [] })).toThrow();
  expect(() => nexroute.parseModels({ data: [row()] })).toThrow();
});
