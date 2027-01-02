import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

import type { SyncProvider, SyncedV2Model } from "../index.js";

export const HIPS_ENDPOINT = "https://hips.com/api/models";
const catalogRoot = fileURLToPath(new URL("../../../../../", import.meta.url));

// HIPS model IDs and their lab files. A live model missing here is reported as missing.
const baseModels: Record<string, string> = {
  "deepseek-v4-pro": "deepseek/deepseek-v4-pro",
  "deepseek-v4-pro-0813": "deepseek/deepseek-v4-pro-0813",
  "deepseek-v4.1-flash": "deepseek/deepseek-v4.1-flash",
  "deepseek-v4.1-flash-1017": "deepseek/deepseek-v4.1-flash-1017",
  "deepseek-v4.1-flash-1214": "deepseek/deepseek-v4.1-flash-1214",
  "devstral-small-2-24b-instruct-2512": "mistral/devstral-small-2",
  "gemma-4-31b-it": "google/gemma-4-31b-it",
  "gemma-4-e4b-it-8b": "google/gemma-4-E4B-it",
  "glm-5.3": "zhipuai/glm-5.3",
  "glm-5.4": "zhipuai/glm-5.4",
  "gpt-oss-120b": "openai/gpt-oss-120b",
  "gpt-oss-20b": "openai/gpt-oss-20b",
  "granite-4.2-8b": "ibm/granite-4.2-8b",
  "kimi-k3.1-pro": "moonshotai/kimi-k3.1-pro",
  "mimo-v2.6-pro": "xiaomi/mimo-v2.6-pro",
  "ministral-3-14b-instruct-2512": "mistral/ministral-3-14b-instruct-2512",
  "ministral-3-8b-instruct-2512": "mistral/ministral-3-8b-instruct-2512",
  "muse-glimmer-30b": "meta/muse-glimmer-30b",
  "north-mini-code-1.0-30b": "cohere/north-mini-code-1-0",
  "nvidia-nemotron-3-nano-30b-a3b": "nvidia/nemotron-3-nano-30b-a3b",
  "nvidia-nemotron-3.5-lightning-30b-a3b": "nvidia/nemotron-3.5-lightning",
  "qwen3-30b-a3b-instruct-2507": "alibaba/qwen3-30b-a3b-instruct-2507",
  "qwen3.5-9b": "alibaba/qwen3.5-9b",
  "qwen3.6-35b-a3b": "alibaba/qwen3.6-35b-a3b",
  "qwen3.8-27b": "alibaba/qwen3.8-27b",
  "claude-opus-5-5": "anthropic/claude-opus-5-5",
  "claude-sonnet-5-5": "anthropic/claude-sonnet-5-5",
  "gemini-carbon-latest": "google/gemini-4-carbon",
  "gemini-helium": "google/gemini-helium",
  "gemini-nano-banana-3": "google/gemini-nano-banana-3",
  "gemini-neon-latest": "google/gemini-4-neon",
  "deepseek-v4.1-flash-1214-uncensored": "deepseek/deepseek-v4.1-flash-1214",
  "huihui-qwen3.8-27b-abliterated": "alibaba/qwen3.8-27b",
  "qwen3-embedding-8b": "alibaba/qwen3-embedding-8b",
  "chatterbox-multilingual": "resemble-ai/chatterbox-multilingual",
  "chatterbox-turbo": "resemble-ai/chatterbox-turbo",
  "kokoro-82m": "hexgrad/kokoro-82m",
  "realtime-tts-2": "inworld/inworld-tts-2",
  "nemotron-3.5-asr-streaming-0.6b": "nvidia/nemotron-3.5-asr-streaming-multilingual-0.6b",
  "nvidia-nemotron-3.5-transcribe-30b-a4b": "nvidia/nemotron-3.5-transcribe-30b-a4b",
  "qwen3-asr-0.6b": "alibaba/qwen3-asr-0.6b",
  "qwen3-asr-1.7b": "alibaba/qwen3-asr-1.7b",
  "voxtral-mini-3b-2507": "mistral/voxtral-mini-3b-2507",
  "voxtral-small-24b-2507": "mistral/voxtral-small-24b-2507",
  "whisper-large-v3": "openai/whisper-large-v3",
  "whisper-large-v3-turbo": "openai/whisper-large-v3-turbo",
  "flux-2-max": "black-forest-labs/flux-2-max",
  "flux-2-pro": "black-forest-labs/flux-2-pro",
  "nano-banana-2": "google/gemini-3.1-flash-image",
  "nano-banana-2-lite": "google/gemini-3.1-flash-lite-image",
  "nano-banana-pro": "google/gemini-3-pro-image",
  "p-image-edit": "pruna/p-image-edit",
  "qwen-image-3.0-pro": "alibaba/qwen-image-3.0-pro",
  "seedream-4": "bytedance-seed/seedream-4.0",
  "seedream-4.5": "bytedance-seed/seedream-4.5",
  "seedream-5.0-pro": "bytedance-seed/seedream-5.0-pro",
  "seedream-5.5": "bytedance-seed/seedream-5.5",
  "bria-3.2": "bria/bria-3.2",
  "bria-erase": "bria/erase",
  "clarity-flux": "clarityai/flux-upscaler",
  "fibo-2.0": "bria/fibo-2.0",
  "fibo-edit": "bria/fibo-edit",
  "fibo-edit-1.5": "bria/fibo-edit-1.5",
  "flux-1.1-pro": "black-forest-labs/flux-1.1-pro",
  "ming-image-0.2-design": "inclusionai/ming-image-0.2-design",
  "p-image": "pruna/p-image",
  "p-image-2": "pruna/p-image-2",
  "qwen3-tts": "alibaba/qwen3-tts",
  "wan2.7-image-edit": "alibaba/wan2.7-image",
  "agent-venus-35ba3b-57b": "inclusionai/agent-venus-35ba3b",
  "qwen4-35b-a3b": "alibaba/qwen4-35b-a3b",
  "qwen3-embedding-0.6b": "alibaba/qwen3-embedding-0.6b",
  "flux.2-klein-4b": "black-forest-labs/flux-2-klein-4b",
  "flux.2-klein-9b": "black-forest-labs/flux-2-klein-9b",
  "qwen-image-edit-2511-20b": "alibaba/qwen-image-edit-2511",
  "z-image-turbo-6.2b": "alibaba/z-image-turbo",
};

