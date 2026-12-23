import { z } from "zod";

import { AuthoredModelShape } from "../../schema.js";
import type { ExistingModel, SyncedModel, SyncProvider } from "../index.js";
import { factorBaseModel } from "./openrouter.js";

const API_ENDPOINT = "https://api.inference.net/v1/models";

const TokenPrice = z.string().trim().min(1).refine(
  (value) => Number.isFinite(Number(value)) && Number(value) >= 0,
  "Expected a finite nonnegative token price",
);

export const InferenceModel = z.object({
  id: z.string().min(1),
  context_length: z.number().int().positive(),
  max_output_tokens: z.number().int().positive(),
  output_modalities: z.array(z.string()),
  pricing: z.object({
    prompt: TokenPrice,
    completion: TokenPrice,
    input_cache_read: TokenPrice.optional(),
  }).passthrough(),
}).passthrough();

export const InferenceResponse = z.object({
  data: z.array(InferenceModel).min(1).refine(
    (models) => new Set(models.map((model) => model.id)).size === models.length,
    "Duplicate Inference model IDs",
  ),
}).passthrough();

export type InferenceModel = z.infer<typeof InferenceModel>;

export const inference = {
  id: "inference",
  name: "Inference",
  modelsDir: "providers/inference/models",
  skipCreates: true,
  deleteMissing: false,
  trackMissingModels: false,
  missingNotice(paths) {
    return paths.length === 0
      ? []
      : [`Retained for review because Inference's catalog omitted them: ${paths.join(", ")}`];
  },
  sourceID(model) {
    return model.output_modalities.includes("text") ? model.id : undefined;
  },
  skippedNotice(ids) {
    if (ids.length === 0) return [];
    return [
      `${ids.length} Inference models were not created because new entries require hand-authored lab metadata and provider controls.`,
      `Skipped remote IDs: ${ids.map((id) => `\`${id}\``).join(", ")}`,
    ];
  },
  async fetchModels() {
    return fetchInferenceModels();
  },
  parseModels(raw) {
    return InferenceResponse.parse(raw).data;
  },
  translateModel(model, context) {
    const existing = context.existing(model.id);
    if (existing === undefined) return undefined;
    // Keep hand-authored MIME modality lists verbatim rather than letting v1 collapse them.
    const modalities = context.v2?.(model.id)?.modalities;
    return {
      id: model.id,
      model: buildInferenceModel(model, existing),
      v2Set: modalities === undefined ? undefined : { modalities },
    };
  },
} satisfies SyncProvider<InferenceModel>;

export async function fetchInferenceModels(fetcher: typeof fetch = fetch) {
  const response = await fetcher(API_ENDPOINT);
  if (!response.ok) {
    throw new Error(`Inference models request failed: ${response.status} ${response.statusText}`);
  }
  return InferenceResponse.parse(await response.json());
}

// The public catalog prices are USD per token; round floating-point conversion artifacts.
function perMillion(value: string): number {
  return Number((Number(value) * 1_000_000).toFixed(9));
}

export function buildInferenceModel(model: InferenceModel, existing: ExistingModel): SyncedModel {
  if (existing.cost === undefined || existing.limit?.context === undefined || existing.limit?.output === undefined) {
    throw new Error(`Inference model ${model.id} has incomplete local pricing or limits required for sync`);
  }

  const { base_model: baseModel, base_model_omit: baseModelOmit, ...current } = existing;
  const cost = {
    ...existing.cost,
    input: perMillion(model.pricing.prompt),
    output: perMillion(model.pricing.completion),
    cache_read: model.pricing.input_cache_read === undefined
      ? undefined
      : perMillion(model.pricing.input_cache_read),
  };
  const limit = {
    ...existing.limit,
    context: model.context_length,
    output: Math.min(model.max_output_tokens, model.context_length),
  };
  // Keep reasoning controls, compatibility fields, precise modalities, and API metadata authored.
  const values = { ...current, cost, limit };

  return baseModel === undefined
    ? AuthoredModelShape.omit({ id: true }).parse(values)
    : factorBaseModel(baseModel, values, limit, baseModelOmit);
}
