import { z } from "zod";

import type { ExistingModel, SyncProvider, SyncedFullModel, SyncedModel } from "../index.js";
import { MissingReasoningOptionsError } from "../missing-reasoning-options.js";
import { factorBaseModel, modelMetadata, rawLabModel, resolveModelMetadataBaseModel } from "./openrouter.js";

const API_ENDPOINT = "https://api.ppq.ai/v1/models";

const Pricing = z.object({
  input_per_1M_tokens: z.number().nullish(),
  output_per_1M_tokens: z.number().nullish(),
  cache_read_per_1M_tokens: z.number().nullish(),
  cache_write_per_1M_tokens: z.number().nullish(),
  reasoning_per_1M_tokens: z.number().nullish(),
  image_input_per_1M_tokens: z.number().nullish(),
}).passthrough();

const Architecture = z.object({
  input_modalities: z.array(z.string()).optional(),
  output_modalities: z.array(z.string()).optional(),
}).passthrough();

export const PpqModel = z.object({
  id: z.string().min(1),
  name: z.string().nullish(),
  created_at: z.number().nullish(),
  context_length: z.number().int().nonnegative().nullish(),
  architecture: Architecture.optional(),
  supported_parameters: z.array(z.string()).nullish(),
  pricing: Pricing.optional(),
}).passthrough();

export const PpqResponse = z.object({
  data: z.array(PpqModel).min(1),
}).passthrough();

export type PpqModel = z.infer<typeof PpqModel>;

export const ppq = {
  id: "ppq",
  name: "PayPerQ",
  modelsDir: "providers/ppq/models",
  skipCreates: true,
  async fetchModels() {
    const response = await fetch(process.env.PPQ_MODELS_URL ?? API_ENDPOINT);
    if (!response.ok) throw new Error(`PPQ models request failed: ${response.status} ${response.statusText}`);
    return response.json();
  },
  parseModels(raw) {
    return PpqResponse.parse(raw).data;
  },
  translateModel(model, context) {
    const existing = context.existing(model.id);
    const baseModel = existing?.base_model ?? resolvePpqBaseModel(model.id);
    const built = baseModel === undefined
      ? buildStandalonePpqModel(model, existing)
      : buildPpqModel(model, existing, baseModel);
    if (built === undefined) return undefined;
    const v2Set: Record<string, unknown> = {};
    const supportedParameters = model.supported_parameters;
    if (supportedParameters !== undefined && supportedParameters !== null) {
      for (const key of ["top_p", "top_k"]) {
        const supported = supportedParameters.includes(key);
        // No lab file to compare against: state the API value directly.
        v2Set[`capabilities.${key}`] = baseModel === undefined
          ? supported
          : (rawLabModel(baseModel)?.capabilities as Record<string, unknown> | undefined)?.[key] === supported
            ? undefined
            : supported;
      }
    }
    Object.assign(v2Set, ppqCacheV2Set(built, context.v2?.(model.id)));
    return { id: model.id, model: built, v2Set };
  },
} satisfies SyncProvider<PpqModel>;

// PPQ publishes cache read/write prices but no TTL or explicit-cache docs,
// so a billed cache price means implicit caching (AGENTS.md default). An
// authored declaration is preserved; no price, no declaration.
export function ppqCacheV2Set(built: Pick<SyncedModel | SyncedFullModel, "cost">, current: Record<string, unknown> | undefined) {
  const existing = (current?.capabilities as Record<string, unknown> | undefined)?.cache;
  if (existing !== undefined) return undefined;
  const hasPrice = built.cost?.cache_read !== undefined || built.cost?.cache_write !== undefined;
  return hasPrice ? { "capabilities.cache": { implicit: true } } : undefined;
}

export function resolvePpqBaseModel(modelID: string) {
  const slug = modelID.split("/").at(-1) ?? modelID;
  const dash = (value: string) => value.replace(/(\d)\.(\d)/g, "$1-$2");
  for (const candidate of [modelID, dash(modelID), slug, dash(slug)]) {
    const resolved = resolveModelMetadataBaseModel(candidate);
    if (resolved !== undefined) return resolved;
  }
  return undefined;
}

export function buildPpqModel(model: PpqModel, existing: ExistingModel | undefined, baseModel: string): SyncedModel {
  const params = model.supported_parameters === undefined ? undefined : new Set(model.supported_parameters);
  const context = positive(model.context_length) ?? existing?.limit?.context;
  const input = normalizeModalities(model.architecture?.input_modalities ?? existing?.modalities?.input);
  const output = normalizeModalities(model.architecture?.output_modalities ?? existing?.modalities?.output);
  const limit = { context, input: context, output: existing?.limit?.output };
  // `supported_parameters` is authoritative for reasoning; otherwise inherit
  // the file's value, falling back to the lab's.
  const labReasoning = modelMetadata(baseModel).reasoning;
  const reasoning = params === undefined
    ? existing?.reasoning ?? (typeof labReasoning === "boolean" ? labReasoning : undefined)
    : params.has("reasoning") || params.has("reasoning_effort");
  // A reasoning model whose file states no controls would otherwise be stamped
  // "no caller control" by the runner. Fail closed instead: keep the file and
  // route the id to the missing-model issue flow for hand-authored controls.
  if (reasoning === true && existing?.reasoning_options === undefined) {
    throw new MissingReasoningOptionsError(
      model.id,
      "PPQ publishes no effort levels; author reasoning controls in the file from the lab entry and same-surface peers before syncing",
    );
  }
  return factorBaseModel(baseModel, {
    name: existing?.name ?? model.name ?? undefined,
    attachment: input.some((value) => value !== "text") || undefined,
    reasoning,
    reasoning_options: existing?.reasoning_options,
    temperature: params === undefined ? existing?.temperature : params.has("temperature"),
    tool_call: params === undefined ? existing?.tool_call : params.has("tools"),
    structured_output: params === undefined ? existing?.structured_output : params.has("structured_outputs"),
    status: existing?.status,
    interleaved: existing?.interleaved,
    provider: existing?.provider,
    experimental: existing?.experimental,
    cost: buildCost(model.pricing, existing, reasoning),
    limit,
    modalities: { input, output },
  }, limit, existing?.base_model_omit);
}

