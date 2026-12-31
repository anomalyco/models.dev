import { z } from "zod";

import type { ExistingModel, SyncProvider, SyncedModel } from "../index.js";

const API_ENDPOINT = "https://api.sidehop.com/v1/models";

export const SidehopModel = z
  .object({
    id: z.string().min(1),
    context_length: z.number().int().positive(),
    pricing: z
      .object({
        input: z.number().nonnegative(),
        output: z.number().nonnegative(),
        unit: z.literal("USD per 1M tokens"),
      })
      .passthrough(),
  })
  .passthrough();

export const SidehopResponse = z
  .object({
    object: z.literal("list"),
    data: z.array(SidehopModel).min(1),
  })
  .passthrough();

export type SidehopModel = z.infer<typeof SidehopModel>;

/**
 * Sidehop's public `/v1/models` states prices (USD per 1M tokens) and context
 * windows. The sync owns those two on files already in the catalog. It states
 * no modalities, output limits or reasoning levels, so new models are reported
 * for hand-authoring (`skipCreates`), and models it stops listing are kept and
 * reported (`deleteMissing: false`).
 */
export const sidehop = {
  id: "sidehop",
  name: "Sidehop",
  modelsDir: "providers/sidehop/models",
  skipCreates: true,
  deleteMissing: false,
  sourceID(model) {
    return model.id;
  },
  missingNotice(paths) {
    return paths.map((file) => `Sidehop /v1/models no longer lists ${file}; review for deprecation or removal.`);
  },
  async fetchModels() {
    const response = await fetch(API_ENDPOINT, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) {
      throw new Error(`Sidehop models request failed: ${response.status} ${response.statusText}`);
    }
    return response.json();
  },
  parseModels(raw) {
    return SidehopResponse.parse(raw).data;
  },
  translateModel(model, context) {
    const authored = context.authored(model.id);
    if (authored === undefined) return undefined;
    return {
      id: model.id,
      model: buildSidehopModel(model, authored, context.existing(model.id)),
    };
  },
} satisfies SyncProvider<SidehopModel>;

/** `authored` is the file as written; `resolved` adds the values it inherits from its `base_model`. */
export function buildSidehopModel(
  model: SidehopModel,
  authored: ExistingModel,
  resolved: ExistingModel = authored,
): SyncedModel {
  const { id: _authoredID, ...preserved } = authored;
  const cost = { ...authored.cost, input: model.pricing.input, output: model.pricing.output };
  // Leave an inherited context window out of the file while it still matches.
  const limit = resolved.limit?.context === model.context_length
    ? authored.limit
    : { ...authored.limit, context: model.context_length };

  return { ...preserved, cost, limit } as SyncedModel;
}
