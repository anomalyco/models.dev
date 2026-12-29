import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

import type { SyncProvider } from "../index.js";
import { resolveModelMetadataBaseModel } from "./openrouter.js";

const API_ENDPOINT = "https://api.eurouter.ai/v1/models";
const ROOT = path.join(import.meta.dirname, "..", "..", "..", "..", "..");
const LABS_DIR = path.join(ROOT, "models");
const MODELS_DIR = "providers/eurouter/models";
// 63 of 176 models are priced in EUR (2026-12-29). ECB euro reference rate for RATE_DATE (USD per EUR):
// https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml
export const EUR_TO_USD = 1.0677;
const RATE_DATE = "2026-12-28";
const RATE_MAX_DAYS = 90;
const SKIP_REASONS = ["a lab entry", "an API this catalog covers", "published reasoning levels", "reasoning levels this catalog can state"] as const;
const EFFORT_ORDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];

type Table = Record<string, unknown>;
type ModelType = "chat" | "embedding" | "reranking" | "decision" | "transcription" | "speech" | "image";

// The APIs EUrouter serves, by the name its catalog uses for them.
const APIS: Record<string, { table: string; type: ModelType; sdk?: Table }> = {
  "chat.completions": { table: "chat-completions", type: "chat" },
  responses: { table: "responses", type: "chat", sdk: { aisdk: "@ai-sdk/openai", opencodeai: "@opencode/ai/providers/openai-compatible/responses" } },
  messages: { table: "messages", type: "chat", sdk: { aisdk: "@ai-sdk/anthropic", opencodeai: "@opencode/ai/providers/anthropic-compatible" } },
  embeddings: { table: "embeddings", type: "embedding", sdk: { opencodeai: "@opencode/ai/providers/openai-compatible/embeddings" } },
  rerank: { table: "rerank", type: "reranking", sdk: { aisdk: "none", opencodeai: "none" } },
  decisions: { table: "systemone", type: "decision", sdk: { aisdk: "@ai-sdk/typesafe-ai", opencodeai: "@opencode/ai/providers/typesafe-ai/decisions" } },
  "audio.transcriptions": { table: "transcriptions", type: "transcription", sdk: { aisdk: "@ai-sdk/openai", opencodeai: "@opencode/ai/providers/openai-compatible/transcriptions" } },
  "audio.speech": { table: "speech", type: "speech", sdk: { aisdk: "@ai-sdk/openai", opencodeai: "@opencode/ai/providers/openai-compatible/speech" } },
  "images.generations": { table: "images", type: "image", sdk: { opencodeai: "@opencode/ai/providers/openai-compatible/images" } },
};
// What a request to each kind of API can carry.
const REQUEST_INPUTS: Record<ModelType, string[]> = {
  chat: ["text", "image", "audio", "video", "file"],
  embedding: ["text"],
  reranking: ["text"],
  decision: ["text"],
  transcription: ["audio"],
  speech: ["text"],
  image: ["text"],
};
const TOKEN_WINDOW_TYPES: ModelType[] = ["chat", "embedding", "reranking", "decision"];
const OUTPUT_KINDS: Record<string, string> = { rerank: "reranking", decisions: "decision" };

const LAB_SPELLINGS: Record<string, string> = { zhipu: "zhipuai", moonshot: "moonshotai", lighton: "lightonai" };
// Models whose lab entry has another name, or whose weights link is shared by several lab entries.
const BASE_MODELS: Record<string, string> = {
  "claude-haiku-4.5": "anthropic/claude-haiku-4-5",
  codestral: "mistral/codestral-2508",
  "codestral-embed": "mistral/codestral-embed-2505",
  "cohere-embed-english-v3": "cohere/embed-english-v3.0",
  "cohere-embed-multilingual-v3": "cohere/embed-multilingual-v3.0",
  "cohere-embed-v4": "cohere/embed-v4.0",
  "cohere-rerank-3.5": "cohere/rerank-v3.5",
  "cohere-rerank-4.0-fast": "cohere/rerank-v4.0-fast",
  "cohere-rerank-4.0-pro": "cohere/rerank-v4.0-pro",
  "deepseek-r1": "deepseek/deepseek-r1-0528",
  "devstral-2-123b-instruct-2512": "mistral/devstral-2512",
  "faster-whisper-large-v3": "openai/whisper-large-v3",
  "green-l": "mistral/mistral-small-3.2-24b-instruct",
  "green-l-raw": "mistral/mistral-small-3.2-24b-instruct",
  "ministral-3-14b": "mistral/ministral-3-14b-instruct-2512",
  "ministral-3-3b": "mistral/ministral-3-3b-instruct-2512",
  "ministral-3-8b": "mistral/ministral-3-8b-instruct-2512",
  "mistral-large-2402": "mistral/mistral-large",
  "mistral-medium-3.5": "mistral/mistral-medium-3-5",
  "mistral-small-24b": "mistral/mistral-small-3.2-24b-instruct",
  "mistral-small-3.2-24b": "mistral/mistral-small-3.2-24b-instruct",
  "mistral-small-4": "mistral/mistral-small-2603",
  "titan-multimodal-embed": "amazon/titan-embed-image-v1",
  "voxtral-mini-transcribe-3": "mistral/voxtral-mini-transcribe-3-0",
  "voxtral-small-24b": "mistral/voxtral-small-24b-2507",
  "voxtral-small-transcribe-3": "mistral/voxtral-small-transcribe-3-0",
};