// Standalone files (no lab file, e.g. `~anthropic/claude-fable-latest`):
// the API is the source of truth, hand-authored values are preserved.
function buildStandalonePpqModel(model: PpqModel, existing: ExistingModel | undefined): SyncedFullModel | undefined {
  const params = model.supported_parameters === undefined ? undefined : new Set(model.supported_parameters);
  const context = positive(model.context_length) ?? existing?.limit?.context;
  const input = normalizeModalities(model.architecture?.input_modalities ?? existing?.modalities?.input);
  const output = normalizeModalities(model.architecture?.output_modalities ?? existing?.modalities?.output);
  const outputLimit = existing?.limit?.output ?? context;
  const releaseDate = dateFromTimestamp(model.created_at) ?? existing?.release_date;
  if (context === undefined || outputLimit === undefined || releaseDate === undefined) return undefined;
  const reasoning = params === undefined
    ? existing?.reasoning
    : params.has("reasoning") || params.has("reasoning_effort");
  if (reasoning === true && existing?.reasoning_options === undefined) {
    throw new MissingReasoningOptionsError(
      model.id,
      "PPQ publishes no effort levels; author reasoning controls in the file from the lab entry and same-surface peers before syncing",
    );
  }
  const name = existing?.name ?? model.name ?? humanizeModelName(model.id);
  return {
    name,
    description: existing?.description ?? `${name} on PayPerQ.`,
    family: existing?.family,
    release_date: releaseDate,
    last_updated: existing?.last_updated ?? releaseDate,
    attachment: input.some((value) => value !== "text"),
    reasoning: reasoning ?? false,
    reasoning_options: existing?.reasoning_options,
    temperature: params === undefined ? existing?.temperature : params.has("temperature"),
    tool_call: params === undefined ? existing?.tool_call ?? false : params.has("tools"),
    structured_output: params === undefined ? existing?.structured_output : params.has("structured_outputs"),
    status: existing?.status,
    interleaved: existing?.interleaved,
    provider: existing?.provider,
    experimental: existing?.experimental,
    cost: buildCost(model.pricing, existing, reasoning),
    limit: { context, input: context, output: outputLimit },
    modalities: { input, output },
    open_weights: existing?.open_weights ?? isOpenWeights(model.id),
  } satisfies SyncedFullModel;
}

// Open-source model patterns (copied from providers/jiekou/scripts/generate-models.ts)
const OPEN_WEIGHTS_PATTERNS = [
  "deepseek",
  "qwen",
  "llama",
  "gemma",
  "mistral",
  "phi",
  "yi",
  "baichuan",
  "glm",
  "ernie",
  "minimax",
];

function isOpenWeights(modelId: string): boolean {
  const lowerModelId = modelId.toLowerCase();
  return OPEN_WEIGHTS_PATTERNS.some((pattern) =>
    lowerModelId.includes(pattern)
  );
}

function dateFromTimestamp(timestamp: number | null | undefined) {
  if (timestamp == null || timestamp <= 0) return undefined;
  return new Date(timestamp).toISOString().slice(0, 10);
}

function humanizeModelName(modelId: string) {
  const modelPart = modelId.split("/").at(-1) ?? modelId;
  return modelPart
    .replace(/[:/_-]+/g, " ")
    .replace(/\b\w/g, (value) => value.toUpperCase());
}

function buildCost(pricing: PpqModel["pricing"], existing: ExistingModel | undefined, reasoning: boolean | undefined): SyncedFullModel["cost"] {
  if (pricing === undefined || !validPrice(pricing.input_per_1M_tokens) || !validPrice(pricing.output_per_1M_tokens)) return existing?.cost;
  return {
    input: pricing.input_per_1M_tokens,
    output: pricing.output_per_1M_tokens,
    // v1 drops a reasoning price on a model that doesn't reason, so only a
    // reasoning model carries one.
    reasoning: reasoning
      ? validPrice(pricing.reasoning_per_1M_tokens) ? pricing.reasoning_per_1M_tokens : existing?.cost?.reasoning
      : undefined,
    cache_read: validPrice(pricing.cache_read_per_1M_tokens) ? pricing.cache_read_per_1M_tokens : existing?.cost?.cache_read,
    cache_write: validPrice(pricing.cache_write_per_1M_tokens) ? pricing.cache_write_per_1M_tokens : existing?.cost?.cache_write,
  };
}

function normalizeModalities(values: string[] | undefined): SyncedFullModel["modalities"]["input"] {
  const allowed = new Set(["text", "audio", "image", "video", "pdf"]);
  const mapped = (values ?? []).map((value) => (value === "file" ? "pdf" : value.toLowerCase()));
  const result = mapped.filter((value): value is "text" | "audio" | "image" | "video" | "pdf" => allowed.has(value));
  return [...new Set(result.length > 0 ? result : ["text"] as const)];
}

function positive(value: number | null | undefined) { return value == null || value <= 0 ? undefined : value; }
function validPrice(value: number | null | undefined): value is number { return value !== null && value !== undefined && value >= 0; }
