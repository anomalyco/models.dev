import { z } from "zod";

import type { ExistingModel, SyncedFullModel, SyncedModel, SyncProvider } from "../index.js";
import { factorBaseModel } from "./openrouter.js";

// Koi's public model list, no key. Every listed model is on sale; prices are USD per 1M tokens as decimal strings.
const API_ENDPOINT = process.env.KOI_MODELS_URL ?? "https://api.koicompute.co/v1/models";

const Price = z
  .string()
  .regex(/^\d+(\.\d+)?$/)
  .transform(Number);

export const KoiModel = z.object({
  id: z.string().min(1),
  object: z.literal("model"),
  koi: z.object({
    context_length: z.number().int().positive(),
    max_output_tokens: z.number().int().positive(),
    pricing: z.object({
      unit: z.literal("per_1m_tokens"),
      input_usd: Price,
      output_usd: Price,
      cached_input_usd: Price.optional(),
    }).passthrough(),
  }).passthrough(),
}).passthrough();

export const KoiResponse = z.object({
  object: z.literal("list"),
  data: z.array(KoiModel),
}).passthrough();

export type KoiModel = z.infer<typeof KoiModel>;

// Token prices and limits only. Reasoning controls, tool choice and modalities stay hand-written: the list doesn't
// publish effort levels, so new models are reported instead of created.
export function buildKoiModel(model: KoiModel, existing: ExistingModel): SyncedModel {
  if (existing.cost === undefined) {
    throw new Error(`Koi model ${model.id} has no local pricing to update`);
  }
  const { pricing } = model.koi;
  const { base_model: baseModel, base_model_omit: baseModelOmit, ...current } = existing;
  const cost = {
    ...existing.cost,
    input: pricing.input_usd,
    output: pricing.output_usd,
    cache_read: pricing.cached_input_usd ?? existing.cost.cache_read,
  };
  const limit = {
    ...existing.limit,
    context: model.koi.context_length,
    output: model.koi.max_output_tokens,
  };
  const values = { ...current, cost, limit } as SyncedFullModel;
  return baseModel === undefined ? values : factorBaseModel(baseModel, values, limit, baseModelOmit);
}

export const koi = {
  id: "koi",
  name: "Koi",
  modelsDir: "providers/koi/models",
  skipCreates: true,
  sourceID(model) {
    return model.id;
  },
  skippedNotice(ids) {
    if (ids.length === 0) return [];
    return [`${ids.length} Koi models have no local file: ${ids.map((id) => `\`${id}\``).join(", ")}`];
  },
  async fetchModels() {
    const response = await fetch(API_ENDPOINT);
    if (!response.ok) throw new Error(`Koi models request failed: ${response.status} ${response.statusText}`);
    return response.json();
  },
  parseModels(raw) {
    const models = KoiResponse.parse(raw).data;
    // A model missing from the list is no longer sold and its file is removed, so an empty list must fail the sync.
    if (models.length === 0) throw new Error("Koi returned no models; refusing to sync an empty catalog");
    return models;
  },
  translateModel(model, context) {
    const existing = context.existing(model.id);
    if (existing === undefined) return undefined;
    return { id: model.id, model: buildKoiModel(model, existing) };
  },
} satisfies SyncProvider<KoiModel>;