const TITAN_PRICE_NOTE = "Price: AWS charges 0.0002 USD per 1K tokens in Frankfurt, more than in US regions (https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonBedrock/current/eu-central-1/index.json).";
// What the catalog can't say about a model, written in its file header.
const NOTES: Record<string, string> = {
  "deepseek/deepseek-v4.1-flash": "Levels: EUrouter accepts all five on this ID, minimal and medium included (live 2026-12-29). The dated releases are separate IDs with their own levels.",
  "faster-whisper-large-v3": "Base: Systran's CTranslate2 conversion of OpenAI's Whisper Large V3 weights (https://huggingface.co/Systran/faster-whisper-large-v3), so the lab model is OpenAI's.",
  "titan-multimodal-embed": "Input: EUrouter's embeddings API takes text only; it rejects images (live 2026-12-29).",
  "gpt-5-mini": 'Levels: "none" is accepted and uses no reasoning tokens (live 2026-12-29).',
  "gpt-5-nano": 'Levels: "none" is accepted and uses no reasoning tokens (live 2026-12-29).',
  "green-l": "Base: GreenPT runs Mistral Small 3.2 under this ID (https://docs.greenpt.ai/model-cards).",
  "green-l-raw": "Base: GreenPT runs Mistral Small 3.2 under this ID (https://docs.greenpt.ai/model-cards).",
  "kimi-k2.6": 'Reasoning: always on at Inceptron, the host that stays; "none", "low" and "high" all still think (live 2026-12-29).',
  "mistral-small-24b": "Base: IONOS links this ID to Mistral-Small-3.2-24B-Instruct-2506 (https://docs.ionos.com/cloud/ai/ai-model-hub/models/llms/mistral-small-24b).",
  "titan-embed-text-v1": TITAN_PRICE_NOTE,
  "titan-embed-text-v2": TITAN_PRICE_NOTE,
  metis: "Base: GreenPT runs Cloudflare's Clef Flash under this ID (https://docs.greenpt.ai/systemone). Answers are typed JSON, so structured_output is true.",
};
// Hosts that answer an ID with another model while a second host still runs the real one.
const SWAPPED_HOSTS: Record<string, { host: string; note: string }> = {
  "deepseek-v3.2": { host: "tensorix", note: "Hosts: Tensorix is still listed, answers with a newer model and sets the listed price (https://docs.tensorx.ai/api-reference/model-deprecation). Amazon Bedrock runs this model." },
  "glm-5": { host: "tensorix", note: "Hosts: Tensorix is still listed, answers with a newer model and sets the listed price (https://docs.tensorx.ai/api-reference/model-deprecation). Amazon Bedrock runs this model." },
  "kimi-k3": { host: "greenpt", note: "Hosts: GreenPT is still listed, answers with kimi-k3.1-pro and sets the listed price (https://docs.greenpt.ai/support/changelog). Nebul runs this model." },
};
const MINIMAX_NOTE = "Retired: GreenPT answers this ID with minimax-m3 (https://docs.greenpt.ai/support/changelog) and Tensorix with a newer model (https://docs.tensorx.ai/api-reference/model-deprecation).";
const REPLACEMENT_SWITCH_TESTED = ["deepseek-r1", "glm-5-turbo", "glm-5.1", "glm-5v-turbo", "minimax-m2.5", "minimax-m3"];
const TENSORIX_RETIRED = ["deepseek-r1", "deepseek-v4-pro", "glm-5-turbo", "glm-5.1", "glm-5v-turbo", "minimax-m3"];
const TENSORIX_NOTE = "Retired: Tensorix answers this ID with a newer model until it goes (https://docs.tensorx.ai/api-reference/model-deprecation).";
const GREENPT_NOTE = 'Retired: GreenPT answers this ID with glm-5.3 until it goes (https://docs.greenpt.ai/support/changelog). Since that switch "none" no longer turns thinking off reliably (live 2026-12-29).';
const GLM_52_NOTE = "Retired: Tensorix and GreenPT both answer this ID with glm-5.3 until it goes (https://docs.tensorx.ai/api-reference/model-deprecation, https://docs.greenpt.ai/support/changelog). \"none\" turns thinking off at Tensorix; GreenPT keeps thinking (live 2026-12-29).";
const DECISION_NOTE = "Decisions: requests go to POST /v1/systemone (https://www.eurouter.ai/docs/guides/decisions).";
const MAX_NOTE = 'Effort on Responses: "max" works there only; Chat Completions rejects it on all nine GPT-5.6 to 6.2 IDs and Messages on gpt-6-sol (live 2026-12-29).';
const RESPONSES_MAX = [
  "gpt-5.6-luna", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-6-astra", "gpt-6-luna", "gpt-6-sol", "gpt-6.1-sol", "gpt-6.2-astra", "gpt-6.2-sol",
];
const SWITCH_TESTED = [
  "deepseek-v3.1", "deepseek-v3.2", "gemma-4", "glm-4.7", "glm-4.7-flash", "glm-5", "google/gemma-4-26b-a4b-it", "kimi-k2.5",
  "kimi-k2.7-code", "nemotron-3-nano-30b-a3b", "nemotron-3-nano-omni", "qwen3-32b", "qwen3.5-0.8b", "qwen3.5-122b-a10b",
  "qwen3.5-397b-a17b", "qwen3.5-9b", "qwen3.6-27b", "qwen3.6-35b",
];
const SWITCH_EXCEPTIONS: Record<string, string> = {
  "gemma-4": '; Infercom rejects "none" and thinks only when asked',
};
const PDF_NOTE = "Input: reads PDFs through EUrouter although the lab entry lists none (a PDF sent live 2026-12-29).";
const PDF_TESTED = [
  "codestral", "gpt-4.1-nano", "gpt-5-mini", "gpt-5-nano", "ministral-3-14b", "ministral-3-3b", "ministral-3-8b", "mistral-large-3",
  "mistral-large-4", "mistral-small-4", "mixtral-8x7b-instruct", "pixtral-large-2502", "voxtral-small-24b",
];
const CUSTOM_TOOLS_NOTE = "Custom tools: not supported, so no freeform formats. Chat Completions rejects them and Responses never calls them (live on gpt-5-mini, gpt-5.4 and gpt-6.2-sol, 2026-12-29).";