// IDs that are a variant or an alias of the lab file's model, under their own names.
const ownNames: Record<string, { name: string; description: string }> = {
  "deepseek-v4.1-flash-1214-uncensored": {
    name: "DeepSeek V4.1 Flash 1214 Uncensored",
    description: "Uncensored version of DeepSeek V4.1 Flash 1214 for security research and red teaming",
  },
  "gemini-carbon-latest": {
    name: "Gemini Carbon Latest",
    description: "Alias that points to the latest model in the Gemini Carbon family",
  },
  "gemini-neon-latest": {
    name: "Gemini Neon Latest",
    description: "Alias that points to the latest model in the Gemini Neon family",
  },
  "huihui-qwen3.8-27b-abliterated": {
    name: "Huihui Qwen3.8 27B abliterated",
    description: "Abliterated version of Qwen3.8 27B",
  },
};

// Fine-tunes that no lab file describes: the sync writes their whole definition, these facts included.
const ownModels: Record<string, Record<string, unknown>> = {
  "qwen3.6-40b-uncensor": {
    name: "Qwen3.6 40B Uncensored Thinking",
    description: "Uncensored 40B fine-tune of Qwen3.6 for research and security use",
    family: "qwen",
    open_weights: true,
    // The day HIPS lists it.
    release_date: "2026-11-11",
    capabilities: { temperature: true, top_p: true, top_k: true },
  },
};

// Explicit caching as https://hips.com/docs/prompt-caching and https://hips.com/docs/reference/messages
// state it: cache_control marks on tools, system blocks, messages and content, at most four, kept
// about five minutes.
const MARKED_CACHE = { ttl: ["5m"], max_breakpoints: 4, targets: ["tools", "system", "messages"] };

