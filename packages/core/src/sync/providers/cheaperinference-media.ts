import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

import type { AuthoredModelV2, CostV2, CostWhenV2, LabModelV2, OutputCostV2 } from "../../schema-v2.js";
import type { SyncedV2Model } from "../index.js";

const decimal = z.string().regex(/^\d+(?:\.\d+)?$/).max(64);
const scope = z.object({
  model: z.string(), protocol: z.string(), serviceTier: z.string(), pricingVariant: z.string(), zdr: z.boolean(),
}).passthrough();
const tier = z.object({
  minContext: z.number().int().nonnegative(),
  rates: z.record(decimal),
});

export const mediaRow = z.object({
  id: z.string().min(1),
  provider_name: z.string().nullable(),
  aliases: z.array(z.string()).default([]),
  model_type: z.enum(["embedding", "rerank", "speech", "transcription", "decision", "realtime", "image", "video", "extraction"]),
  endpoint: z.string(),
  supported_endpoints: z.array(z.string()),
  features: z.array(z.string()),
  supports_reasoning: z.boolean(),
  context_length: z.number().int().positive().nullable(),
  max_output_tokens: z.number().int().positive().nullable(),
  default_pricing_scope: scope,
  pricing_scopes: z.array(z.object({ scope, tiers: z.unknown() })),
  media_prices: z.record(decimal).default({}),
});
export type MediaRow = z.infer<typeof mediaRow>;

const noSdk = { aisdk: "none", opencodeai: "none" };
const socket = { base_url: "wss://api.cheaperinference.com/v1", sdk: noSdk };

// Endpoint formats: https://www.cheaperinference.com/docs#api-reference
// The default Chat Completions SDK does not apply to these APIs.
function mediaApi(row: MediaRow): AuthoredModelV2["api"] {
  if (!row.supported_endpoints.includes(row.endpoint)) return;
  switch (row.model_type) {
    case "embedding":
      if (row.endpoint === "/v1/embeddings") return { embeddings: { sdk: { opencodeai: "@opencode/ai/providers/openai-compatible/embeddings" } } };
      break;
    case "rerank":
      if (row.endpoint === "/v1/rerank") return { rerank: { sdk: { aisdk: "@ai-sdk/cohere", opencodeai: "none" } } };
      break;
    case "extraction":
      if (row.endpoint === "/v1/extractions") return { extractions: { path: "/extractions", sdk: noSdk } };
      break;
    case "decision":
      if (row.endpoint === "/v1/decisions") return { decisions: { sdk: { aisdk: "@ai-sdk/openai", opencodeai: "none" } } };
      break;
    case "image": {
      const sdk = { opencodeai: "@opencode/ai/providers/openai-compatible/images" };
      if (row.endpoint === "/v1/images/generations") return { images: { sdk } };
      if (row.endpoint === "/v1/images/edits") return { images: { sdk, path: "/images/edits" } };
      break;
    }
    case "video":
      if (row.endpoint === "/v1/videos/generations") return { videos: { path: "/videos/generations", sdk: noSdk } };
      break;
    case "speech":
      if (row.endpoint === "/v1/audio/speech") return { speech: { sdk: {
        aisdk: "@ai-sdk/openai", opencodeai: "@opencode/ai/providers/openai-compatible/speech",
      } } };
      break;
    case "transcription":
      if (row.endpoint === "/v1/audio/transcriptions") return { transcriptions: { sdk: {
        aisdk: "@ai-sdk/openai", opencodeai: "@opencode/ai/providers/openai-compatible/transcriptions",
      } } };
      break;
    case "realtime":
      if (row.endpoint === "/v1/realtime") return row.id.startsWith("gpt-live-")
        ? { live: { ...socket, path: "/live/sessions" } } : { realtime: socket };
      break;
  }
}

// The label is a combination such as 720P+AUDIO or PRO+AUDIO+VOICE_CONTROL.
// Only translate known dimensions. In particular a +JOB price is not per second.
function condition(label: string): CostWhenV2 | undefined {
  const when: CostWhenV2 = {};
  for (const key of label.toLowerCase().split("+")) {
    if (/^\d+(?:\.\d+)?(?:p|k|x\d+)$/.test(key)) when.resolution = { equals: key };
    else if (/^\d+mp$/.test(key)) when.megapixels = { equals: parseInt(key, 10) };
    else if (key === "over_2610000px") when.megapixels = { gt: 2.61 };
    else if (key === "audio") when.generate_audio = { equals: true };
    else if (key === "voice_control") when.voice_control = { equals: true };
    else if (key === "video_input") when.input_video = { equals: true };
    else if (key === "low") when.quality = { equals: key };
    else if (key === "vector_illustration") when.style = { equals: key };
    else if (["std", "pro", "draft", "fast", "image_to_video", "text_to_video", "reference_to_video"].includes(key)) {
      when.mode = { equals: key };
    } else return;
  }
  return when;
}

