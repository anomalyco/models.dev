import { z } from "zod";

import type { ExistingModel, SyncProvider, SyncedModel } from "../index.js";

const CATALOG_ENDPOINT = "https://neon.com/models.json";

const NeonTier = z
  .object({
    input: z.number().nonnegative(),
    output: z.number().nonnegative().optional(),
    cache_read: z.number().nonnegative().optional(),
    cache_write: z.number().nonnegative().optional(),
    tier: z.object({
      type: z.literal("context").default("context"),
      size: z.number().int().nonnegative(),
    }),
  })
  .passthrough();

const NeonCost = z
  .object({
    input: z.number().nonnegative(),
    output: z.number().nonnegative().optional(),
    cache_read: z.number().nonnegative().optional(),
    cache_write: z.number().nonnegative().optional(),
    input_audio: z.number().nonnegative().optional(),
    tiers: z.array(NeonTier).optional(),
  })
  .passthrough();

const NeonLimit = z
  .object({
    context: z.number().int().nonnegative().optional(),
    input: z.number().int().nonnegative().optional(),
    output: z.number().int().nonnegative().optional(),
  })
  .passthrough();

export const NeonModel = z
  .object({
    id: z.string().min(1),
    lab: z.string().min(1),
    type: z.string().optional(),
    cost: NeonCost.optional(),
    limit: NeonLimit.optional(),
  })
  .passthrough();

export const NeonResponse = z
  .object({
    neon: z
      .object({
        models: z.record(z.string(), NeonModel),
      })
      .passthrough(),
  })
  .passthrough();

export type NeonModel = z.infer<typeof NeonModel>;

export const neon = {
  id: "neon",
  name: "Neon",
  modelsDir: "providers/neon/models",
  // New IDs need hand-authored base_model, reasoning controls, cache and API tables.
  skipCreates: true,
  trackMissingModels: true,
  // models.json is the authoritative catalog; absent IDs are retired.
  deleteMissing: true,
  sourceID(model) {
    return model.id;
  },
  skippedNotice(ids) {
    if (ids.length === 0) return [];
    return [
      `${ids.length} Neon models have no local catalog file and were not created; author their base_model, reasoning controls, cache and API tables: ${ids.map((id) => `\`${id}\``).join(", ")}`,
    ];
  },
  async fetchModels() {
    const response = await fetch(CATALOG_ENDPOINT);
    if (!response.ok) {
      throw new Error(`Neon models request failed: ${response.status} ${response.statusText}`);
    }
    return response.json();
  },
  parseModels(raw) {
    const models = Object.values(NeonResponse.parse(raw).neon.models);
    if (models.length === 0) throw new Error("Neon model catalog is empty");
    return models;
  },
  translateModel(model, context) {
    const authored = context.authored(model.id);
    if (authored === undefined) return undefined;
    // Media and decision models carry v2-only costs/limits; keep them hand-authored.
    if (model.type !== undefined || context.v2?.(model.id)?.type !== undefined) {
      return { id: model.id, model: authored as SyncedModel };
    }

    const existing = context.existing(model.id);
    const cost = buildCost(model.cost);
    const limit = buildLimit(model.limit, authored, existing);
    const { cost: _cost, limit: _limit, ...rest } = authored;
    return {
      id: model.id,
      model: {
        ...rest,
        ...(cost === undefined ? {} : { cost }),
        ...(limit === undefined ? {} : { limit }),
      } as SyncedModel,
    };
  },
} satisfies SyncProvider<NeonModel>;

function buildCost(cost: NeonModel["cost"]): ExistingModel["cost"] {
  if (cost === undefined) return undefined;
  const result = {
    input: cost.input,
    output: cost.output ?? 0,
    ...(cost.cache_read === undefined ? {} : { cache_read: cost.cache_read }),
    ...(cost.cache_write === undefined ? {} : { cache_write: cost.cache_write }),
    ...(cost.input_audio === undefined ? {} : { input_audio: cost.input_audio }),
    ...(cost.tiers === undefined
      ? {}
      : {
          tiers: cost.tiers.map((tier) => ({
            input: tier.input,
            output: tier.output ?? cost.output ?? 0,
            ...(tier.cache_read === undefined ? {} : { cache_read: tier.cache_read }),
            ...(tier.cache_write === undefined ? {} : { cache_write: tier.cache_write }),
            tier: { type: "context" as const, size: tier.tier.size },
          })),
        }),
  };
  return result as ExistingModel["cost"];
}

function buildLimit(
  limit: NeonModel["limit"],
  authored: ExistingModel,
  existing: ExistingModel | undefined,
): ExistingModel["limit"] {
  if (limit === undefined) return undefined;
  const result: Partial<NonNullable<ExistingModel["limit"]>> = {};
  for (const key of ["context", "input", "output"] as const) {
    const value = limit[key];
    if (value === undefined) continue;
    if (authored.limit?.[key] !== undefined || existing?.limit?.[key] !== value) {
      result[key] = value;
    }
  }
  return Object.keys(result).length === 0 ? undefined : result;
}