// Why a model that reasons offers no control here, written above its file.
const noControlNotes: Record<string, string[]> = {
  "muse-glimmer-30b": [
    "# Reasoning: no caller control. HIPS accepts reasoning_effort and does not pass it on for this model.",
    "# Its chat template takes reasoning_strength, which HIPS does not set (default: high); side channel: reasoning_content.",
  ],
};
// Said where no note above applies. The image and transcription routes refuse a field they do not
// know, reasoning_effort among them.
const CATALOG_NOTE = "# Reasoning: no caller control. HIPS's catalog lists no reasoning_effort for this model.";
const IMAGE_NOTE = "# Reasoning: no caller control. HIPS's image routes refuse reasoning_effort (400 unknown_parameter): https://hips.com/docs/reference/images";
const TRANSCRIPTION_NOTE = "# Reasoning: none here. HIPS's transcription route refuses reasoning_effort (400 unknown_parameter) and answers with the transcript alone: https://hips.com/docs/reference/audio";
// Said where the lab lists text input, which on a transcription is the prompt.
const PROMPT_NOTE = "# Input: audio alone. HIPS's transcription route refuses a prompt (400 unsupported_parameter): https://hips.com/docs/reference/audio";

// Image types HIPS's chat completions accept, the image routes read, and the image routes write.
const CHAT_IMAGE_TYPES = ["image/jpeg", "image/png", "image/gif", "image/webp"];
const INPUT_IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp"];
const OUTPUT_IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp"];
// Audio types the transcription route reads and the speech route writes.
const INPUT_AUDIO_TYPES = ["audio/flac", "audio/mp4", "audio/mpeg", "audio/ogg", "audio/wav", "audio/webm"];
const OUTPUT_AUDIO_TYPES = ["audio/mpeg", "audio/wav", "audio/flac"];

// What the sync writes from the catalog. Everything else in a file already here was added by a person
// and is kept; a value the catalog stops stating goes, since the sync put it there.
const LANGUAGE_WRITES = [
  "base_model", "v2_only", "modalities",
  "capabilities.reasoning", "capabilities.structured_output", "capabilities.cache",
  "limit.context", "limit.output",
  "api.chat-completions.compatibility.reasoning_field",
  "cost.text.input.price", "cost.text.input.cache.read", "cost.text.input.cache.write",
  "cost.text.output.price", "cost.image.output",
];
const MEDIA_WRITES = [
  "base_model", "v2_only", "modalities", "capabilities.reasoning",
  "api.speech.sdk", "api.transcriptions.sdk", "api.embeddings.sdk", "api.images.sdk",
  "cost.text.input.price", "cost.text.input.unit", "cost.audio.input", "cost.image.input", "cost.image.output",
];
// The header lines the sync writes; any other line in a file's header is a person's note.
const SYNC_NOTE = /^# (Sync|Effort|Toggle):|^# Input: audio alone\.|^# Reasoning: (no caller control|none here)\.|^# Its chat template takes reasoning_strength/;

const MEDIA_TASKS = ["embedding", "speech", "transcription", "image_generation", "image_edit"];
const COMPATIBLE = "@opencode/ai/providers/openai-compatible";

const HipsCatalog = z.object({
  data: z.object({
    models: z.array(z.object({
      id: z.string().min(1),
      type: z.string(),
      status: z.string(),
      modalities: z.object({ input: z.array(z.string()), output: z.array(z.string()).nullish() }).nullish(),
      limits: z.object({
        context_tokens: z.number().int().positive().nullish(),
        max_output_tokens: z.number().int().positive().nullish(),
      }).nullish(),
      pools: z.array(z.object({ pool: z.string().nullish(), supported_parameters: z.array(z.string()).nullish() })).nullish(),
      tool_calls: z.object({ state: z.string() }).nullish(),
      reasoning_effort: z.enum(["levels", "on_off", "own"]).nullish(),
      reasoning_levels: z.array(z.string()).nullish(),
      endpoints: z.array(z.object({ task: z.string() })).nullish(),
      options: z.object({
        resolution: z.object({ default: z.string().nullish() }).nullish(),
        size: z.object({ default: z.string().nullish() }).nullish(),
      }).nullish(),
      prices: z.array(z.object({
        pool: z.string().nullish(),
        unit: z.string(),
        per: z.number().positive(),
        setting: z.record(z.string(), z.string()).nullish(),
        amount_micros: z.number().nonnegative(),
      })).nullish(),
    })).min(1),
    prices: z.array(z.object({
      model: z.string().nullish(),
      kind: z.string(),
      pool: z.string().nullish(),
      plan: z.string().nullish(),
      batch: z.boolean().nullish(),
      scheduled: z.boolean().nullish(),
      amount_micros: z.number().nonnegative(),
    })).min(1),
  }),
});