const Price = z.string().regex(/^\d+(\.\d+)?$/);
const TokenPrices = z.object({
  prompt: Price.optional(),
  completion: Price.optional(),
  input_cache_read: Price.optional(),
  input_cache_write: Price.optional(),
});
const Pricing = TokenPrices.extend({
  currency: z.enum(["USD", "EUR"]),
  discount: z.number().positive().default(1),
  overrides: z.array(TokenPrices.extend({ min_prompt_tokens: z.number().int().positive() })).default([]),
  audio: Price.optional(),
  audio_char: Price.optional(),
  image_output: Price.optional(),
  request: Price.optional(),
  usage_prices: z.array(z.object({
    unit: z.string(),
    tiers: z.array(z.object({ price: Price }).passthrough()).min(1),
  }).passthrough()).default([]),
}).passthrough();

const EUrouterModel = z.object({
  id: z.string().regex(/^[\w.-]+(\/[\w.-]+)*$/),
  canonical_slug: z.string().nullish(),
  hugging_face_id: z.string().nullish(),
  name: z.string().min(1),
  description: z.string().nullish(),
  context_length: z.number().int().positive().nullish(),
  architecture: z.object({ input_modalities: z.array(z.string()), output_modalities: z.array(z.string()) }).passthrough(),
  top_provider: z.object({ max_completion_tokens: z.number().int().positive().nullish() }).passthrough(),
  supported_parameters: z.array(z.string()),
  supported_api_endpoints: z.array(z.string()),
  reasoning: z.object({ mandatory: z.boolean(), supported_efforts: z.array(z.string()) }).passthrough().nullish(),
  pricing: Pricing,
  // The date EUrouter stops serving the model; null when none is planned.
  expiration_date: z.string().nullish(),
  providers: z.array(z.object({ slug: z.string() }).passthrough()).nullish(),
}).passthrough();

