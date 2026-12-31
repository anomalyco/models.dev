import { z } from "zod";

import type { ExistingModel, SyncProvider, SyncedModel } from "../index.js";

const API_ENDPOINT = "https://api.imagera.ai/llm/v1/models";

// Decimal strings, USD per 1M tokens ("0.6000").
const Price = z.string().regex(/^\d+(\.\d+)?$/).transform(Number);

const ImageraPricing = z
  .object({
    input_per_million_usd: Price,
    output_per_million_usd: Price,
    cached_input_per_million_usd: Price.nullish(),
  })
  .passthrough();

export const ImageraModel = z
  .object({
    id: z.string().min(1),
    object: z.literal("model"),
    pricing: ImageraPricing,
  })
  .passthrough();

export const ImageraResponse = z
  .object({
    object: z.literal("list"),
    data: z.array(ImageraModel).min(1),
  })
  .passthrough();

export type ImageraModel = z.infer<typeof ImageraModel>;

/**
 * Imagera's public `/llm/v1/models` states its prices in USD per 1M tokens.
 * The sync only reprices the files already in the catalog (`skipCreates`).
 * Limits stay hand-authored: the endpoint's `max_output_tokens` is the model's
 * own limit, while the API returns at most 32,000 tokens per reply. A model
 * missing from one response is reported, not removed (`deleteMissing: false`).
 */
export const imagera = {
  id: "imagera",
  name: "Imagera",
  modelsDir: "providers/imagera/models",
  skipCreates: true,
  trackMissingModels: false,
  deleteMissing: false,
  missingNotice(paths) {
    return paths.map(
      (file) => `Imagera /llm/v1/models no longer lists ${file}; review for manual deprecation or removal.`,
    );
  },
  async fetchModels() {
    const response = await fetch(API_ENDPOINT, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) {
      throw new Error(`Imagera models request failed: ${response.status} ${response.statusText}`);
    }
    return response.json();
  },
  parseModels(raw) {
    return ImageraResponse.parse(raw).data;
  },
  translateModel(model, context) {
    const authored = context.authored(model.id);
    if (authored === undefined) return undefined;
    return {
      id: model.id,
      model: buildImageraModel(model, authored),
    };
  },
} satisfies SyncProvider<ImageraModel>;

export function buildImageraModel(model: ImageraModel, authored: ExistingModel): SyncedModel {
  const { id: _authoredID, ...preserved } = authored;
  const cached = model.pricing.cached_input_per_million_usd;

  // A cached-input price is kept only on files that already declare one.
  const cost = {
    ...authored.cost,
    input: model.pricing.input_per_million_usd,
    output: model.pricing.output_per_million_usd,
    cache_read: authored.cost?.cache_read === undefined ? undefined : (cached ?? undefined),
  };

  return { ...preserved, cost } as SyncedModel;
}
