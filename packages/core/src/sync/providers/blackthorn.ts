import { z } from "zod";

import type { ExistingModel, SyncedModel, SyncProvider } from "../index.js";

const API_ENDPOINT = "https://bt-api.arcium.com/v1/models";

export const BlackthornModel = z
  .object({
    id: z.string().min(1),
    context_length: z.number().int().positive(),
    max_completion_tokens: z.number().int().positive(),
    // `usd` is per 1M tokens, as the unit says. Another unit must fail the run.
    pricing: z
      .object({
        unit: z.literal("1M tokens"),
        usd: z
          .object({
            input: z.number().nonnegative(),
            cached: z.number().nonnegative().optional(),
            output: z.number().nonnegative(),
          })
          .passthrough(),
      })
      .passthrough(),
  })
  .passthrough();

export const BlackthornResponse = z
  .object({
    object: z.literal("list"),
    data: z
      .array(BlackthornModel)
      .min(1)
      .refine(
        (models) => new Set(models.map((model) => model.id)).size === models.length,
        "Duplicate Blackthorn model IDs",
      ),
  })
  .passthrough();

export type BlackthornModel = z.infer<typeof BlackthornModel>;

/**
 * Blackthorn's public `/v1/models` states prices and limits. Reasoning levels,
 * tool details and structured output are hand-authored: the endpoint lists the
 * parameters a model accepts, not their values or whether a schema is enforced.
 * So the sync only updates existing files (`skipCreates`), and reports a model
 * missing from the list instead of removing it (`deleteMissing: false`).
 */
export const blackthorn = {
  id: "blackthorn",
  name: "Arcium Blackthorn",
  modelsDir: "providers/blackthorn/models",
  skipCreates: true,
  trackMissingModels: true,
  deleteMissing: false,
  sourceID(model) {
    return model.id;
  },
  missingNotice(paths) {
    return paths.map(
      (file) => `Blackthorn /v1/models no longer lists ${file}; review for manual deprecation or removal.`,
    );
  },
  async fetchModels() {
    const response = await fetch(API_ENDPOINT);
    if (!response.ok) {
      throw new Error(`Blackthorn models request failed: ${response.status} ${response.statusText}`);
    }
    return response.json();
  },
  parseModels(raw) {
    return BlackthornResponse.parse(raw).data;
  },
  translateModel(model, context) {
    const authored = context.authored(model.id);
    if (authored === undefined) return undefined;
    return { id: model.id, model: buildBlackthornModel(model, authored) };
  },
} satisfies SyncProvider<BlackthornModel>;

export function buildBlackthornModel(model: BlackthornModel, authored: ExistingModel): SyncedModel {
  const { id: _authoredID, ...preserved } = authored;
  const { input, cached, output } = model.pricing.usd;
  return {
    ...preserved,
    cost: { ...authored.cost, input, output, cache_read: cached },
    limit: { ...authored.limit, context: model.context_length, output: model.max_completion_tokens },
  } as SyncedModel;
}