export const EUrouterResponse = z.object({
  object: z.literal("list"),
  data: z.array(EUrouterModel).min(1, "EUrouter returned an empty catalog; refusing to remove local models"),
}).passthrough().refine(
  (response) => new Set(response.data.map((model) => model.id)).size === response.data.length,
  "EUrouter returned duplicate model IDs",
);

export type EUrouterModel = z.input<typeof EUrouterModel> & { sharesLab?: boolean };

export const eurouter = {
  id: "eurouter",
  name: "EUrouter",
  modelsDir: MODELS_DIR,
  authoritativeHeaders: true,
  inheritPredecessorCapabilities: false,
  // Skipped models are reported by reason in sourceNotices and keep their files.
  trackMissingModels: false,
  async fetchModels() {
    const raw = await fetchEUrouterModels();
    assertNotCutOff(EUrouterResponse.parse(raw).data.length, localModelCount());
    return raw;
  },
  parseModels(raw): EUrouterModel[] {
    const models = EUrouterResponse.parse(raw).data;
    const bases = models.map((model) => eurouterBaseModel(model));
    return models.map((model, index) => ({
      ...model,
      sharesLab: bases[index] !== undefined && bases.filter((base) => base === bases[index]).length > 1,
    }));
  },
  sourceNotices(models) {
    const skipped = Map.groupBy(models, (model) => skipReason(model, fileBaseModel(model.id) ?? eurouterBaseModel(model)));
    const listed = skipped.get(undefined) ?? [];
    const perRequest = listed.filter((model) => positive(model.pricing.request)).map((model) => model.id);
    const variedImages = listed.filter(hasVariedImagePrice).map((model) => model.id);
    const notices = SKIP_REASONS.flatMap((reason) => {
      const ids = skipped.get(reason)?.map((model) => model.id);
      return ids === undefined ? [] : [`EUrouter models without ${reason}: ${ids.join(", ")}`];
    });
    // Cost tables have no unit for a price per request.
    if (perRequest.length > 0) notices.push(`EUrouter models priced per request, listed without a cost: ${perRequest.join(", ")}`);
    if (variedImages.length > 0) notices.push(`EUrouter image models with several prices, listed without a cost: ${variedImages.join(", ")}`);
    const rateDays = (Date.now() - Date.parse(RATE_DATE)) / 86_400_000;
    if (rateDays > RATE_MAX_DAYS && listed.some((model) => model.pricing.currency === "EUR")) {
      notices.push(`EUrouter's EUR prices use the ECB rate of ${RATE_DATE}, over ${RATE_MAX_DAYS} days old: update EUR_TO_USD`);
    }
    return notices;
  },
  missingModelID(model) {
    return model.id;
  },
  translateModel(source, context) {
    const file = context.v2?.(source.id) ?? {};
    const base = typeof file.base_model === "string" ? file.base_model : eurouterBaseModel(source);
    if (base === undefined || skipReason(source, base) !== undefined) return undefined;
    const model = EUrouterModel.parse(source);
    const lab = labModel(base);
    const type = modelType(model)!;
    const reasoning = type === "chat" ? reasoningCapability(model, lab) : undefined;
    const limit = limits(model, lab, type);
    const documentLab = type === "chat" && isDocumentLab(lab);
    const ownName = source.sharesLab === true && plain(model.name) !== plain(String(lab.name));
    return {
      id: model.id,
      header: header(model, base, reasoning),
      v2: withUnownedFields(file, compact({
        schema: 2,
        v2_only: documentLab ? false : type !== "chat" && type !== "decision" || lab.v2_only === true ? true : undefined,
        base_model: base,
        base_model_omit: list([
          ...(documentLab ? ["limit.image", "limit.pdf"] : []),
          ...(labLimit(lab, "input") > (limit.context ?? labLimit(lab, "context")) ? ["limit.input"] : []),
        ]),
        name: ownName ? model.name : undefined,
        description: ownName ? model.description ?? undefined : undefined,
        status: lifecycleStatus(model, file.status),
        modalities: modalities(model, lab, type),
        capabilities: compact({ cache: cacheKinds(model, base), tools: type === "chat" ? tools(model, lab) : undefined, reasoning, ...structuredOutput(model, type), ...samplingControls(model, lab, type) }),
        limit: compact(limit),
        api: Object.fromEntries(servedApis(model).map((api) => [api.table, compact({
          sdk: api.sdk,
          capabilities: api.table === "responses" ? responsesReasoning(model, reasoning) : undefined,
        })])),
        cost: cost(model, type),
      })),
    };
  },
} satisfies SyncProvider<EUrouterModel>;

