import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { z } from "zod";

import type { ExistingModel, SyncProvider, SyncedModel } from "../index.js";

const CATALOG_ENDPOINT = "https://neon.com/models.json";
// A truncated static catalog must not stage deletions; the live catalog has ~77 rows.
const MIN_MODELS = 20;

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
    modalities: z
      .object({
        input: z.array(z.string()).optional(),
        output: z.array(z.string()).optional(),
      })
      .passthrough()
      .optional(),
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
    return isZeroPlaceholder(model) ? undefined : model.id;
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
    if (models.length < MIN_MODELS) {
      throw new Error(`Neon model catalog has ${models.length} rows, expected at least ${MIN_MODELS}`);
    }
    return models;
  },
  translateModel(model, context) {
    const authored = context.authored(model.id);
    if (authored === undefined) return undefined;
    // Media and decision models carry v2-only costs/limits; keep them hand-authored.
    if (
      model.type !== undefined
      || context.v2?.(model.id)?.type !== undefined
      || model.modalities?.output?.some((modality) => modality !== "text") === true
    ) {
      return { id: model.id, model: authored as SyncedModel };
    }

    const existing = context.existing(model.id);
    const placeholder = isZeroPlaceholder(model);
    const cost = model.cost?.output === undefined || placeholder ? undefined : buildCost(model.cost);
    const limit = buildLimit(model.limit, authored, existing, labLimit(authored.base_model, context.catalogRoot));
    const { cost: authoredCost, limit: _limit, ...rest } = authored;
    const notices = placeholder
      ? [`Neon ${model.id} catalog row has a $0 placeholder price; kept the authored prices`]
      : model.cost !== undefined && model.cost.output === undefined
        ? [`Neon ${model.id} catalog row omits cost.output; kept the authored prices`]
        : undefined;
    return {
      id: model.id,
      model: {
        ...rest,
        ...(cost === undefined
          ? (authoredCost === undefined ? {} : { cost: authoredCost })
          : { cost }),
        ...(limit === undefined ? {} : { limit }),
      } as SyncedModel,
      ...(notices === undefined ? {} : { notices }),
    };
  },
} satisfies SyncProvider<NeonModel>;

function isZeroPlaceholder(model: NeonModel) {
  return model.cost !== undefined && model.cost.input === 0 && (model.cost.output ?? 0) === 0;
}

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
  lab: ExistingModel["limit"],
): ExistingModel["limit"] {
  if (limit === undefined) return authored.limit;
  const result: Partial<NonNullable<ExistingModel["limit"]>> = { ...authored.limit };
  for (const key of ["context", "input", "output"] as const) {
    const value = limit[key];
    if (value === undefined) continue;
    if (lab?.[key] === value) {
      delete result[key];
      continue;
    }
    if (authored.limit?.[key] !== undefined || existing?.limit?.[key] !== value) {
      result[key] = value;
    }
  }
  return Object.keys(result).length === 0 ? undefined : result;
}

function labLimit(
  baseModel: string | undefined,
  catalogRoot: string | undefined,
): ExistingModel["limit"] {
  if (baseModel === undefined || catalogRoot === undefined) return undefined;
  const seen = new Set<string>();
  let id: string | undefined = baseModel;
  while (id !== undefined && !seen.has(id)) {
    seen.add(id);
    const file = path.join(catalogRoot, "models", `${id}.toml`);
    if (!existsSync(file)) return undefined;
    const toml = Bun.TOML.parse(readFileSync(file, "utf8")) as {
      limit?: ExistingModel["limit"];
      base_model?: string;
    };
    if (toml.limit !== undefined) return toml.limit;
    id = toml.base_model;
  }
  return undefined;
}