function perUnit(row: MediaRow, unit: "image" | "megapixel" | "second", rate: string): OutputCostV2 {
  const overrides = Object.entries(row.media_prices).flatMap(([label, amount]) => {
    const when = condition(label);
    return when ? [{ when, price: Number(amount) }] : [];
  });
  // A more specific combination must win over a resolution alone.
  overrides.sort((a, b) => Object.keys(b.when).length - Object.keys(a.when).length);
  return { unit, price: Number(rate), ...(overrides.length && { overrides }) };
}

// The scoped quote carries unrounded rates in dollars per individual unit.
// The summary fields alone cannot distinguish text, audio and image tokens.
const million = (value: string) => Number(value + "e6");
function mediaPricing(row: MediaRow, previous?: Partial<AuthoredModelV2>) {
  const selected = row.default_pricing_scope;
  if (selected.zdr || selected.serviceTier !== "standard" || selected.model !== row.id) return;
  const quotes = row.pricing_scopes.filter(q => isDeepStrictEqual(q.scope, selected));
  if (quotes.length !== 1) throw new Error("Missing or ambiguous media quote for " + row.id);
  const tiers = z.array(tier).parse(quotes[0]!.tiers);
  const base = tiers.filter(t => t.minContext === 0);
  if (base.length !== 1 || new Set(tiers.map(t => t.minContext)).size !== tiers.length) throw new Error("Invalid media quote for " + row.id);
  const rates = base[0]!.rates;
  const cost: CostV2 = {};
  const metadata = { ...previous?.metadata };
  delete metadata.usd_per_request;
  delete metadata.usd_per_search_unit;
  delete metadata.usd_per_client_message;
  // Neither jobs nor search units are token prices. Keep the published rate
  // outside [cost] until the catalog has units for those dimensions.
  if (rates.requests !== undefined) {
    if (row.model_type === "realtime") metadata.usd_per_client_message = Number(rates.requests);
    else metadata.usd_per_request = Number(rates.requests);
  }
  if (rates.search_units !== undefined) metadata.usd_per_search_unit = Number(rates.search_units);
  if (rates.input_tokens !== undefined) {
    const cache = row.features.includes("implicit-caching") && rates.cache_read_tokens !== undefined
      ? { read: million(rates.cache_read_tokens) } : undefined;
    // Embeddings can price a batch of inputs beyond the per-item context.
    const overrides = tiers.filter(t => t.minContext > 0 && t.rates.input_tokens !== undefined)
      .sort((a, b) => a.minContext - b.minContext)
      .map(t => ({ when: { context: { gt: t.minContext - 1 } }, price: million(t.rates.input_tokens!) }));
    const input = { price: million(rates.input_tokens), ...(cache && { cache }), ...(overrides.length && { overrides }) };
    cost.text = { input };
    if (row.model_type === "transcription") cost.audio = { input };
  }
  if (rates.output_tokens !== undefined) {
    const output = { price: million(rates.output_tokens) };
    if (row.model_type === "speech") cost.audio = { output };
    else (cost.text ??= {}).output = output;
  }
  if (rates.characters !== undefined) cost.text = { input: { unit: "character", price: million(rates.characters) } };
  if (rates.audio_input_tokens !== undefined) (cost.audio ??= {}).input = { price: million(rates.audio_input_tokens) };
  if (rates.audio_output_tokens !== undefined) (cost.audio ??= {}).output = { price: million(rates.audio_output_tokens) };
  if (rates.audio_seconds !== undefined) (cost.audio ??= {}).input = { unit: "second", price: Number(rates.audio_seconds) };
  if (rates.seconds !== undefined) {
    if (row.model_type === "video") cost.video = { output: perUnit(row, "second", rates.seconds) };
    else if (row.model_type === "speech") cost.audio = { output: { unit: "second", price: Number(rates.seconds) } };
    else if (row.model_type === "realtime") cost.audio = { input: { unit: "second", price: Number(rates.seconds) } };
  }
  if (rates.image_input_tokens !== undefined) (cost.image ??= {}).input = { price: million(rates.image_input_tokens) };
  if (rates.images !== undefined) (cost.image ??= {}).output = perUnit(row, "image", rates.images);
  else if (rates.megapixels !== undefined) (cost.image ??= {}).output = perUnit(row, "megapixel", rates.megapixels);
  else if (rates.image_output_tokens !== undefined) (cost.image ??= {}).output = { price: million(rates.image_output_tokens) };
  if (!Object.keys(cost).length && rates.requests === undefined && rates.search_units === undefined) return;
  if (previous?.cost?.web_search) cost.web_search = previous.cost.web_search;
  if (previous?.cost?.multipliers) cost.multipliers = previous.cost.multipliers;
  return {
    cost: Object.keys(cost).length ? cost : undefined,
    metadata: Object.keys(metadata).length ? metadata : undefined,
  };
}

