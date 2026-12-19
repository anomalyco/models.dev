import { z } from "zod";

import type { ExistingModel, SyncedFullModel, SyncedModel, SyncProvider } from "../index.js";
import { CostV2 } from "../../schema-v2.js";
import { factorBaseModel } from "./openrouter.js";

// Public and unauthenticated: the same data the pricing page at https://www.openlux.ai/console/models renders.
const API_ENDPOINT = "https://www.openlux.ai/api/pricing_new?lang=en";

export const OpenLuxModel = z.object({
  model_name: z.string().min(1),
  // 0 = billed per token; other types are billed per call or per unit and have no token price.
  quota_type: z.number().int(),
  model_ratio: z.number().nonnegative().optional(),
  completion_ratio: z.number().nonnegative().optional(),
  cache_ratio: z.number().nonnegative().nullish(),
  cache_creation_5m_ratio: z.number().nonnegative().nullish(),
  cache_creation_1h_ratio: z.number().nonnegative().nullish(),
  enable_groups: z.array(z.string()).nullish(),
}).passthrough();

export const OpenLuxResponse = z.object({
  data: z.array(OpenLuxModel),
  group_ratio: z.record(z.string(), z.number().nonnegative()),
  retired_models: z.array(z.object({ model: z.string().min(1) }).passthrough()).nullish(),
}).passthrough();

export type OpenLuxModel = z.infer<typeof OpenLuxModel> & {
  /** The lowest multiplier among the model's groups, which the pricing page shows by default. */
  groupRatio?: number;
  retired?: boolean;
};

export function parseOpenLuxModels(raw: unknown): OpenLuxModel[] {
  const source = OpenLuxResponse.parse(raw);
  const ratios = (model: z.infer<typeof OpenLuxModel>) =>
    (model.enable_groups ?? []).map((group) => source.group_ratio[group]).filter((ratio) => ratio !== undefined);
  const models: OpenLuxModel[] = source.data.map((model) => {
    const groups = ratios(model);
    return { ...model, groupRatio: groups.length === 0 ? undefined : Math.min(...groups) };
  });
  const listed = new Set(models.map((model) => model.model_name));
  // A retired model is listed separately with its replacement and drops out of `data`.
  for (const row of source.retired_models ?? []) {
    if (listed.has(row.model)) continue;
    models.push({ model_name: row.model, quota_type: 0, retired: true });
  }
  return models;
}

function isTokenModel(model: OpenLuxModel) {
  return model.retired !== true && model.quota_type === 0 && model.model_ratio !== undefined && model.groupRatio !== undefined;
}

export const openlux = {
  id: "openlux",
  name: "OpenLux",
  modelsDir: "providers/openlux/models",
  // Lab mappings, reasoning controls and the reasoning field are checked live per model, so new IDs are left out
  // instead of creating a file. A model that drops out of the list keeps its file unless OpenLux lists it as retired.
  skipCreates: true,
  deleteMissing: false,
  sourceID(model) {
    return isTokenModel(model) ? model.model_name : undefined;
  },
  retiredIDs(models) {
    return models.filter((model) => model.retired === true).map((model) => model.model_name);
  },
  skippedNotice(ids) {
    if (ids.length === 0) return [];
    return [`${ids.length} OpenLux models were not created because their lab mapping and reasoning controls need hand-authored metadata.`];
  },
  async fetchModels() {
    const response = await fetch(API_ENDPOINT);
    if (!response.ok) {
      throw new Error(`OpenLux pricing request failed: ${response.status} ${response.statusText}`);
    }
    return response.json();
  },
  parseModels: (raw) => parseOpenLuxModels(raw),
  translateModel(model, context) {
    const existing = context.existing(model.model_name);
    if (existing === undefined || !isTokenModel(model)) return undefined;
    const cost = CostV2.safeParse(context.v2?.(model.model_name)?.cost);
    const write = cacheWrite(model, cost.success ? cost.data.text?.input?.cache?.write : undefined);
    return {
      id: model.model_name,
      model: buildOpenLuxModel(model, existing),
      v2Set: write === undefined ? undefined : { "cost.text.input.cache.write": write },
    };
  },
} satisfies SyncProvider<OpenLuxModel>;

// USD per 1M tokens (new-api ratio convention): input = model_ratio x 2 x group multiplier, and output, cache read
// and cache write are the input price times their own ratios. A missing cache ratio bills cached input at the input price.
export function openLuxPrices(model: OpenLuxModel) {
  const input = (model.model_ratio ?? 0) * 2 * (model.groupRatio ?? 1);
  const times = (ratio: number | null | undefined) => (ratio ? round(input * ratio) : undefined);
  return {
    input: round(input),
    output: round(input * (model.completion_ratio ?? 1)),
    cacheRead: times(model.cache_ratio) ?? round(input),
    write5m: times(model.cache_creation_5m_ratio),
    write1h: times(model.cache_creation_1h_ratio),
  };
}

// Only token prices come from the list; limits, capabilities and everything else in the file are hand-authored and kept.
export function buildOpenLuxModel(model: OpenLuxModel, existing: ExistingModel): SyncedModel {
  const prices = openLuxPrices(model);
  const { base_model: baseModel, base_model_omit: baseModelOmit, ...current } = existing;
  const cost = {
    ...existing.cost,
    input: prices.input,
    output: prices.output,
    // Only a cache price already in the file is updated: the list gives every model a cache rate, including models
    // whose upstream doesn't cache.
    cache_read: existing.cost?.cache_read === undefined ? undefined : prices.cacheRead,
    // v1 keeps one cache write price, the first TTL listed; the full TTL map is set through v2Set.
    cache_write: existing.cost?.cache_write === undefined ? undefined : (prices.write5m ?? prices.write1h ?? existing.cost.cache_write),
  };
  const values = { ...current, cost } as SyncedFullModel;
  return baseModel === undefined ? values : factorBaseModel(baseModel, values, existing.limit, baseModelOmit);
}

// Updates the TTLs the file already prices, and leaves the write price alone when the file has none.
function cacheWrite(model: OpenLuxModel, current: unknown) {
  if (current === null || typeof current !== "object") return undefined;
  const prices = openLuxPrices(model);
  const next: Record<string, number> = { ...(current as Record<string, number>) };
  if ("5m" in next && prices.write5m !== undefined) next["5m"] = prices.write5m;
  if ("1h" in next && prices.write1h !== undefined) next["1h"] = prices.write1h;
  return next;
}

function round(value: number) {
  // toFixed rounds the exact binary value; Math.round(value * 1e6) can tip a value just under half a unit up.
  return Number(value.toFixed(6));
}
