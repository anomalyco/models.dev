import { z } from "zod";

import type { ExistingModel, SyncProvider, SyncedModel } from "../index.js";

const API_ENDPOINT = "https://api.azet.io/v1/models";

const Pricing = z.object({
  input_usd_per_1m: z.number().nonnegative(),
  output_usd_per_1m: z.number().nonnegative(),
}).passthrough();

export const AzetModel = z.object({
  id: z.string().min(1),
  context_length: z.number().int().positive().nullish(),
  pricing: Pricing.nullish(),
}).passthrough();

export const AzetResponse = z.object({
  data: z.array(AzetModel).min(1, "AZET returned an empty catalog; refusing to touch local models"),
}).passthrough();

export type AzetModel = z.infer<typeof AzetModel>;

/**
 * GET /v1/models is AZET's public price list and the set of models it serves
 * (https://api.azet.io/docs). It carries the billed input and output price
 * per 1M tokens, so this sync keeps those two prices current and removes files
 * for models AZET no longer lists. Reasoning controls, limits and modalities
 * are hand-authored from live probes and kept. New IDs are reported, not
 * created.
 */
export const azet = {
  id: "azet",
  name: "AZET",
  modelsDir: "providers/azet/models",
  skipCreates: true,
  trackMissingModels: false,
  deleteMissing: true,
  sourceID(model) {
    return tokenPrices(model) === undefined ? undefined : model.id;
  },
  skippedNotice(ids) {
    return ids.length === 0 ? [] : [`AZET models not in the catalog yet: ${ids.join(", ")}`];
  },
  async fetchModels() {
    const response = await fetch(API_ENDPOINT, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) {
      throw new Error(`AZET catalog request failed: ${response.status} ${response.statusText}`);
    }
    return response.json();
  },
  parseModels(raw) {
    return AzetResponse.parse(raw).data;
  },
  translateModel(model, context) {
    const prices = tokenPrices(model);
    const authored = context.authored(model.id);
    if (prices === undefined || authored === undefined) return undefined;
    return { id: model.id, model: buildAzetModel(prices, authored) };
  },
} satisfies SyncProvider<AzetModel>;

export function tokenPrices(model: AzetModel) {
  const pricing = model.pricing;
  if (pricing == null || pricing.input_usd_per_1m <= 0 || pricing.output_usd_per_1m <= 0) return undefined;
  return { input: round(pricing.input_usd_per_1m), output: round(pricing.output_usd_per_1m) };
}

// The list has one input and one output price per model, so a changed price
// replaces the whole cost.
export function buildAzetModel(prices: { input: number; output: number }, authored: ExistingModel): SyncedModel {
  const { id: _id, ...preserved } = authored;
  const unchanged = authored.cost?.input === prices.input && authored.cost?.output === prices.output;
  return {
    ...preserved,
    cost: unchanged ? authored.cost : { input: prices.input, output: prices.output },
  } as SyncedModel;
}

function round(value: number) {
  return Math.round(value * 1_000_000) / 1_000_000;
}