export async function fetchEUrouterModels(fetcher: typeof fetch = fetch) {
  const response = await fetcher(API_ENDPOINT, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`EUrouter catalog request failed: ${response.status} ${response.statusText}`);
  return response.json();
}

/** The runner deletes files the catalog no longer lists, so a list that lost over a fifth of its models is refused. */
export function assertNotCutOff(listed: number, local: number) {
  if (listed < local * 0.8) {
    throw new Error(`EUrouter listed ${listed} models for ${local} local files; the catalog looks cut off`);
  }
}

function localModelCount() {
  try {
    return readdirSync(path.join(ROOT, MODELS_DIR), { recursive: true }).filter((file) => String(file).endsWith(".toml")).length;
  } catch {
    return 0;
  }
}

/** The base a file states wins over the catalog's, as in translateModel. */
function fileBaseModel(id: string) {
  const file = path.join(ROOT, MODELS_DIR, `${id}.toml`);
  return existsSync(file) ? /^base_model = "(.+)"$/m.exec(readFileSync(file, "utf8"))?.[1] : undefined;
}

export function eurouterBaseModel(model: Pick<EUrouterModel, "id" | "canonical_slug" | "hugging_face_id">) {
  const alias = BASE_MODELS[model.id];
  if (alias !== undefined) return alias;
  const [author = "", ...slug] = (model.canonical_slug ?? model.id).split("/");
  const named = slug.length === 0
    ? undefined
    : resolveModelMetadataBaseModel([LAB_SPELLINGS[author] ?? author, ...slug].join("/"));
  if (named !== undefined) return named;
  const sameWeights = labsByWeights().get((model.hugging_face_id ?? "").toLowerCase()) ?? [];
  return sameWeights.length === 1 ? sameWeights[0] : undefined;
}

let weightsIndex: Map<string, string[]> | undefined;
function labsByWeights() {
  if (weightsIndex !== undefined) return weightsIndex;
  weightsIndex = new Map();
  for (const file of readdirSync(LABS_DIR, { recursive: true }).map(String).filter((file) => file.endsWith(".toml")).sort()) {
    const id = file.slice(0, -".toml".length).split(path.sep).join("/");
    for (const { url } of (labModel(id).weights ?? []) as Array<{ url?: string }>) {
      const repo = /^https:\/\/huggingface\.co\/([^/]+\/[^/]+?)\/?$/.exec(url ?? "")?.[1]?.toLowerCase();
      if (repo !== undefined) weightsIndex.set(repo, [...(weightsIndex.get(repo) ?? []), id]);
    }
  }
  return weightsIndex;
}

const labModels = new Map<string, Table>();
function labModel(id: string): Table {
  let lab = labModels.get(id);
  if (lab === undefined) {
    lab = Bun.TOML.parse(readFileSync(path.join(LABS_DIR, `${id}.toml`), "utf8")) as Table;
    labModels.set(id, lab);
  }
  return lab;
}

/** A lab that serves a model only on a document API states an output limit of 0, and byte caps and sampling of that API. */
function isDocumentLab(lab: Table) {
  return (lab.limit as { output?: number } | undefined)?.output === 0;
}

function labCapability(lab: Table, name: string) {
  return ((lab.capabilities as Table | undefined)?.[name] as { supported?: boolean } | undefined)?.supported === true;
}

function labLimit(lab: Table, name: "context" | "input" | "output") {
  return ((lab.limit as Record<string, number> | undefined)?.[name]) ?? 0;
}

function servedApis(model: Pick<EUrouterModel, "supported_api_endpoints">) {
  return Object.entries(APIS)
    .filter(([endpoint]) => model.supported_api_endpoints.includes(endpoint))
    .map(([, api]) => api);
}

function modelType(model: Pick<EUrouterModel, "supported_api_endpoints">) {
  return servedApis(model)[0]?.type;
}

function skipReason(model: EUrouterModel, base = eurouterBaseModel(model)): (typeof SKIP_REASONS)[number] | undefined {
  const type = modelType(model);
  if (type === undefined) return "an API this catalog covers";
  if (base === undefined) return "a lab entry";
  const levels = type === "chat" ? model.reasoning?.supported_efforts ?? [] : [];
  const takesEffort = model.supported_parameters.includes("reasoning_effort");
  // A silent catalog doesn't mean a host can't think, and hosts can accept fewer levels than the lab, so neither is guessed.
  const unstated = model.reasoning?.mandatory !== true && (!takesEffort || levels.length === 0);
  if (type === "chat" && unstated && labCapability(labModel(base), "reasoning")) return "published reasoning levels";
  const sendable = takesEffort || levels.every((level) => level === "none");
  if (!sendable || levels.some((level) => !EFFORT_ORDER.includes(level))) return "reasoning levels this catalog can state";
  return undefined;
}

