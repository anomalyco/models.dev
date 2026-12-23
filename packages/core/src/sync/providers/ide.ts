import { z } from "zod";

import type { ExistingModel, SyncedFullModel, SyncedModel, SyncProvider } from "../index.js";
import { perTokenToPerMillion } from "./inceptron.js";
import { factorBaseModel } from "./openrouter.js";

const API_ENDPOINT = "https://infer.industrialdata.ca/v1/models";

const Price = z.object({ type: z.string(), cost_usd: z.string() }).passthrough();
const Amount = z.object({ value: z.number().int().positive() }).passthrough();

const InputModality = z.object({
  type: z.string().min(1),
  supported_inputs: z
    .object({ max_context_length: Amount.optional(), max_prompt_length: Amount.optional() })
    .passthrough()
    .optional(),
  pricing: z.array(Price).optional(),
}).passthrough();

const OutputModality = z.object({
  type: z.string().min(1),
  max_length: Amount.optional(),
  supported_parameters: z.record(z.string(), z.unknown()).optional(),
  pricing: z.array(Price).optional(),
}).passthrough();

export const IdeModel = z.object({
  id: z.string().min(1),
  is_ready: z.boolean(),
  input_modalities: z.array(InputModality),
  output_modalities: z.array(OutputModality),
}).passthrough();

export const IdeResponse = z.object({
  data: z.array(IdeModel)
    .refine((models) => models.length > 0, "empty catalog")
    .refine((models) => new Set(models.map((model) => model.id)).size === models.length, "duplicate model IDs"),
}).passthrough();

export type IdeModel = z.infer<typeof IdeModel>;

export const ide = {
  id: "ide",
  name: "Industrial Data Inference",
  modelsDir: "providers/ide/models",
  skipCreates: true,
  sourceID(model) {
    return isChatModel(model) ? model.id : undefined;
  },
  skippedNotice(ids) {
    if (ids.length === 0) return [];
    return [
      `${ids.length} Industrial Data Inference models were not created: the catalog does not publish reasoning controls or exact image types, so they are hand-authored.`,
      `Skipped remote IDs: ${ids.map((id) => `\`${id}\``).join(", ")}`,
    ];
  },
  async fetchModels() {
    return fetchIdeModels();
  },
  parseModels(raw) {
    return IdeResponse.parse(raw).data;
  },
  translateModel(model, context) {
    if (!isChatModel(model)) return undefined;
    const existing = context.existing(model.id);
    if (existing === undefined) return undefined;
    const built = buildIdeModel(model, existing);
    // v1 sees only `image` or `video`, so a list of exact types can look the same as the lab's and be dropped.
    const input = context.authored(model.id)?.modalities?.input;
    if (input === undefined) return { id: model.id, model: built };
    return { id: model.id, model: { ...built, modalities: { ...built.modalities, input } } as SyncedModel };
  },
} satisfies SyncProvider<IdeModel>;

export async function fetchIdeModels(fetcher: typeof fetch = fetch) {
  const response = await fetcher(API_ENDPOINT);
  if (!response.ok) {
    throw new Error(`Industrial Data Inference models request failed: ${response.status} ${response.statusText}`);
  }
  return IdeResponse.parse(await response.json());
}

/** Chat models answer in text. Speech-to-text models (output type `transcription`) are left out. */
function isChatModel(model: IdeModel) {
  return model.output_modalities.some((modality) => modality.type === "text")
    && model.input_modalities.some((modality) => modality.type === "text");
}

function price(prices: z.infer<typeof Price>[] | undefined, type: string) {
  const value = prices?.find((entry) => entry.type === type)?.cost_usd;
  return value === undefined ? undefined : perTokenToPerMillion(value);
}

/**
 * Prices, limits and reasoning support come from the catalog. A model that is listed but not ready (warming up)
 * keeps its file. Modalities and reasoning controls stay hand-authored: the catalog lists image input without the
 * per-model controls each chat template accepts.
 */
export function buildIdeModel(model: IdeModel, existing: ExistingModel): SyncedModel {
  const textIn = model.input_modalities.find((modality) => modality.type === "text");
  const textOut = model.output_modalities.find((modality) => modality.type === "text");
  const input = price(textIn?.pricing, "prompt");
  const output = price(textOut?.pricing, "completion");
  const context = textIn?.supported_inputs?.max_context_length?.value;
  if (input === undefined || output === undefined || context === undefined) {
    throw new Error(`Industrial Data Inference model ${model.id} has no text prices or context length in the catalog`);
  }
  const reasoning = textOut?.supported_parameters !== undefined
    && ("reasoning" in textOut.supported_parameters || "reasoning_effort" in textOut.supported_parameters);
  if (reasoning && existing.reasoning_options === undefined) {
    throw new Error(`Industrial Data Inference model ${model.id} requires hand-authored reasoning_options; the catalog exposes no reasoning controls`);
  }

  const { base_model: baseModel, base_model_omit: baseModelOmit, ...current } = existing;
  const cost = { ...existing.cost, input, output, cache_read: price(textIn?.pricing, "cached_prompt") };
  const limit = {
    ...existing.limit,
    context,
    input: textIn?.supported_inputs?.max_prompt_length?.value,
    output: textOut?.max_length?.value ?? existing.limit?.output,
  };
  const values = {
    ...current,
    reasoning,
    reasoning_options: reasoning ? existing.reasoning_options : undefined,
    cost,
    limit,
  } as SyncedFullModel;

  return baseModel === undefined ? values : factorBaseModel(baseModel, values, limit, baseModelOmit);
}
