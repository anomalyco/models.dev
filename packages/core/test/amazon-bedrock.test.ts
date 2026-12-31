import { expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { syncProvider, type ExistingModel } from "../src/sync/index.js";
import * as missingIssues from "../src/sync/missing-issues.js";
import {
  IGNORED_OFFER_MODELS,
  MEDIA_FILES,
  amazonBedrock,
  buildBedrockModel,
  buildMediaModel,
  matchModels,
  matchWithFallback,
  mediaCoveredOfferModels,
  mediaModels,
  normalize,
  offerPrices,
  offerRows,
  parseUsageType,
  unmatchedOfferModels,
  type BedrockModel,
  type MediaFile,
} from "../src/sync/providers/amazon-bedrock.js";

test("Bedrock reads token kind, TTL, long context, route and tier from a usage type", () => {
  expect(parseUsageType("USE1-MP:USE1_cache_write_tokens_1h_long_ctx_global_standard-Units")).toEqual({
    kind: "cache_write", ttl: "1h", longContext: true, global: true, tier: "standard",
  });
  expect(parseUsageType("USE1-MP:USE1_input_tokens_ultrafast-Units")).toEqual({
    kind: "input", longContext: false, global: false, tier: "ultrafast",
  });
  expect(parseUsageType("USE1-ProvisionedThroughput")).toBeUndefined();
});

test("Bedrock reads GPT-5.5's cached_input_tokens usage types as cache reads", () => {
  expect(parseUsageType("USE1-MP:USE1_cached_input_tokens_standard-Units")).toEqual({
    kind: "cache_read", longContext: false, global: false, tier: "standard",
  });
  expect(parseUsageType("USE1-MP:USE1_cached_input_tokens_long_ctx_standard-Units")).toMatchObject({ kind: "cache_read", longContext: true });
  const gpt55 = {
    products: Object.fromEntries([
      ["A", "input_tokens_standard"], ["B", "cached_input_tokens_standard"], ["C", "output_tokens_standard"],
      ["D", "input_tokens_long_ctx_standard"], ["E", "cached_input_tokens_long_ctx_standard"], ["F", "output_tokens_long_ctx_standard"],
    ].map(([sku, usage]) => [sku, { sku, attributes: { model: "OpenAI GPT-5.5", usagetype: `USE1-MP:USE1_${usage}-Units` } }])),
    terms: { OnDemand: Object.fromEntries(Object.entries({ A: 5.5, B: 0.55, C: 33, D: 11, E: 1.1, F: 49.5 })
      .map(([sku, usd]) => [sku, { t: { priceDimensions: { d: { unit: "1M tokens", pricePerUnit: { USD: String(usd) } } } } }])) },
  };
  const [model] = matchModels(offerPrices(gpt55), [{ id: "openai.gpt-5.5", name: normalize("GPT-5.5") }]);
  const authored = {
    base_model: "openai/gpt-5.5",
    cost: { input: 1, output: 1, cache_read: 1, tiers: [{ tier: { type: "context", size: 272_000 }, input: 1, output: 1, cache_read: 1 }] },
  } as unknown as ExistingModel;
  expect((buildBedrockModel(model!, authored) as unknown as ExistingModel).cost).toEqual({
    input: 5.5, output: 33, cache_read: 0.55,
    tiers: [{ tier: { type: "context", size: 272_000 }, input: 11, output: 49.5, cache_read: 1.1 }],
  });
});

const offer = {
  products: Object.fromEntries([
    ["A", "input_tokens_standard"], ["B", "input_tokens_global_standard"], ["C", "output_tokens_standard"],
    ["D", "output_tokens_global_standard"], ["E", "cache_read_tokens_standard"], ["F", "input_tokens_ultrafast"],
    ["G", "input_tokens_long_ctx_standard"], ["H", "output_tokens_long_ctx_standard"],
  ].map(([sku, usage]) => [sku, { sku, attributes: { model: "OpenAI GPT-6.1 Sol", usagetype: `USE1-MP:USE1_${usage}-Units` } }])),
  terms: { OnDemand: Object.fromEntries(Object.entries({ A: 2.2, B: 2, C: 11, D: 10, E: 0.11, F: 13.2, G: 4.4, H: 16.5 })
    .map(([sku, usd]) => [sku, { t: { priceDimensions: { d: { unit: "1M tokens", pricePerUnit: { USD: String(usd) } } } } }])) },
};

test("Bedrock matches an AWS model name to the local files of its lab model", () => {
  const files = [{ id: "openai.gpt-6.1-sol", name: normalize("GPT-6.1 Sol") }, { id: "global.openai.gpt-6.1-sol", name: normalize("GPT-6.1 Sol") }];
  expect(matchModels(offerPrices(offer), files).map((model) => [model.id, model.global])).toEqual([
    ["openai.gpt-6.1-sol", false],
    ["global.openai.gpt-6.1-sol", true],
  ]);
});

test("Bedrock updates standard-tier prices for the file's route and keeps the rest", () => {
  const rows = offerPrices(offer).get("OpenAI GPT-6.1 Sol")!;
  const authored = {
    base_model: "openai/gpt-6.1-sol",
    cost: { input: 1, output: 1, cache_read: 1, tiers: [{ tier: { type: "context", size: 272_000 }, input: 1, output: 1 }] },
  } as unknown as ExistingModel;
  const regional = buildBedrockModel({ id: "openai.gpt-6.1-sol", name: "", global: false, prices: rows } as BedrockModel, authored) as unknown as ExistingModel;
  expect(regional.cost).toEqual({
    input: 2.2, output: 11, cache_read: 0.11,
    tiers: [{ tier: { type: "context", size: 272_000 }, input: 4.4, output: 16.5 }],
  });
  const global = buildBedrockModel({ id: "global.openai.gpt-6.1-sol", name: "", global: true, prices: rows } as BedrockModel, authored) as unknown as ExistingModel;
  expect(global.cost?.input).toBe(2);
  expect(global.cost?.output).toBe(10);
});

test("Bedrock reads Amazon-sold usage types, with the model ID when they carry one", () => {
  expect(parseUsageType("USE1-moonshotai.kimi-k3-mantle-cache-write-tokens-30m-global-standard")).toEqual({
    usageID: "moonshotai.kimi-k3", mantle: true, kind: "cache_write", ttl: "30m", longContext: false, global: true, tier: "standard",
  });
  expect(parseUsageType("USE1-Llama3-3-70B-input-tokens")).toEqual({
    mantle: false, kind: "input", longContext: false, global: false, tier: "standard",
  });
  expect(parseUsageType("USE1-NovaPro-cache-read-input-token-count")).toMatchObject({ kind: "cache_read", tier: "standard" });
  expect(parseUsageType("USE1-NovaPro-input-tokens-custom-model")).toBeUndefined();
  expect(parseUsageType("USE1-NovaPro-input-video-token-count-flex")).toBeUndefined();
});

test("Bedrock prefers rows that name the file's model ID over a name match", () => {
  const prices = new Map([["Kimi K3", [
    { usageID: "moonshotai.kimi-k3", mantle: true, kind: "input" as const, longContext: false, global: false, tier: "standard", usd: 3.3 },
  ]]]);
  expect(matchModels(prices, [{ id: "moonshotai.kimi-k3", name: "something else" }]).map((model) => model.id)).toEqual(["moonshotai.kimi-k3"]);
  expect(matchModels(prices, [{ id: "moonshot.kimi-k3-v1:0", name: "kimi k3" }])).toEqual([]);
});

test("Bedrock reads the older marketplace TokenCount usage types", () => {
  expect(parseUsageType("USE1-MP:USE1_CacheWrite1hInputTokenCount_Global-Units")).toEqual({
    kind: "cache_write", ttl: "1h", longContext: false, global: true, tier: "standard",
  });
  expect(parseUsageType("USE1-MP:USE1_InputTokenCount-Units")).toMatchObject({ kind: "input", global: false });
  expect(parseUsageType("USE1-MP:USE1_outputTokenCount_Global-Units")).toMatchObject({ kind: "output", global: true });
  expect(parseUsageType("USE1-MP:USE1_InputTokenCount_Global_Batch-Units")).toBeUndefined();
  expect(parseUsageType("USE1-MP:USE1_InputTokenCount_LatencyOptimized-Units")).toBeUndefined();
});

test("Bedrock compares AWS and lab names without punctuation, instruct, .0 or vendor prefixes", () => {
  expect(normalize("Qwen3 Coder 30B A3B")).toBe(normalize("qwen3-coder 30b-a3b instruct"));
  expect(normalize("Nova 2.0 Lite")).toBe(normalize("Nova 2 Lite"));
  expect(normalize("R1")).toBe(normalize("DeepSeek-R1"));
  expect(normalize("Pixtral Large 25.02")).toBe(normalize("Pixtral Large (25.02)"));
  expect(normalize("Llama 3.3 70B")).toBe(normalize("llama-3.3-70b-instruct"));
});

const mediaOffer = {
  products: {
    T: { sku: "T", attributes: { usagetype: "USE1-TitanEmbeddingV2-Text-input-tokens" } },
    E: { sku: "E", attributes: { model: "Embed English", usagetype: "USE1-MP:USE1_InputTokenCount-Units" } },
    M: { sku: "M", attributes: { model: "Embed Multilingual", usagetype: "USE1-MP:USE1_InputTokenCount-Units" } },
    I: { sku: "I", attributes: { model: "Embed English", usagetype: "USE1-MP:USE1_InputImageCount-Units" } },
  },
  terms: {
    OnDemand: Object.fromEntries(Object.entries({
      T: ["1K tokens", "0.00002"], E: ["1M tokens", "0.1"], M: ["1M tokens", "0.2"], I: ["Input Images", "0.0001"],
    }).map(([sku, [unit, usd]]) => [sku, { t: { priceDimensions: { d: { unit, pricePerUnit: { USD: usd } } } } }])),
  },
};

test("Bedrock prices media files from usage types, scoped to the AWS model when the usage type is shared", () => {
  const files: Record<string, MediaFile> = {
    "amazon.titan-embed-text-v2:0": { offer: "AmazonBedrock", region: "us-east-1", prices: { "cost.text.input.price": { usage: "TitanEmbeddingV2-Text-input-tokens", unit: "1k tokens", scale: 1000 } } },
    "cohere.embed-english-v3": {
      offer: "AmazonBedrockFoundationModels",
      region: "us-east-1",
      model: "Embed English",
      prices: {
        "cost.text.input.price": { usage: "MP:InputTokenCount-Units", unit: "1M tokens", scale: 1 },
        "cost.image.input.price": { usage: "MP:InputImageCount-Units", unit: "Input Images", scale: 1 },
      },
    },
    "cohere.embed-v4:0": { offer: "AmazonBedrockFoundationModels", region: "us-east-1", model: "Embed v4", prices: { "cost.text.input.price": { usage: "MP:InputTokenCount-Units", unit: "1M tokens", scale: 1 } } },
  };
  const rows = offerRows(mediaOffer);
  const models = mediaModels(new Map([["AmazonBedrock/us-east-1", rows], ["AmazonBedrockFoundationModels/us-east-1", rows]]), files);
  expect(models.map(({ id, prices, missing }) => [id, prices, missing.length])).toEqual([
    ["amazon.titan-embed-text-v2:0", { "cost.text.input.price": 0.02 }, 0],
    ["cohere.embed-english-v3", { "cost.text.input.price": 0.1, "cost.image.input.price": 0.0001 }, 0],
    ["cohere.embed-v4:0", {}, 1],
  ]);

  const file = { schema: 2, base_model: "cohere/embed-english-v3.0", cost: { text: { input: { price: 1 } }, image: { input: { unit: "image", price: 1 } } } };
  expect(buildMediaModel(models[1]!, file)?.v2).toEqual({
    schema: 2, base_model: "cohere/embed-english-v3.0", cost: { text: { input: { price: 0.1 } }, image: { input: { unit: "image", price: 0.0001 } } },
  });
  expect(file.cost.text.input.price).toBe(1);
  // A price missing from the list, or a file without the table it belongs in, leaves the file alone.
  expect(buildMediaModel(models[2]!, file)).toBeUndefined();
  expect(buildMediaModel(models[1]!, { schema: 2, cost: { text: { input: { price: 1 } } } })).toBeUndefined();
});

test("Bedrock prices Embed v4's in-Region, US and Global files from the one Embed v4 row", () => {
  const offer = {
    products: Object.fromEntries([["E", "Embed v4"], ["F", "Embed English"]].map(([sku, model]) => [sku, { sku, attributes: { model, usagetype: "USE1-MP:USE1_InputTokenCount-Units" } }])),
    terms: {
      OnDemand: Object.fromEntries(Object.entries({ E: "0.12", F: "0.1" }).map(([sku, usd]) => [sku, { t: { priceDimensions: { d: { unit: "1M tokens", pricePerUnit: { USD: usd } } } } }])),
    },
  };
  const ids = ["cohere.embed-v4:0", "us.cohere.embed-v4:0", "global.cohere.embed-v4:0"];
  const models = mediaModels(new Map([["AmazonBedrockFoundationModels/us-east-1", offerRows(offer)]]), Object.fromEntries(ids.map((id) => [id, MEDIA_FILES[id]!])));
  expect(models.map(({ id, prices, missing }) => [id, prices, missing.length])).toEqual(ids.map((id) => [id, { "cost.text.input.price": 0.12 }, 0]));
  const file = { schema: 2, v2_only: true, base_model: "cohere/embed-v4.0", cost: { text: { input: { price: 1 } } } };
  expect(buildMediaModel(models[2]!, file)?.v2).toEqual({ ...file, cost: { text: { input: { price: 0.12 } } } });
});

test("Bedrock prices Pegasus 1.5's US and Global profiles from their own rows", () => {
  const pegasus = {
    products: Object.fromEntries([
      ["V", "inputVideoSecond"], ["W", "inputVideoSecond_Global"], ["O", "outputTokenCount"], ["P", "outputTokenCount_Global"], ["Q", "OutputTokenCount"],
    ].map(([sku, usage]) => [sku, { sku, attributes: { model: sku === "Q" ? "Pegasus 1.2" : "TwelveLabs Pegasus 1.5", usagetype: `USE1-MP:USE1_${usage}-Units` } }])),
    terms: {
      OnDemand: Object.fromEntries(Object.entries({
        V: ["seconds", "0.00049"], W: ["seconds", "0.00045"], O: ["1M tokens", "7.5"], P: ["1M tokens", "7"], Q: ["1M tokens", "9"],
      }).map(([sku, [unit, usd]]) => [sku, { t: { priceDimensions: { d: { unit, pricePerUnit: { USD: usd } } } } }])),
    },
  };
  const files = Object.fromEntries(["us.twelvelabs.pegasus-1-5-v1:0", "global.twelvelabs.pegasus-1-5-v1:0"].map((id) => [id, MEDIA_FILES[id]!]));
  const models = mediaModels(new Map([["AmazonBedrockFoundationModels/us-east-1", offerRows(pegasus)]]), files);
  expect(models.map(({ id, prices, missing }) => [id, prices, missing.length])).toEqual([
    ["us.twelvelabs.pegasus-1-5-v1:0", { "cost.video.input.price": 0.00049, "cost.text.output.price": 7.5 }, 0],
    ["global.twelvelabs.pegasus-1-5-v1:0", { "cost.video.input.price": 0.00045, "cost.text.output.price": 7 }, 0],
  ]);
});

test("Bedrock prices Stability AI image models per image from their own usage types", () => {
  const rows: [string, string, string, string][] = [
    ["A", "SI-Ultra-V1", "USW2-MP:USW2_created_image_stable_image_ultra-Units", "0.14"],
    ["B", "SI-Ultra-V1", "USW2-MP:USW2_Created_image-Units", "0.14"],
    ["C", "SD3.5LargeV1", "USW2-MP:USW2_created_image-Units", "0.08"],
    ["D", "SD3LargeV1", "USW2-MP:USW2_created_image-Units", "0.07"],
    ["E", "Stability AI Image Services", "USE1-MP:USE1_created_image_inpaint-Units", "0.07"],
    ["F", "Stability AI Image Services", "USE1-MP:USE1_created_image_outpaint-Units", "0.06"],
    ["G", "Stability AI Image Services", "USE1-MP:USE1_CreatedImageOutpaint-Units", "0.06"],
  ];
  const offer = (prefix: string) => ({
    products: Object.fromEntries(rows.filter(([, , usage]) => usage.startsWith(prefix)).map(([sku, model, usagetype]) => [sku, { sku, attributes: { model, usagetype } }])),
    terms: { OnDemand: Object.fromEntries(rows.map(([sku, , , usd]) => [sku, { t: { priceDimensions: { d: { unit: "image", pricePerUnit: { USD: usd } } } } }])) },
  });
  const ids = ["stability.stable-image-ultra-v1:1", "stability.sd3-5-large-v1:0", "us.stability.stable-image-inpaint-v1:0", "us.stability.stable-outpaint-v1:0"];
  const models = mediaModels(
    new Map([["AmazonBedrockFoundationModels/us-west-2", offerRows(offer("USW2"))], ["AmazonBedrockFoundationModels/us-east-1", offerRows(offer("USE1"))]]),
    Object.fromEntries(ids.map((id) => [id, MEDIA_FILES[id]!])),
  );
  expect(models.map(({ id, prices, missing }) => [id, prices, missing.length])).toEqual([
    ["stability.stable-image-ultra-v1:1", { "cost.image.output.price": 0.14 }, 0],
    ["stability.sd3-5-large-v1:0", { "cost.image.output.price": 0.08 }, 0],
    ["us.stability.stable-image-inpaint-v1:0", { "cost.image.output.price": 0.07 }, 0],
    ["us.stability.stable-outpaint-v1:0", { "cost.image.output.price": 0.06 }, 0],
  ]);
  const file = { schema: 2, v2_only: true, base_model: "stabilityai/stable-image-ultra", cost: { image: { output: { unit: "image", price: 1 } } } };
  expect(buildMediaModel(models[0]!, file)?.v2).toEqual({ ...file, cost: { image: { output: { unit: "image", price: 0.14 } } } });
});

test("Bedrock prices files the us-east-1 offers leave unmatched from the us-west-2 offer, and only those", () => {
  const offerOf = (prefix: string, rows: [string, string, string, number][]) => ({
    products: Object.fromEntries(rows.map(([sku, model, usage]) => [sku, { sku, attributes: { model, usagetype: `${prefix}-${usage}` } }])),
    terms: { OnDemand: Object.fromEntries(rows.map(([sku, , , usd]) => [sku, { t: { priceDimensions: { d: { unit: "1K tokens", pricePerUnit: { USD: String(usd) } } } } }])) },
  });
  const east = offerPrices(offerOf("USE1", [
    ["A", "Qwen3 32B (dense)", "Qwen3-32B-input-tokens", 0.00015],
    ["B", "Qwen3 Coder 480B A35B", "qwen.qwen3-coder-480b-a35b-instruct-mantle-input-tokens-standard", 0.00045],
  ]));
  const west = offerPrices(offerOf("USW2", [
    ["C", "Qwen3 32B (dense)", "Qwen3-32B-input-tokens", 0.00099],
    ["D", "Qwen3 Coder 480B A35B", "Qwen3Coder-480B-A35B-input-tokens", 0.00045],
    ["E", "Qwen3 Coder 480B A35B", "Qwen3Coder-480B-A35B-output-tokens", 0.0018],
  ]));
  const files = [
    { id: "qwen.qwen3-32b-v1:0", name: normalize("Qwen3 32B (dense)") },
    { id: "qwen.qwen3-coder-480b-a35b-v1:0", name: normalize("Qwen3 Coder 480B A35B") },
  ];
  // us-east-1 only has a Mantle row for Coder 480B, which carries its own model ID, so the runtime file is unmatched there.
  expect(matchModels(east, files).map((model) => model.id)).toEqual(["qwen.qwen3-32b-v1:0"]);
  const models = matchWithFallback(east, west, files);
  expect(models.map((model) => [model.id, model.prices.map((row) => row.usd)])).toEqual([
    ["qwen.qwen3-32b-v1:0", [0.15]],
    ["qwen.qwen3-coder-480b-a35b-v1:0", [0.45, 1.8]],
  ]);
  const authored = { base_model: "alibaba/qwen3-coder-480b-a35b-instruct", cost: { input: 1, output: 1 } } as unknown as ExistingModel;
  expect((buildBedrockModel(models[1]!, authored) as unknown as ExistingModel).cost).toEqual({ input: 0.45, output: 1.8 });
});

function makeOffer(rows: [string, string, string, string, string][]) {
  return {
    products: Object.fromEntries(rows.map(([sku, model, usagetype]) => [sku, { sku, attributes: { model, usagetype } }])),
    terms: {
      OnDemand: Object.fromEntries(rows.map(([sku, , , unit, usd]) => [
        sku,
        { t: { priceDimensions: { d: { unit, pricePerUnit: { USD: usd } } } } },
      ])),
    },
  };
}

test("Bedrock detects genuinely new priced us-east-1 models and ignores matched, ignored, media, free and incomplete rows", () => {
  const fm = makeOffer([
    // New Marketplace model (regional + global standard prices).
    ["A1", "Claude Opus 5.7", "USE1-MP:USE1_input_tokens_standard-Units", "1M tokens", "5.5"],
    ["A2", "Claude Opus 5.7", "USE1-MP:USE1_input_tokens_global_standard-Units", "1M tokens", "5"],
    ["A3", "Claude Opus 5.7", "USE1-MP:USE1_output_tokens_standard-Units", "1M tokens", "27.5"],
    ["A4", "Claude Opus 5.7", "USE1-MP:USE1_output_tokens_global_standard-Units", "1M tokens", "25"],
    // Global-only new Marketplace model.
    ["G1", "OpenAI GPT-6.4 Luna", "USE1-MP:USE1_input_tokens_global_standard-Units", "1M tokens", "0.2"],
    ["G2", "OpenAI GPT-6.4 Luna", "USE1-MP:USE1_output_tokens_global_standard-Units", "1M tokens", "1"],
    // Existing local model matched by normalized name.
    ["E1", "OpenAI GPT-6.1 Sol", "USE1-MP:USE1_input_tokens_standard-Units", "1M tokens", "2.2"],
    ["E2", "OpenAI GPT-6.1 Sol", "USE1-MP:USE1_output_tokens_standard-Units", "1M tokens", "11"],
    // Ignored restricted / retired models.
    ["I1", "Claude Mythos 5.2", "USE1-MP:USE1_input_tokens_standard-Units", "1M tokens", "8.8"],
    ["I2", "Claude Mythos 5.2", "USE1-MP:USE1_output_tokens_standard-Units", "1M tokens", "44"],
    ["I3", "OpenAI Daybreak Red: GPT-6 Cyber", "USE1-MP:USE1_input_tokens_standard-Units", "1M tokens", "22"],
    ["I4", "OpenAI Daybreak Red: GPT-6 Cyber", "USE1-MP:USE1_output_tokens_standard-Units", "1M tokens", "110"],
    ["I5", "OpenAI Daybreak Red: GPT-6.2 Cyber", "USE1-MP:USE1_input_tokens_standard-Units", "1M tokens", "44"],
    ["I6", "OpenAI Daybreak Red: GPT-6.2 Cyber", "USE1-MP:USE1_output_tokens_standard-Units", "1M tokens", "220"],
    ["I7", "Command R", "USE1-MP:USE1_InputTokenCount-Units", "1M tokens", "0.5"],
    ["I8", "Command R", "USE1-MP:USE1_OutputTokenCount-Units", "1M tokens", "1.5"],
    // $0 placeholder, input-only, batch-only, long-context-only and provisioned-only models must be ignored.
    ["Z1", "Zero Placeholder", "USE1-MP:USE1_input_tokens_standard-Units", "1M tokens", "0"],
    ["Z2", "Zero Placeholder", "USE1-MP:USE1_output_tokens_standard-Units", "1M tokens", "0"],
    ["O1", "Input Only Model", "USE1-MP:USE1_input_tokens_standard-Units", "1M tokens", "1"],
    ["B1", "Batch Only Model", "USE1-MP:USE1_input_tokens_batch-Units", "1M tokens", "1"],
    ["B2", "Batch Only Model", "USE1-MP:USE1_output_tokens_batch-Units", "1M tokens", "5"],
    ["L1", "Long Context Only", "USE1-MP:USE1_input_tokens_long_ctx_standard-Units", "1M tokens", "4"],
    ["L2", "Long Context Only", "USE1-MP:USE1_output_tokens_long_ctx_standard-Units", "1M tokens", "20"],
    ["P1", "Provisioned Only", "USE1-ProvisionedThroughput", "hour", "20"],
  ]);

  const br = makeOffer([
    // New first-party display-slug model (CamelCase version slug must NOT be treated as a Bedrock model ID).
    ["N1", "Nova 3.0 Pro", "USE1-Nova3.0Pro-text-input-tokens", "1K tokens", "0.001"],
    ["N2", "Nova 3.0 Pro", "USE1-Nova3.0Pro-text-output-tokens", "1K tokens", "0.005"],
    // New first-party / Mantle model with a real Bedrock model ID in the usage type.
    ["K1", "Kimi K4", "USE1-moonshotai.kimi-k4-mantle-input-tokens-standard", "1K tokens", "0.002"],
    ["K2", "Kimi K4", "USE1-moonshotai.kimi-k4-mantle-output-tokens-standard", "1K tokens", "0.01"],
    // Existing local model matched by usageID stem on a global. route.
    ["R1", "Amazon Ergo 1.0", "USE1-amazon.ergo-1.0-mantle-input-tokens-global-standard", "1K tokens", "0.0005"],
    ["R2", "Amazon Ergo 1.0", "USE1-amazon.ergo-1.0-mantle-output-tokens-global-standard", "1K tokens", "0.0025"],
    // Existing media model handled by MEDIA_FILES (no `model` field on its MEDIA_FILES entry).
    ["S1", "Nova Sonic 2.0", "USE1-NovaSonic2.0-text-input-tokens", "1K tokens", "0.00033"],
    ["S2", "Nova Sonic 2.0", "USE1-NovaSonic2.0-text-output-tokens", "1K tokens", "0.00275"],
    // Ignored restricted preview and retired Nova model.
    ["V1", "Nova 2.0 Pro", "USE1-Nova2.0Pro-text-input-tokens", "1K tokens", "0.00125"],
    ["V2", "Nova 2.0 Pro", "USE1-Nova2.0Pro-text-output-tokens", "1K tokens", "0.01"],
    ["V3", "Nova Premier", "USE1-NovaPremier-input-tokens", "1K tokens", "0.0025"],
    ["V4", "Nova Premier", "USE1-NovaPremier-output-tokens", "1K tokens", "0.0125"],
  ]);

  const files = [
    { id: "openai.gpt-6.1-sol", name: normalize("GPT-6.1 Sol") },
    { id: "global.amazon.ergo-1.0", name: normalize("Ergo 1.0") },
    { id: "amazon.nova-2-sonic-v1:0", name: normalize("Nova 2 Sonic") },
  ];
  const rows = new Map([
    ["AmazonBedrockFoundationModels/us-east-1", offerRows(fm)],
    ["AmazonBedrock/us-east-1", offerRows(br)],
  ]);
  const mediaCovered = mediaCoveredOfferModels(rows, files);
  expect(mediaCovered.has("Nova Sonic 2.0")).toBe(true);

  const offersByName = new Map([
    ["AmazonBedrockFoundationModels", offerPrices(fm)],
    ["AmazonBedrock", offerPrices(br)],
  ]);
  const detected = unmatchedOfferModels(offersByName, files, mediaCovered);
  expect(detected).toEqual([
    {
      id: "Claude Opus 5.7",
      unmatched: {
        model: "Claude Opus 5.7",
        offers: ["AmazonBedrockFoundationModels"],
        usageIDs: [],
        input: [5, 5.5],
        output: [25, 27.5],
      },
    },
    {
      id: "moonshotai.kimi-k4",
      unmatched: {
        model: "Kimi K4",
        offers: ["AmazonBedrock"],
        usageIDs: ["moonshotai.kimi-k4"],
        input: [2],
        output: [10],
      },
    },
    {
      id: "Nova 3.0 Pro",
      unmatched: {
        model: "Nova 3.0 Pro",
        offers: ["AmazonBedrock"],
        usageIDs: [],
        input: [1],
        output: [5],
      },
    },
    {
      id: "OpenAI GPT-6.4 Luna",
      unmatched: {
        model: "OpenAI GPT-6.4 Luna",
        offers: ["AmazonBedrockFoundationModels"],
        usageIDs: [],
        input: [0.2],
        output: [1],
      },
    },
  ]);

  // Removing the local Nova Sonic 2.0 file stops mediaCoveredOfferModels from suppressing it.
  const withoutSonic = files.filter((file) => file.id !== "amazon.nova-2-sonic-v1:0");
  expect(mediaCoveredOfferModels(rows, withoutSonic).has("Nova Sonic 2.0")).toBe(false);
  expect(unmatchedOfferModels(offersByName, withoutSonic, mediaCoveredOfferModels(rows, withoutSonic)).map((m) => m.id))
    .toContain("Nova Sonic 2.0");

  // Every ignored entry has a non-empty reason string.
  for (const [model, reason] of Object.entries(IGNORED_OFFER_MODELS)) {
    expect(model.length).toBeGreaterThan(0);
    expect(reason.trim().length).toBeGreaterThan(0);
  }
});

test("Bedrock sync reports new priced offer models through missingModelID and openMissingModelIssues without false positives", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "bedrock-missing-detect-"));
  const modelsDir = path.join(dir, "providers", "amazon-bedrock", "models");
  await mkdir(modelsDir, { recursive: true });
  await Bun.write(
    path.join(dir, "providers", "amazon-bedrock", "provider.toml"),
    'name = "Amazon Bedrock"\nnpm = "@ai-sdk/amazon-bedrock"\nenv = ["AWS_REGION"]\ndoc = "https://aws.amazon.com/bedrock/"\n',
  );
  // Existing complete local model (matched and updated by sync).
  const existingSol = path.join(modelsDir, "openai.gpt-6.1-sol.toml");
  await Bun.write(
    existingSol,
    [
      "schema = 2",
      'name = "GPT-6.1 Sol"',
      'description = "Test model"',
      "open_weights = false",
      'release_date = "2026-01-01"',
      "",
      "[modalities]",
      'input = ["text"]',
      'output = ["text"]',
      "",
      "[capabilities]",
      "tools = { supported = true }",
      "reasoning = { supported = false }",
      "temperature = true",
      "top_p = true",
      "top_k = false",
      "",
      "[limit]",
      "context = 128000",
      "output = 16384",
      "",
      "[cost.text.input]",
      "price = 2.2",
      "",
      "[cost.text.output]",
      "price = 11",
      "",
    ].join("\n"),
  );
  // Existing local model whose offer rows lack an output price, so buildBedrockModel returns undefined.
  // Must NOT be reported as a missing model!
  const incompleteLocal = path.join(modelsDir, "qwen.qwen3-next-80b-a3b.toml");
  await Bun.write(
    incompleteLocal,
    [
      "schema = 2",
      'name = "Qwen3 Next 80B A3B"',
      'description = "Test model"',
      "open_weights = true",
      'release_date = "2026-01-01"',
      "",
      "[modalities]",
      'input = ["text"]',
      'output = ["text"]',
      "",
      "[capabilities]",
      "tools = { supported = true }",
      "reasoning = { supported = false }",
      "temperature = true",
      "top_p = true",
      "top_k = false",
      "",
      "[limit]",
      "context = 128000",
      "output = 16384",
      "",
      "[cost.text.input]",
      "price = 0.14",
      "",
      "[cost.text.output]",
      "price = 1.2",
      "",
    ].join("\n"),
  );

  const emptyOffer = { products: {}, terms: { OnDemand: {} } };
  const fmEast = makeOffer([
    ["S1", "OpenAI GPT-6.1 Sol", "USE1-MP:USE1_input_tokens_standard-Units", "1M tokens", "2.2"],
    ["S2", "OpenAI GPT-6.1 Sol", "USE1-MP:USE1_output_tokens_standard-Units", "1M tokens", "11"],
    // Genuinely new priced Marketplace model.
    ["N1", "Claude Opus 5.7", "USE1-MP:USE1_input_tokens_standard-Units", "1M tokens", "5.5"],
    ["N2", "Claude Opus 5.7", "USE1-MP:USE1_output_tokens_standard-Units", "1M tokens", "27.5"],
    // Restricted model in IGNORED_OFFER_MODELS.
    ["M1", "Claude Mythos 5.2", "USE1-MP:USE1_input_tokens_standard-Units", "1M tokens", "8.8"],
    ["M2", "Claude Mythos 5.2", "USE1-MP:USE1_output_tokens_standard-Units", "1M tokens", "44"],
  ]);
  const brEast = makeOffer([
    // Incomplete rows for existing local model (input only -> buildBedrockModel returns undefined).
    ["Q1", "Qwen3 Next 80B A3B", "USE1-Qwen3Next-80B-A3B-input-tokens", "1K tokens", "0.00014"],
    // Genuinely new priced Amazon model + Mantle model.
    ["B1", "Nova 3", "USE1-Nova3-input-tokens", "1K tokens", "0.0005"],
    ["B2", "Nova 3", "USE1-Nova3-output-tokens", "1K tokens", "0.0025"],
    ["K1", "Kimi K4", "USE1-moonshotai.kimi-k4-mantle-input-tokens-standard", "1K tokens", "0.002"],
    ["K2", "Kimi K4", "USE1-moonshotai.kimi-k4-mantle-output-tokens-standard", "1K tokens", "0.01"],
  ]);

  const raw = {
    offers: {
      "AmazonBedrockFoundationModels/us-east-1": fmEast,
      "AmazonBedrockFoundationModels/us-west-2": emptyOffer,
      "AmazonBedrock/us-east-1": brEast,
      "AmazonBedrock/us-west-2": emptyOffer,
    },
    files: [
      { id: "openai.gpt-6.1-sol", name: normalize("GPT-6.1 Sol") },
      { id: "qwen.qwen3-next-80b-a3b", name: normalize("Qwen3 Next 80B A3B") },
    ],
  };

  // Direct hook checks.
  const parsed = amazonBedrock.parseModels(raw);
  const unmatched = parsed.filter((model) => "unmatched" in model);
  expect(unmatched.map((model) => amazonBedrock.missingModelID(model))).toEqual([
    "Claude Opus 5.7",
    "moonshotai.kimi-k4",
    "Nova 3",
  ]);
  expect(parsed.map((model) => amazonBedrock.sourceID(model)).every((id) => id === undefined)).toBe(true);
  expect(parsed.filter((model) => !("unmatched" in model)).every((model) => amazonBedrock.missingModelID(model) === undefined)).toBe(true);
  const notices = amazonBedrock.sourceNotices(unmatched);
  expect(notices).toEqual([
    'Bedrock price list (AmazonBedrockFoundationModels) has priced token rows no local file uses ("Claude Opus 5.7"; in=$5.5/1M, out=$27.5/1M); add model files or list "Claude Opus 5.7" in IGNORED_OFFER_MODELS.',
    'Bedrock price list (AmazonBedrock) has priced token rows no local file uses ("Kimi K4" (IDs: moonshotai.kimi-k4); in=$2/1M, out=$10/1M); add model files or list "Kimi K4" in IGNORED_OFFER_MODELS.',
    'Bedrock price list (AmazonBedrock) has priced token rows no local file uses ("Nova 3"; in=$0.5/1M, out=$2.5/1M); add model files or list "Nova 3" in IGNORED_OFFER_MODELS.',
  ]);

  // End-to-end syncProvider check: opens missing-model issues ONLY for the 3 new models, never for incomplete local files.
  const issues = spyOn(missingIssues, "openMissingModelIssues").mockResolvedValue([
    "Would open GitHub issue for missing model `Claude Opus 5.7` (`[missing-model] amazon-bedrock: Claude Opus 5.7`)",
  ]);
  const provider = {
    ...amazonBedrock,
    modelsDir,
    async fetchModels() {
      return raw;
    },
  };

  try {
    const result = await syncProvider(provider, { dryRun: true, openIssues: true });
    expect(result).toMatchObject({ created: 0, updated: 0, deleted: 0, unchanged: 2 });
    expect(issues).toHaveBeenCalledTimes(1);
    expect(issues.mock.calls[0]?.[0]).toEqual({ id: "amazon-bedrock", name: "Amazon Bedrock", modelsDir });
    expect(issues.mock.calls[0]?.[1]).toEqual(["Claude Opus 5.7", "moonshotai.kimi-k4", "Nova 3"]);
    expect(issues.mock.calls[0]?.[2]).toEqual({ dryRun: true, reasons: {} });
  } finally {
    issues.mockRestore();
    await rm(dir, { recursive: true, force: true });
  }
});