/**
 * Claude needs `cache_control` markers (https://www.eurouter.ai/docs/guides/openai-sdk). The router forwards at most
 * four per request, always as 5-minute caches. It drops them for every other model, whose hosts cache on their own.
 */
const MARKER_CACHE = { explicit: { ttl: ["5m"], max_breakpoints: 4 } };
const AUTOMATIC_CACHE = { implicit: true };
function cacheKinds({ pricing }: EUrouterModel, base: string) {
  if (!positive(pricing.input_cache_read) && !positive(pricing.input_cache_write)) return undefined;
  return base.startsWith("anthropic/") ? MARKER_CACHE : AUTOMATIC_CACHE;
}

/** Adds what a file holds beyond the catalog's own fields, such as service tiers, multipliers and cache details. */
function withUnownedFields(file: Table, synced: Table): Table {
  const { base_model_omit, name, description, status, modalities, limit, api, cost, capabilities, ...rest } = file;
  const { reasoning, structured_output, tools, cache, temperature, top_p, top_k, ...restCapabilities } = table(capabilities);
  const syncWroteCache = [MARKER_CACHE, AUTOMATIC_CACHE].some((kind) => isDeepStrictEqual(cache, kind));
  const { text, audio, image, ...restCost } = table(cost);
  const { supported, ...toolDetails } = table(tools);
  const syncedCapabilities = table(synced.capabilities);
  const syncedTools = table(syncedCapabilities.tools);
  return compact({
    ...rest,
    ...synced,
    base_model_omit: list([...new Set([...omitted(synced), ...omitted(file).filter((key) => key !== "limit.input")])]),
    capabilities: compact({
      ...syncedCapabilities,
      ...restCapabilities,
      ...syncedCapabilities,
      cache: cache === undefined || syncWroteCache ? syncedCapabilities.cache : cache,
      tools: syncedTools.supported === false ? syncedTools : { ...toolDetails, ...syncedTools },
    }),
    api: Object.fromEntries(Object.entries(table(synced.api)).map(([name, value]) => [name, withAuthoredApi(table(table(api)[name]), table(value))])),
    cost: synced.cost === undefined ? undefined : { ...table(synced.cost), ...restCost },
  });
}

/** The sync owns an API table's reasoning; its other capabilities stay as authored. */
function withAuthoredApi(file: Table, synced: Table) {
  const { reasoning, ...authored } = table(file.capabilities);
  const capabilities = { ...authored, ...table(synced.capabilities) };
  return compact({ ...file, ...synced, capabilities: Object.keys(capabilities).length === 0 ? undefined : capabilities });
}

function omitted({ base_model_omit: keys }: Table) {
  return Array.isArray(keys) ? keys as string[] : [];
}

function lifecycleStatus(model: EUrouterModel, authored: unknown) {
  if (model.expiration_date) return "deprecated";
  return model.expiration_date === null && authored === "deprecated" ? undefined : authored;
}

function table(value: unknown): Table {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Table : {};
}

function reasoningCapability(model: EUrouterModel, lab: Table) {
  if (!labCapability(lab, "reasoning")) return undefined;
  if (!model.supported_parameters.includes("reasoning_effort") || model.reasoning?.supported_efforts.length === 0) return { supported: true };
  const effort = EFFORT_ORDER.filter((level) => model.reasoning?.supported_efforts.includes(level));
  return effort.join() === "none" ? { supported: true, toggle: true } : { supported: true, effort };
}

/** The catalog lists one set of levels per model; these models take one more on Responses. */
function responsesReasoning(model: EUrouterModel, reasoning: ReturnType<typeof reasoningCapability>) {
  if (!RESPONSES_MAX.includes(model.id) || reasoning === undefined || !("effort" in reasoning) || reasoning.effort!.includes("max")) return undefined;
  return { reasoning: { supported: true, effort: [...reasoning.effort!, "max"] } };
}

function tools(model: EUrouterModel, lab: Table) {
  const supported = model.supported_parameters.includes("tools");
  return supported === labCapability(lab, "tools") ? undefined : { supported };
}

function structuredOutput(model: EUrouterModel, type: ModelType) {
  const listed = type === "chat" && model.supported_parameters.includes("structured_outputs");
  return listed || type === "decision" ? { structured_output: true } : {};
}

