import { z } from "zod";

import type { ExistingModel, SyncProvider, SyncedFullModel, SyncedModel } from "../index.js";
import { factorBaseModel } from "./openrouter.js";

const API_ENDPOINT = "https://api.praex.ai/v1/pricing";
const MODALITY_ORDER = ["text", "audio", "image", "video", "pdf"] as const;
type Modality = (typeof MODALITY_ORDER)[number];

// Prices are per-token USD strings, e.g. "0.00000015" for 0.15 USD/MTok.
const Pricing = z.object({
  prompt: z.string().optional(),
  completion: z.string().optional(),
}).passthrough();

export const PraexModel = z.object({
  id: z.string().min(1),
  hugging_face_id: z.string().optional(),
  name: z.string().optional(),
  input_modalities: z.array(z.string()).optional(),
  output_modalities: z.array(z.string()).optional(),
  context_length: z.number().int().nonnegative().nullish(),
  max_output_length: z.number().int().nonnegative().nullish(),
  pricing: Pricing.optional(),
  supported_sampling_parameters: z.array(z.string()).optional(),
  supported_features: z.array(z.string()).optional(),
  is_ready: z.boolean(),
}).passthrough();

export const PraexResponse = z.object({
  currency: z.literal("USD"),
  unit: z.literal("token"),
  data: z.array(PraexModel).min(1),
}).passthrough();

export type PraexModel = z.infer<typeof PraexModel>;

// A price the feed states, in USD per million tokens (rounded to six decimals).
// Zero is a real price (free), so only an absent, blank, negative, or
// unparseable value returns undefined.
export function perMillion(price: string | undefined) {
  if (price === undefined || price.trim() === "") return undefined;
  const value = Number(price);
  if (!Number.isFinite(value) || value < 0) return undefined;
  return Math.round(value * 1e12) / 1e6;
}

function coarseModalities(values: readonly string[] | undefined): Modality[] | undefined {
  if (values === undefined) return undefined;
  const kinds = new Set<string>();
  for (const raw of values) {
    const kind = raw.toLowerCase().split("/", 1)[0];
    if (kind !== undefined) kinds.add(kind);
  }
  const ordered = MODALITY_ORDER.filter((kind) => kinds.has(kind));
  return ordered.length > 0 ? ordered : undefined;
}

function sameList(left: readonly string[] | undefined, right: readonly string[] | undefined) {
  return left !== undefined
    && right !== undefined
    && left.length === right.length
    && left.every((value, index) => value === right[index]);
}

function sameCoarseModalities(
  synced: { input: Modality[]; output: Modality[] } | undefined,
  v2Modalities: unknown,
) {
  if (synced === undefined || v2Modalities === null || typeof v2Modalities !== "object" || Array.isArray(v2Modalities)) {
    return false;
  }
  const record = v2Modalities as { input?: unknown; output?: unknown };
  const input = Array.isArray(record.input) && record.input.every((item): item is string => typeof item === "string")
    ? coarseModalities(record.input)
    : undefined;
  const output = Array.isArray(record.output) && record.output.every((item): item is string => typeof item === "string")
    ? coarseModalities(record.output)
    : undefined;
  return sameList(synced.input, input) && sameList(synced.output, output);
}

export function parsePraexModels(raw: unknown) {
  const models = PraexResponse.parse(raw).data;
  if (!models.some((model) => model.is_ready)) {
    throw new Error("Praex pricing feed returned no ready models; refusing to touch local catalog");
  }
  return models;
}

export async function fetchPraexModels(fetcher: typeof fetch = fetch) {
  const response = await fetcher(API_ENDPOINT, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) {
    throw new Error(`Praex pricing request failed: ${response.status} ${response.statusText}`);
  }
  return response.json();
}

