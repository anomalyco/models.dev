import { z } from "zod";

import type { SyncProvider, SyncedModel } from "../index.js";

const SOURCE = "https://scrokroad.com/pricing.json";

// Exact decimal strings in USD per token, e.g. "0.0000000067". Scaling to 1M tokens introduces float artifacts, so round.
const price = z
  .string()
  .regex(/^\d+(\.\d+)?$/)
  .transform((value) => Number((Number(value) * 1_000_000).toFixed(6)));

export const ScrokroadModel = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9.-]*$/),
    context_length: z.number().int().positive(),
    pricing: z.object({ prompt: price, completion: price, input_cache_read: price }).passthrough(),
  })
  .passthrough();

export const ScrokroadResponse = z
  .object({
    object: z.literal("list"),
    currency: z.literal("USD"),
    unit: z.literal("token"),
    data: z.array(ScrokroadModel).min(1),
  })
  .passthrough();

export type ScrokroadModel = z.infer<typeof ScrokroadModel>;

/**
 * Scrokroad's public price list is authoritative for prices and context. It
 * has no max output or reasoning levels, so new models are not created
 * (`skipCreates`), and a model in maintenance is left out until it is back, so
 * a file missing from one response is reported, not removed
 * (`deleteMissing: false`).
 */
export const scrokroad = {
  id: "scrokroad",
  name: "Scrokroad",
  modelsDir: "providers/scrokroad/models",
  skipCreates: true,
  trackMissingModels: false,
  deleteMissing: false,
  missingNotice(paths) {
    return paths.map((file) => `Scrokroad's price list no longer has ${file}; review for manual deprecation or removal.`);
  },
  async fetchModels() {
    const response = await fetch(SOURCE, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) {
      throw new Error(`Scrokroad price list request failed: ${response.status} ${response.statusText}`);
    }
    return response.json();
  },
  parseModels(raw) {
    return ScrokroadResponse.parse(raw).data;
  },
  translateModel(model, context) {
    const authored = context.authored(model.id);
    const existing = context.existing(model.id);
    if (authored === undefined || existing === undefined) return undefined;
    const { id: _authoredID, ...preserved } = authored;

    // A context equal to the resolved value stays as authored, so an inherited one stays inherited.
    const limit = { ...authored.limit };
    if (model.context_length !== existing.limit?.context) limit.context = model.context_length;

    return {
      id: model.id,
      model: {
        ...preserved,
        ...(Object.keys(limit).length > 0 ? { limit } : {}),
        cost: {
          ...authored.cost,
          input: model.pricing.prompt,
          output: model.pricing.completion,
          cache_read: model.pricing.input_cache_read,
        },
      } as SyncedModel,
    };
  },
} satisfies SyncProvider<ScrokroadModel>;