/** Decision requests have no sampling fields (https://www.eurouter.ai/docs/guides/decisions), whatever the lab's own API takes. */
function samplingControls(model: EUrouterModel, lab: Table, type: ModelType) {
  const accepts = model.supported_parameters;
  if (type === "chat" && accepts.includes("temperature") && table(lab.capabilities).temperature === false) {
    return { temperature: true, top_p: accepts.includes("top_p") || undefined };
  }
  if (type !== "decision") return {};
  const listed = ["temperature", "top_p", "top_k"].filter((name) => (lab.capabilities as Table | undefined)?.[name] === true);
  return Object.fromEntries(listed.map((name) => [name, false]));
}

function kindOf(value: string) {
  if (["embedding", "reranking", "decision"].includes(value)) return "text";
  return value === "application/pdf" ? "file" : value.split("/")[0]!;
}

/** Each kind EUrouter lists takes the lab's exact MIME types of that kind. */
function exactKinds(kinds: string[], lab: string[]) {
  return kinds.flatMap((kind) => {
    const exact = lab.filter((value) => kindOf(value) === kindOf(kind));
    if (exact.length > 0) return exact;
    return [kind === "file" ? "application/pdf" : kind];
  });
}

function modalities(model: EUrouterModel, lab: Table, type: ModelType) {
  const base = lab.modalities as { input: string[]; output: string[] };
  const input = exactKinds(model.architecture.input_modalities.filter((kind) => REQUEST_INPUTS[type].includes(kind)), base.input);
  const output = exactKinds(model.architecture.output_modalities.map((kind) => OUTPUT_KINDS[kind] ?? kind), base.output);
  if (input.length === 0) throw new Error(`${model.id} lists no input its API can carry`);
  const same = (ours: string[], theirs: string[]) => new Set(ours).symmetricDifference(new Set(theirs)).size === 0;
  return same(input, base.input) && same(output, base.output) ? undefined : { input, output };
}

function limits(model: EUrouterModel, lab: Table, type: ModelType): { context?: number; output?: number } {
  if (!TOKEN_WINDOW_TYPES.includes(type)) return {};
  const labContext = labLimit(lab, "context") || Infinity;
  const labOutput = (lab.limit as { output?: number } | undefined)?.output;
  const context = Math.min(model.context_length ?? labContext, labContext);
  if (type !== "chat") return { context: context === labContext ? undefined : context, output: labOutput === undefined ? 0 : undefined };
  const output = Math.min(model.top_provider.max_completion_tokens ?? Infinity, labOutput || Infinity, context);
  return {
    context: context === labContext ? undefined : context,
    output: output === labOutput ? undefined : output,
  };
}

function cost(source: EUrouterModel, type: ModelType) {
  const pricing = Pricing.parse(source.pricing);
  const rate = (pricing.currency === "EUR" ? EUR_TO_USD : 1) * pricing.discount;
  const usd = (value: string, scale: number) => Number((Number(value) * scale * rate).toFixed(8));
  const perMillion = (value: string | undefined) => value === undefined ? undefined : usd(value, 1_000_000);
  const input = (prices: z.infer<typeof TokenPrices>) => compact({
    price: perMillion(prices.prompt),
    cache: compact({ read: perMillion(prices.input_cache_read), write: perMillion(prices.input_cache_write) }),
  });
  const tier = (minimum: number) => ({ when: { context: { gt: minimum } } });

  const audio = positive(pricing.audio) ? { input: { unit: "second", price: usd(pricing.audio!, 1) } } : undefined;
  if (positive(pricing.audio_char)) return { text: { input: { unit: "character", price: usd(pricing.audio_char!, 1_000_000) } } };
  if (type === "image") return imageCost(pricing, usd);
  if (!positive(pricing.prompt) && !positive(pricing.completion)) return audio && { audio };

  // Embedding and reranking models generate no tokens, so an output price can never be charged.
  const billsOutput = type === "decision" || positive(pricing.completion) && type !== "embedding" && type !== "reranking";
  return {
    text: compact({
      input: compact({
        ...input(pricing),
        overrides: list(pricing.overrides.map((prices) => ({ ...tier(prices.min_prompt_tokens), ...input(prices) }))),
      }),
      output: billsOutput
        ? compact({
          price: perMillion(pricing.completion),
          overrides: list(pricing.overrides.flatMap((prices) => prices.completion === undefined
            ? []
            : [{ ...tier(prices.min_prompt_tokens), price: perMillion(prices.completion) }])),
        })
        : undefined,
    }),
    ...(audio && { audio }),
  };
}

