import { expect, test } from "bun:test";

import { formatModelV2 } from "../src/model-file-v2.js";
import { AuthoredModelV2, type LabModelV2 } from "../src/schema-v2.js";
import { mediaRow, translateMedia, type MediaRow } from "../src/sync/providers/cheaperinference-media.js";
import { cheaperinference } from "../src/sync/providers/cheaperinference.js";

function quote(type: MediaRow["model_type"], path: string, rates: Record<string, string>, id = "sample") {
  const scope = { model: id, protocol: path.replaceAll("/", "_"), serviceTier: "standard", pricingVariant: "default", zdr: false };
  return mediaRow.parse({
    id, provider_name: "Example", model_type: type, features: [], supports_reasoning: false,
    context_length: null, max_output_tokens: null, endpoint: "/v1/" + path, supported_endpoints: ["/v1/" + path],
    default_pricing_scope: scope,
    pricing_scopes: [
      { scope: { ...scope, serviceTier: "batch" }, tiers: null },
      { scope: { ...scope, zdr: true }, tiers: [{ minContext: 0, rates: { input_tokens: "1" } }] },
      { scope, tiers: [{ minContext: 0, rates }] },
    ],
  });
}

function translate(row: MediaRow, old?: Record<string, unknown>, type = row.model_type === "rerank" ? "reranking" : row.model_type) {
  const lab = {
    type, name: "Test", limit: { context: 8192 }, modalities: { input: ["text", "image/jpeg"], output: ["text"] },
    capabilities: { reasoning: { supported: false } },
  } as LabModelV2;
  const entry = translateMedia(row, "maker/" + row.id, lab, old);
  if (!entry) return;
  const doc = Bun.TOML.parse(formatModelV2(entry.v2)) as Record<string, unknown>;
  const { schema, ...fields } = doc;
  expect(schema).toBe(2);
  expect(doc.v2_only).toBe(true);
  return AuthoredModelV2.parse({ id: entry.id, ...fields });
}

test("media uses the exact standard scope and preserves unrelated authored metadata", () => {
  const row = quote("embedding", "embeddings", { input_tokens: "0.00000000495" });
  const selected = row.pricing_scopes[2]!;
  selected.tiers = [
    { minContext: 513, rates: { input_tokens: "0.00000000572" } },
    { minContext: 0, rates: { input_tokens: "0.00000000495" } },
  ];
  const result = translate(row, { metadata: { tag: "manual" } })!;
  expect(result.api?.embeddings?.sdk?.opencodeai).toBe("@opencode/ai/providers/openai-compatible/embeddings");
  expect(result.metadata).toEqual({ tag: "manual" });
  expect(result.cost?.text?.input).toEqual({
    price: 0.00495, overrides: [{ when: { context: { gt: 512 } }, price: 0.00572 }],
  });
  expect(translate(row, result)?.cost).toEqual(result.cost);
  expect(() => translate({ ...row, pricing_scopes: [] })).toThrow("media quote");
  expect(() => translate({ ...row, pricing_scopes: [selected, selected] })).toThrow("media quote");
  expect(translate({ ...row, supported_endpoints: ["/v1/chat/completions"] })).toBeUndefined();
  expect(translate({ ...row, default_pricing_scope: { ...row.default_pricing_scope, zdr: true } })).toBeUndefined();
  expect(translate(row, undefined, "video")).toBeUndefined();
  selected.tiers = [{ minContext: 0, rates: { input_tokens: "" } }];
  expect(() => translate(row)).toThrow();
});

test("separates image editing, token pricing, generation units and output sizes", () => {
  const edit = quote("image", "images/edits", { images: "0.026" });
  const edited = translate({ ...edit, media_prices: { "2MP": "0.03" } })!;
  expect(edited.api?.images?.path).toBe("/images/edits");
  expect(edited.cost?.image?.output).toEqual({
    unit: "image", price: 0.026, overrides: [{ when: { megapixels: { equals: 2 } }, price: 0.03 }],
  });
  const mixed = quote("image", "images/generations", {
    input_tokens: "0.000004", output_tokens: "0.00002", image_input_tokens: "0.000007", image_output_tokens: "0.00003",
  });
  expect(translate(mixed)?.modalities?.input).toEqual(["text"]);
  expect(translate(mixed)?.cost).toEqual({
    text: { input: { price: 4 }, output: { price: 20 } },
    image: { input: { price: 7 }, output: { price: 30 } },
  });
});

test("video prices distinguish seconds, audio variants and flat jobs", () => {
  const row = quote("video", "videos/generations", { seconds: "0.12" });
  const result = translate({ ...row, media_prices: { "720P": "0.1", "720P+AUDIO": "0.15", "STD+JOB": "3" } })!;
  expect(result.api?.videos?.path).toBe("/videos/generations");
  expect(result.cost?.video?.output).toEqual({
    unit: "second", price: 0.12, overrides: [
      { when: { resolution: { equals: "720p" }, generate_audio: { equals: true } }, price: 0.15 },
      { when: { resolution: { equals: "720p" } }, price: 0.1 },
    ],
  });
  const job = translate(quote("video", "videos/generations", { requests: "0.8" }))!;
  expect(job.metadata?.usd_per_request).toBe(0.8);
  expect(job.cost).toBeUndefined();
});