type CatalogModel = z.infer<typeof HipsCatalog>["data"]["models"][number];
export type HipsModel = CatalogModel & {
  price: { input?: number; output?: number; cached?: number; cacheWrite?: number; imageOutput?: number };
};

// The catalog ids the sync writes.
export const hipsModelIDs = [...Object.keys(baseModels), ...Object.keys(ownModels)];

function serves(model: CatalogModel, task: string) {
  return (model.endpoints ?? []).some((endpoint) => endpoint.task === task);
}

function listed(model: CatalogModel) {
  // HIPS serves a preview model as it does a live one; a draft or retired model is never listed
  // (https://hips.com/docs/reference/prices).
  return (model.status === "live" || model.status === "preview")
    && (model.type === "language" || MEDIA_TASKS.some((task) => serves(model, task)));
}

// HIPS quotes the Certified pool's price. A model that is in no pool has one price.
function quotedPool(model: CatalogModel) {
  return model.pools?.some((pool) => pool.pool === "certified") ? "certified" : null;
}

export function parseHipsModels(raw: unknown): HipsModel[] {
  const { models, prices } = HipsCatalog.parse(raw).data;
  // More than one in ten of these ids missing is taken for a cut response, however many models it holds.
  const present = new Set(models.map((model) => model.id));
  if (hipsModelIDs.filter((id) => present.has(id)).length < hipsModelIDs.length * 0.9) {
    throw new Error("HIPS returned an undersized catalog; refusing to delete models from a truncated response");
  }
  // Amounts are micro-dollars per million tokens.
  const rows = new Map(
    prices
      .filter((price) => !price.batch && !price.plan && !price.scheduled)
      .map((price) => [`${price.model} ${price.pool ?? null} ${price.kind}`, price.amount_micros / 1_000_000]),
  );
  return models.map((model) => {
    const amount = (kind: string) => rows.get(`${model.id} ${quotedPool(model)} ${kind}`);
    return {
      ...model,
      price: {
        input: amount("language_input"),
        output: amount("language_output"),
        cached: amount("language_input_cached"),
        cacheWrite: amount("language_input_cache_write"),
        imageOutput: amount("image_output"),
      },
    };
  });
}

function reasoningControls(model: HipsModel): { supported: boolean; effort?: string[]; toggle?: boolean } | undefined {
  if (model.reasoning_effort === "levels") return { supported: true, effort: model.reasoning_levels ?? [] };
  if (model.reasoning_effort === "on_off") return { supported: true, toggle: true };
  if (model.reasoning_effort === "own") return { supported: true };
  // No named control says nothing of whether the model thinks: the lab's answer stands.
  return undefined;
}

function labDocument(baseModel: string, root: string) {
  return Bun.TOML.parse(readFileSync(path.join(root, "models", `${baseModel}.toml`), "utf8")) as Record<string, any>;
}

export async function fetchHipsModels(fetcher: typeof fetch = fetch) {
  const response = await fetcher(HIPS_ENDPOINT, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`HIPS catalog request failed: ${response.status}`);
  return response.json();
}

// The lab's values of the types HIPS accepts, or HIPS's types when the lab names none of them.
function accepted(labTypes: string[] | undefined, types: string[]) {
  const shared = types.filter((type) => labTypes?.includes(type));
  return shared.length ? shared : types;
}

// Whether a file would only restate the lab's modalities: the same types, in any order.
function sameModalities(ours: { input: string[]; output: string[] }, lab: Record<string, string[]> | undefined) {
  return (["input", "output"] as const)
    .every((side) => Bun.deepEquals([...ours[side]].sort(), [...(lab?.[side] ?? [])].sort()));
}

function document(model: HipsModel, baseModel: string | undefined, header: string[], fields: Record<string, unknown>) {
  const v2 = { schema: 2, base_model: baseModel, ...ownNames[model.id], ...fields };
  // Drop the undefined keys, which TOML cannot hold.
  return { id: model.id, v2: JSON.parse(JSON.stringify(v2)), header: `${header.join("\n")}\n` };
}