function mediaOverrides(row: MediaRow, lab: LabModelV2) {
  const fields: Partial<AuthoredModelV2> = {};
  // This BGE-M3 route has a 512-token input window, while the 8k route
  // serves the full lab context. Neither cap represents vector dimensions.
  const context = row.id === "bge-m3-multi" ? row.max_output_tokens : row.context_length;
  if (context && lab.limit.context && context < lab.limit.context) {
    fields.limit = { context };
    if (lab.limit.input && lab.limit.input > context) fields.limit.input = context;
    if (lab.modalities.output.includes("text") && lab.limit.output && lab.limit.output > context) fields.limit.output = context;
  }
  if (row.id === "bge-m3-multi") fields.name = lab.name + " (Multi)";
  if (row.id === "bge-m3-multi-8k") fields.name = lab.name + " (Multi 8K)";
  if (row.id === "decision-1.1") fields.name = lab.name + " (decision-1.1)";
  // An image generator without editing or image input cannot accept the
  // source images supported on the lab's own API.
  if (row.model_type === "image" && !row.supported_endpoints.includes("/v1/images/edits")
    && !row.features.includes("image-input") && lab.modalities.input.includes("text") && lab.modalities.input.length > 1) {
    fields.modalities = { input: ["text"], output: lab.modalities.output };
  }
  // The Venice speech route serves MP3, while the lab publishes WAV.
  // https://github.com/veniceai/skills/blob/main/skills/venice-audio-speech/SKILL.md
  if (row.id === "tts-qwen3-0-6b" || row.id === "tts-qwen3-1-7b") {
    fields.modalities = { ...lab.modalities, output: ["audio/mpeg"] };
  }
  if (row.model_type !== "video") return fields;

  // Several routes expose only one of the base model's input modes.
  const suffix = row.id.match(/-(t2v|i2v|r2v|motion-control)(-flash|-preview)?$/);
  if (!suffix) return fields;
  const label = suffix[1] === "t2v" ? "Text to video" : suffix[1] === "i2v" ? "Image to video"
    : suffix[1] === "r2v" ? "Reference to video" : "Motion control";
  fields.name = lab.name + " (" + label + (suffix[2] === "-flash" ? ", Flash" : "") + ")";
  const input = lab.modalities.input.filter(m => {
    if (suffix[1] === "t2v") return !m.startsWith("image") && !m.startsWith("video");
    if (suffix[1] === "i2v") return !m.startsWith("video");
    return true;
  });
  // providers/vercel/models/klingai/kling-v3.0-motion-control.toml
  if (row.id === "kling-v3.0-motion-control" && !input.some(m => m.startsWith("video"))) {
    input.push("video/mp4", "video/quicktime");
  }
  if (input.length && input.length !== lab.modalities.input.length) fields.modalities = { ...lab.modalities, input };
  return fields;
}

export function translateMedia(row: MediaRow, base: string | undefined, lab: LabModelV2, old?: Record<string, unknown>): SyncedV2Model | undefined {
  const type = row.model_type === "rerank" ? "reranking" : row.model_type;
  if (type !== lab.type && !(type === "speech" && lab.type === "audio")) return;
  const api = mediaApi(row);
  if (!api) return;
  const previous = old as Partial<AuthoredModelV2> | undefined;
  const pricing = mediaPricing(row, previous);
  if (!pricing) return;
  // A documented host-specific alias has a full authored model. Never
  // generate one from the API alone or replace its identity with a guess.
  if (!base) return old ? { id: row.id, v2: { ...old, ...pricing } } : undefined;
  const capabilities: AuthoredModelV2["capabilities"] = {};
  let header = "# Default USD rates: https://api.cheaperinference.com/public/models\n"
    + "# API: https://www.cheaperinference.com/docs#api-reference\n";
  if (lab.capabilities.reasoning.supported && !previous?.capabilities?.reasoning) {
    if (!row.supports_reasoning) capabilities.reasoning = { supported: false };
    else {
      const effort: Record<string, ("low" | "high" | "minimal" | "medium" | "none")[]> = {
        "google/gemini-3.1-flash-image": ["minimal", "high"],
        "google/gemini-3.1-flash-lite-image": ["minimal", "high"],
        "google/gemini-nano-banana-3": ["minimal", "medium", "high"],
        "xai/grok-voice-3.0": ["none", "high"],
      };
      if (!effort[base]) return;
      capabilities.reasoning = { supported: true, effort: effort[base] };
      header += "# Reasoning controls: providers/" + base.replace("/", "/models/") + ".toml\n";
    }
  }
  if (row.features.includes("implicit-caching")) capabilities.cache = { implicit: true };
  return {
    id: row.id,
    header,
    v2: {
      schema: 2, v2_only: true, base_model: base, api,
      ...mediaOverrides(row, lab),
      ...(Object.keys(capabilities).length && { capabilities }),
      ...old,
      ...pricing,
    },
  };
}