test("transcription and TTS keep audio and character rates in the correct direction", () => {
  expect(translate(quote("speech", "audio/speech", { characters: "0.000015" }))?.cost?.text?.input)
    .toEqual({ unit: "character", price: 15 });
  expect(translate(quote("speech", "audio/speech", { seconds: "0.002475" }), undefined, "audio")?.cost?.audio?.output)
    .toEqual({ unit: "second", price: 0.002475 });
  expect(translate(quote("speech", "audio/speech", { input_tokens: "0.0000005", output_tokens: "0.000006" }))?.cost)
    .toEqual({ text: { input: { price: 0.5 } }, audio: { output: { price: 6 } } });
  expect(translate(quote("transcription", "audio/transcriptions", { audio_seconds: "0.000099" }))?.cost?.audio?.input)
    .toEqual({ unit: "second", price: 0.000099 });
  expect(translate(quote("transcription", "audio/transcriptions", { input_tokens: "0.000002", output_tokens: "0.00001" }))?.cost)
    .toMatchObject({ audio: { input: { price: 2 } }, text: { output: { price: 10 } } });
});

test("realtime audio and text token rates stay separate from Live session seconds", () => {
  const voice = translate(quote("realtime", "realtime", {
    input_tokens: "0.000004", output_tokens: "0.000024", audio_input_tokens: "0.000032", audio_output_tokens: "0.000064",
  }))!;
  expect(voice.api?.realtime?.base_url).toBe("wss://api.cheaperinference.com/v1");
  expect(voice.cost).toEqual({
    text: { input: { price: 4 }, output: { price: 24 } }, audio: { input: { price: 32 }, output: { price: 64 } },
  });
  const live = translate(quote("realtime", "realtime", { seconds: "0.0008" }, "gpt-live-1"))!;
  expect(live.api?.live?.path).toBe("/live/sessions");
  expect(live.cost?.audio?.input).toEqual({ unit: "second", price: 0.0008 });
});

test("decisions, extractions and rerankers publish only supported units as costs", () => {
  const tokens = { input_tokens: "0.00000009", output_tokens: "0" };
  const dec = translate(quote("decision", "decisions", tokens))!;
  expect(dec.api?.decisions?.sdk?.aisdk).toBe("@ai-sdk/openai");
  expect(dec.cost?.text).toEqual({ input: { price: 0.09 }, output: { price: 0 } });
  const extraction = translate(quote("extraction", "extractions", tokens))!;
  expect(extraction.api?.extractions?.path).toBe("/extractions");
  expect(extraction.cost).toEqual(dec.cost);
  const ranker = translate(quote("rerank", "rerank", { search_units: "0.00099" }))!;
  expect(ranker.api?.rerank?.sdk?.aisdk).toBe("@ai-sdk/cohere");
  expect(ranker.metadata?.usd_per_search_unit).toBe(0.00099);
  expect(ranker.cost).toBeUndefined();
});

test("video route names and context windows are host-specific", () => {
  const shortroute = quote("embedding", "embeddings", { input_tokens: "0.000001" }, "bge-m3-multi");
  expect(translate({ ...shortroute, max_output_tokens: 512 })?.limit).toEqual({ context: 512 });
  const motion = quote("video", "videos/generations", { seconds: "0.1" }, "kling-v3.0-motion-control");
  expect(translate(motion)?.modalities?.input).toContain("video/mp4");
  const text = translate({ ...motion, id: "kling-v3.0-t2v" });
  expect(text).toBeUndefined(); // scope belongs to a different route
  const t2v = quote("video", "videos/generations", { seconds: "0.09" }, "kling-v3.0-t2v");
  expect(translate(t2v)?.modalities?.input).toEqual(["text"]);
  expect(translate(t2v)?.name).toContain("Text to video");
});

test("a host-only alias refreshes its price without losing its inline identity", () => {
  const row = quote("video", "videos/generations", { seconds: "0.2" }, "venice-video-gen");
  const inline = { schema: 2, v2_only: true, type: "video", name: "Venice Video" };
  const lab = { type: "video" } as LabModelV2;
  expect(translateMedia(row, undefined, lab)).toBeUndefined();
  const changed = translateMedia(row, undefined, lab, inline)!;
  expect(changed.v2.base_model).toBeUndefined();
  expect(changed.v2).toMatchObject({ ...inline, cost: { video: { output: { unit: "second", price: 0.2 } } } });
});

test("a standalone transcription route refreshes its per-second price only for its own API type", () => {
  const row = quote("transcription", "audio/transcriptions", { audio_seconds: "0.000019" }, "venice-xai-stt-v1");
  const doc = { schema: 2, v2_only: true, type: "transcription", name: "Venice xAI STT v1" };
  const context = { existing: () => undefined, authored: () => undefined, v2: () => doc };
  expect(cheaperinference.translateModel(row, context)?.v2).toMatchObject({
    ...doc, cost: { audio: { input: { unit: "second", price: 0.000019 } } },
  });
  expect(cheaperinference.translateModel({ ...row, model_type: "video" }, context)).toBeUndefined();
});