function hasVariedImagePrice(model: EUrouterModel) {
  const pricing = Pricing.parse(model.pricing);
  return modelType(model) === "image" && pricing.usage_prices.length > 0 && cost(model, "image") === undefined;
}

/** One flat price per image or per megapixel; tariffs that vary by size or quality have no single price to state. */
function imageCost({ usage_prices: prices, image_output }: z.infer<typeof Pricing>, usd: (value: string, scale: number) => number) {
  const tariffs = new Set(prices.map((item) => `${item.unit} ${item.tiers.map((entry) => entry.price).join()}`));
  const [first] = prices;
  if (first === undefined && positive(image_output)) return { image: { output: { unit: "image", price: usd(image_output!, 1) } } };
  if (first === undefined || tariffs.size !== 1 || first.tiers.length !== 1) return undefined;
  if (first.unit === "image") return { image: { output: { unit: "image", price: usd(first.tiers[0]!.price, 1) } } };
  if (first.unit === "pixel") return { image: { output: { unit: "megapixel", price: usd(first.tiers[0]!.price, 1_000_000) } } };
  return undefined;
}

function header(model: EUrouterModel, base: string, reasoning: ReturnType<typeof reasoningCapability>) {
  const lines = ["Generated by bun models:sync eurouter from https://api.eurouter.ai/v1/models."];
  if (model.expiration_date) lines.push(`Deprecated: GET /v1/models lists expiration_date ${model.expiration_date}.`);
  if (model.pricing.currency === "EUR") lines.push(`Prices: published in EUR, converted at 1 EUR = ${EUR_TO_USD} USD (ECB, ${RATE_DATE}).`);
  if (positive(model.pricing.request)) lines.push(`Price: ${model.pricing.request} ${model.pricing.currency} per request, which cost tables cannot state.`);
  if (hasVariedImagePrice(model)) lines.push("Price: varies by image size or quality, which cost tables cannot state.");
  if (reasoning !== undefined && "toggle" in reasoning) {
    lines.push(`Toggle: reasoning_effort = "none" turns thinking off, "high" turns it on${switchEvidence(model)}.`);
  }
  if (reasoning !== undefined && "effort" in reasoning) lines.push(`Effort: reasoning_effort = ${reasoning.effort!.join("|")}.`);
  if (/^openai\/gpt-[5-9]/.test(base)) lines.push(CUSTOM_TOOLS_NOTE);
  if (PDF_TESTED.includes(model.id)) lines.push(PDF_NOTE);
  if (RESPONSES_MAX.includes(model.id)) lines.push(MAX_NOTE);
  if (modelType(model) === "decision") lines.push(DECISION_NOTE);
  if (model.expiration_date) lines.push(...retirementNotes(model.id));
  const swapped = SWAPPED_HOSTS[model.id];
  if (swapped !== undefined && model.providers?.some(({ slug }) => slug === swapped.host)) lines.push(swapped.note);
  if (NOTES[model.id] !== undefined) lines.push(NOTES[model.id]!);
  return `${lines.map((line) => `# ${line}`).join("\n")}\n`;
}

function switchEvidence({ id, expiration_date }: EUrouterModel) {
  if (SWITCH_TESTED.includes(id)) return ` (both sent live to every host, 2026-12-29${SWITCH_EXCEPTIONS[id] ?? ""})`;
  return expiration_date && REPLACEMENT_SWITCH_TESTED.includes(id) ? " (both sent live to the newer model that answers now, 2026-12-29)" : "";
}

/** What the hosts of a retiring ID already answer with. */
function retirementNotes(id: string) {
  if (id === "glm-5.2") return [GLM_52_NOTE];
  if (id === "minimax-m2.5") return [MINIMAX_NOTE];
  if (TENSORIX_RETIRED.includes(id)) return [TENSORIX_NOTE];
  return /(^|\/)glm-5\.2-(caveman|honey|ponytail)/.test(id) ? [GREENPT_NOTE] : [];
}

function positive(price: string | undefined) {
  return Number(price ?? 0) > 0;
}

function list<T>(items: T[]) {
  return items.length === 0 ? undefined : items;
}

function plain(name: string) {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** Drops undefined values, and empty tables other than the API ones, so files state only what differs. */
function compact(table: Table): Table {
  return Object.fromEntries(Object.entries(table).filter(([, value]) =>
    value !== undefined && !(value !== null && typeof value === "object" && Object.keys(value).length === 0)));
}