// The sync owns ready-set membership, limits, per-token pricing, coarse
// modalities, and tool/reasoning/temperature support from GET /v1/pricing.
// Reasoning effort controls, [api.chat-completions] compatibility, exact image
// MIME lists, and header evidence comments stay hand-authored (see sync.md).
export function buildPraexModel(
  model: PraexModel,
  existing: ExistingModel,
): SyncedModel {
  if (!model.context_length || !model.max_output_length) {
    throw new Error(`Praex model ${model.id} is missing positive context_length or max_output_length`);
  }
  const input = perMillion(model.pricing?.prompt);
  const output = perMillion(model.pricing?.completion);
  const cost = input !== undefined && output !== undefined
    ? { ...existing.cost, input, output }
    : existing.cost;

  const limit = {
    ...existing.limit,
    context: model.context_length,
    output: model.max_output_length,
  };

  const features = model.supported_features === undefined
    ? undefined
    : new Set(model.supported_features.map((feature) => feature.toLowerCase()));
  const toolCall = features === undefined ? existing.tool_call : features.has("tools");
  const reasoning = features === undefined ? existing.reasoning : features.has("reasoning");

  const sampling = model.supported_sampling_parameters === undefined
    ? undefined
    : new Set(model.supported_sampling_parameters.map((param) => param.toLowerCase()));
  const temperature = sampling === undefined ? existing.temperature : sampling.has("temperature");

  const inputModalities = coarseModalities(model.input_modalities);
  const outputModalities = coarseModalities(model.output_modalities);
  const modalities = inputModalities !== undefined && outputModalities !== undefined
    ? { input: inputModalities, output: outputModalities }
    : existing.modalities;
  const attachment = modalities === undefined
    ? existing.attachment
    : modalities.input.some((kind) => kind !== "text");

  const { base_model: base, base_model_omit: omit, ...values } = existing;
  const updated: Record<string, unknown> = {
    ...values,
    cost,
    limit,
    tool_call: toolCall,
    reasoning,
    temperature,
    modalities,
    attachment,
  };
  if (reasoning === false) {
    delete updated.reasoning_options;
    delete updated.interleaved;
  }

  if (base === undefined) return updated as SyncedFullModel;
  return factorBaseModel(base, updated, limit, omit);
}

export const praex = {
  id: "praex",
  name: "Praex",
  modelsDir: "providers/praex/models",
  // Reasoning effort controls, API compatibility tables, canonical base_model
  // links, and exact image MIME lists need hand-authored metadata, so new ready
  // IDs open a missing-model issue instead of being created automatically.
  skipCreates: true,
  deleteMissing: true,
  sourceID(model) {
    return model.is_ready ? model.id : undefined;
  },
  skippedNotice(ids) {
    if (ids.length === 0) return [];
    const noun = ids.length === 1 ? "model has" : "models have";
    return [
      `${ids.length} ready Praex ${noun} no local catalog file and were not created because reasoning controls, API compatibility, and exact image MIME types need hand-authored metadata: ${ids.map((id) => `\`${id}\``).join(", ")}`,
    ];
  },
  async fetchModels() {
    return fetchPraexModels();
  },
  parseModels: parsePraexModels,
  translateModel(model, context) {
    if (!model.is_ready) return undefined;
    const existing = context.existing(model.id);
    if (existing === undefined) return undefined;
    const built = buildPraexModel(model, existing);

    const inputModalities = coarseModalities(model.input_modalities);
    const outputModalities = coarseModalities(model.output_modalities);
    const syncedModalities = inputModalities !== undefined && outputModalities !== undefined
      ? { input: inputModalities, output: outputModalities }
      : undefined;
    const v2Modalities = context.v2?.(model.id)?.modalities;
    const keepV2Modalities = v2Modalities !== undefined && sameCoarseModalities(syncedModalities, v2Modalities);

    return {
      id: model.id,
      model: keepV2Modalities ? { ...built, modalities: syncedModalities } as SyncedModel : built,
      v2Set: keepV2Modalities ? { modalities: v2Modalities } : undefined,
    };
  },
} satisfies SyncProvider<PraexModel>;