function isTable(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Removes the value at `path`, and any table that leaves empty.
function drop(table: Record<string, any>, [key, ...rest]: string[]) {
  if (rest.length === 0) delete table[key!];
  else if (isTable(table[key!])) {
    drop(table[key!], rest);
    if (Object.keys(table[key!]).length === 0) delete table[key!];
  }
}

// Adds to `table` what only the file already here states.
function fill(table: Record<string, any>, kept: Record<string, any>) {
  for (const [key, value] of Object.entries(kept)) {
    if (table[key] === undefined) table[key] = value;
    else if (isTable(table[key]) && isTable(value)) fill(table[key], value);
  }
}

function keepAuthored(
  model: HipsModel,
  lab: Record<string, any>,
  built: ReturnType<typeof document>,
  previous: Record<string, unknown> | undefined,
  header = "",
) {
  if (previous === undefined) return built;
  const language = model.type === "language";
  // For an image model the lab's answer on tool calls stands, so the sync writes none.
  const writesTools = language && lab.type !== "image";
  const writes = language
    ? [...LANGUAGE_WRITES, ...(writesTools ? ["capabilities.tools.supported"] : [])]
    : [...MEDIA_WRITES, ...(serves(model, "embedding") ? ["limit.context"] : [])];
  const kept = structuredClone(previous) as Record<string, any>;
  for (const path of writes) drop(kept, path.split("."));
  const v2: Record<string, any> = built.v2;
  fill(v2, kept);
  // What a person adds under tools needs its `supported`, and a model without tool calls takes none of it.
  if (writesTools && v2.capabilities?.tools) {
    const supported = model.tool_calls?.state === "validated";
    v2.capabilities.tools = supported ? { supported, ...v2.capabilities.tools } : { supported };
  }
  const notes = header.split("\n").filter((line) => line.startsWith("#") && !SYNC_NOTE.test(line));
  return { ...built, v2, header: built.header + notes.map((line) => `${line}\n`).join("") };
}

function translateLanguage(model: HipsModel, baseModel: string | undefined, lab: Record<string, any>) {
  const certified = quotedPool(model) === "certified";
  const pool = model.pools?.find((entry) => (entry.pool ?? null) === quotedPool(model));
  const { input, output, cached, cacheWrite, imageOutput } = model.price;
  if (!pool || input === undefined || output === undefined) return undefined;

  // The v1 output needs a reasoning model to state its controls here, none included.
  const reasoning: ReturnType<typeof reasoningControls> = reasoningControls(model)
    ?? (lab.capabilities?.reasoning?.supported ? { supported: true } : undefined);
  const contextTokens = model.limits?.context_tokens;
  const outputTokens = model.limits?.max_output_tokens;
  if (!contextTokens || !outputTokens) throw new Error(`HIPS model ${model.id} has no limits`);

  // A model with a cache write price keeps what a request marks; any other HIPS caches on its own,
  // and where a cached token is billed as input there is no cache price.
  const cacheRead = cached !== undefined && (cacheWrite !== undefined || cached < input) ? cached : undefined;
  const capabilities: Record<string, unknown> = {
    // An image model keeps the maker's answer on tool calls.
    tools: lab.type === "image" ? undefined : { supported: model.tool_calls?.state === "validated" },
    reasoning,
    structured_output: pool.supported_parameters?.includes("response_format") || undefined,
    cache: cacheWrite !== undefined
      ? { explicit: MARKED_CACHE }
      : cacheRead !== undefined ? { implicit: true } : undefined,
  };
  for (const [key, value] of Object.entries(capabilities)) {
    const stated = lab.capabilities?.[key];
    // A bare "supported" adds nothing to a lab entry that says the same and more.
    const same = key === "tools" ? (value as { supported: boolean } | undefined)?.supported === stated?.supported : false;
    const needed = key === "reasoning" && reasoning?.supported;
    if (!needed && (same || Bun.deepEquals(value, stated, true))) delete capabilities[key];
  }

  const limit: Record<string, number> = { context: contextTokens, output: Math.min(outputTokens, contextTokens) };
  for (const [key, value] of Object.entries(limit)) {
    if (lab.limit?.[key] === value) delete limit[key];
  }

  const labOutput: string[] = lab.modalities?.output ?? [];
  const modalities = {
    input: model.modalities?.input.includes("image")
      ? ["text", ...accepted(lab.modalities?.input, CHAT_IMAGE_TYPES)]
      : ["text"],
    output: model.modalities?.output?.includes("image")
      ? ["text", ...labOutput.filter((type) => type.startsWith("image/"))]
      : ["text"],
  };

  const sideChannel = certified ? "; side channel: reasoning_content" : "";
  const header = [
    `# Sync: ${HIPS_ENDPOINT}; prices are USD per million tokens${certified ? " (Certified pool)" : ""}.`,
    reasoning?.effort && `# Effort: top-level reasoning_effort=${reasoning.effort.join("|")}${sideChannel}.`,
    reasoning?.toggle && `# Toggle: reasoning_effort = "none" turns thinking off${sideChannel}.`,
    ...(reasoning?.effort || reasoning?.toggle
      ? []
      : noControlNotes[model.id] ?? [!model.reasoning_effort && reasoning?.supported && CATALOG_NOTE]),
  ].filter((line): line is string => Boolean(line));

  return document(model, baseModel, header, {
    v2_only: lab.v2_only || undefined,
    capabilities: Object.keys(capabilities).length ? capabilities : undefined,
    limit: Object.keys(limit).length ? limit : undefined,
    modalities: sameModalities(modalities, lab.modalities) ? undefined : modalities,
    api: certified && reasoning?.supported
      ? { "chat-completions": { compatibility: { reasoning_field: "reasoning_content" } } }
      : undefined,
    cost: {
      text: {
        input: {
          price: input,
          cache: cacheRead === undefined && cacheWrite === undefined ? undefined : { read: cacheRead, write: cacheWrite },
        },
        output: { price: output },
      },
      image: imageOutput === undefined ? undefined : { output: { price: imageOutput } },
    },
  });
}

type MediaPrice = NonNullable<HipsModel["prices"]>[number];

// An image price: the default resolution or size is the price, any other that differs is an override.
function imagePrice(model: HipsModel, rows: MediaPrice[]) {
  const fallback = model.options?.resolution?.default ?? model.options?.size?.default;
  const tier = (row: MediaPrice) => row.setting?.resolution ?? row.setting?.size;
  const base = rows.find((row) => tier(row) === undefined || tier(row) === fallback);
  if (!base) return undefined;
  const price = base.amount_micros / base.per / 1_000_000;
  const overrides = rows
    .map((row) => ({ tier: tier(row), price: row.amount_micros / row.per / 1_000_000 }))
    .filter((row) => row.tier !== undefined && row.price !== price)
    .map((row) => ({ when: { resolution: { equals: row.tier } }, price: row.price }));
  return { unit: "image", price, overrides: overrides.length ? overrides : undefined };
}

function translateMedia(model: HipsModel, baseModel: string, lab: Record<string, any>) {
  const tasks = (model.endpoints ?? []).map((endpoint) => endpoint.task);
  const rows = (model.prices ?? []).filter((row) => (row.pool ?? null) === quotedPool(model));
  const unit = (name: string) => rows.filter((row) => row.unit === name);
  const limit: Record<string, number> = {};
  let api: Record<string, unknown>;
  let cost: Record<string, unknown>;
  let modalities: { input: string[]; output: string[] };
  let priced: string;

  if (tasks.includes("speech")) {
    const [row] = unit("characters");
    if (!row) return undefined;
    api = { speech: { sdk: { aisdk: "@ai-sdk/openai", opencodeai: `${COMPATIBLE}/speech` } } };
    // Micro-dollars per `per` characters are dollars per million characters.
    cost = { text: { input: { unit: "character", price: row.amount_micros / row.per } } };
    modalities = { input: ["text"], output: OUTPUT_AUDIO_TYPES };
    priced = "million input characters";
  } else if (tasks.includes("transcription")) {
    const [row] = unit("audio_second");
    if (!row) return undefined;
    api = { transcriptions: { sdk: { aisdk: "@ai-sdk/openai", opencodeai: `${COMPATIBLE}/transcriptions` } } };
    cost = { audio: { input: { unit: "minute", price: (row.amount_micros * 60) / row.per / 1_000_000 } } };
    modalities = { input: accepted(lab.modalities?.input, INPUT_AUDIO_TYPES), output: ["text"] };
    priced = "minute of audio";
  } else if (tasks.includes("embedding")) {
    const [row] = unit("token");
    if (!row) return undefined;
    api = { embeddings: { sdk: { opencodeai: `${COMPATIBLE}/embeddings` } } };
    cost = { text: { input: { price: row.amount_micros / row.per } } };
    modalities = { input: ["text"], output: ["embedding"] };
    const contextTokens = model.limits?.context_tokens;
    if (contextTokens && lab.limit?.context !== contextTokens) limit.context = contextTokens;
    priced = "million tokens";
  } else {
    const output = imagePrice(model, unit("image"));
    if (!output) return undefined;
    api = { images: { sdk: { opencodeai: `${COMPATIBLE}/images` } } };
    cost = { image: { input: imagePrice(model, unit("input_image")), output } };
    // A model that only edits by mask (an eraser) takes no prompt, and its lab file says so.
    const prompt: string[] = lab.modalities?.input?.includes("text") === false ? [] : ["text"];
    modalities = {
      input: model.modalities?.input.includes("image")
        ? [...prompt, ...accepted(lab.modalities?.input, INPUT_IMAGE_TYPES)]
        : ["text"],
      output: OUTPUT_IMAGE_TYPES,
    };
    priced = "image";
  }

  // HIPS offers no reasoning control on these routes. The v1 output needs a reasoning model to state
  // its controls, so the lab's answer stands and the header says why none is listed. A transcription is
  // answered with the transcript alone, so nothing reasons there.
  const reasons = lab.capabilities?.reasoning?.supported === true;
  const transcribes = tasks.includes("transcription");
  const capabilities = reasons ? { reasoning: { supported: !transcribes } } : undefined;
  const note = !reasons ? undefined : transcribes ? TRANSCRIPTION_NOTE : "images" in api ? IMAGE_NOTE : undefined;
  const promptNote = transcribes && lab.modalities?.input?.includes("text") ? PROMPT_NOTE : undefined;
  const header = [`# Sync: ${HIPS_ENDPOINT}; prices are USD per ${priced}.`, note, promptNote]
    .filter((line): line is string => Boolean(line));

  return document(model, baseModel, header, {
    v2_only: true,
    capabilities,
    limit: Object.keys(limit).length ? limit : undefined,
    modalities: sameModalities(modalities, lab.modalities) ? undefined : modalities,
    api,
    cost,
  });
}

export const hips = {
  id: "hips",
  name: "HIPS",
  modelsDir: "providers/hips/models",
  inheritPredecessorCapabilities: false,
  authoritativeHeaders: true,
  fetchModels: fetchHipsModels,
  parseModels: parseHipsModels,
  // Asked of each model translateModel skips. A listed one (no lab file, pool or price row) is
  // reported, and the file it already has is kept; only an unlisted model's file is removed.
  sourceID(model: HipsModel) {
    return listed(model) ? model.id : undefined;
  },
  missingModelID(model: HipsModel) {
    return listed(model) ? model.id : undefined;
  },
  skippedNotice(ids: string[]) {
    const unpriced = ids.filter((id) => hipsModelIDs.includes(id));
    return unpriced.length ? [`HIPS lists these without a pool or price, so they were not synced: ${unpriced.join(", ")}`] : [];
  },
  translateModel(model: HipsModel, context): SyncedV2Model | undefined {
    const baseModel = baseModels[model.id];
    const own = ownModels[model.id];
    if (!listed(model) || (!baseModel && !own)) return undefined;
    const lab = baseModel ? labDocument(baseModel, context.catalogRoot ?? catalogRoot) : {};
    const built = model.type === "language"
      ? translateLanguage(model, baseModel, lab)
      : baseModel ? translateMedia(model, baseModel, lab) : undefined;
    if (built && own) fill(built.v2, structuredClone(own));
    return built && keepAuthored(model, lab, built, context.v2?.(model.id), context.header?.(model.id));
  },
} satisfies SyncProvider<HipsModel>;
