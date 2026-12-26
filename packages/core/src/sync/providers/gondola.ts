import { z } from "zod";

import type { ExistingModel, SyncProvider, SyncedModel } from "../index.js";

const API_ENDPOINT = "https://api.gondola-ai.com/v1/models";

const price = z.number().nonnegative().nullish();

export const GondolaModel = z
  .object({
    id: z.string().min(1),
    pricing: z
      .object({
        input_usd_per_mtok: price,
        output_usd_per_mtok: price,
        cached_input_usd_per_mtok: price,
        cache_write_usd_per_mtok: price,
      })
      .passthrough()
      .nullish(),
  })
  .passthrough();

export const GondolaResponse = z.object({ data: z.array(GondolaModel).min(1) }).passthrough();

export type GondolaModel = z.infer<typeof GondolaModel>;

/**
 * Sellers set Gondola's prices, so they move during the day. This sync reprices
 * the files already in the catalog from the public model list and leaves every
 * other field as authored.
 */
export const gondola = {
  id: "gondola",
  name: "Gondola",
  modelsDir: "providers/gondola/models",
  skipCreates: true,
  trackMissingModels: false,
  deleteMissing: false,
  missingNotice(paths) {
    return paths.map((file) => `Gondola /v1/models no longer prices ${file}; review it by hand.`);
  },
  async fetchModels() {
    const response = await fetch(API_ENDPOINT, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) {
      throw new Error(`Gondola models request failed: ${response.status} ${response.statusText}`);
    }
    return response.json();
  },
  parseModels(raw) {
    return GondolaResponse.parse(raw).data;
  },
  translateModel(model, context) {
    const authored = context.authored(model.id);
    if (authored === undefined || !model.pricing?.input_usd_per_mtok || !model.pricing.output_usd_per_mtok) {
      return undefined;
    }
    return { id: model.id, model: buildGondolaModel(model, authored) };
  },
} satisfies SyncProvider<GondolaModel>;

export function buildGondolaModel(model: GondolaModel, authored: ExistingModel): SyncedModel {
  const { id: _id, ...preserved } = authored;
  const old = authored.cost;
  const base = {
    input: model.pricing?.input_usd_per_mtok ?? undefined,
    output: model.pricing?.output_usd_per_mtok ?? undefined,
    cache_read: model.pricing?.cached_input_usd_per_mtok ?? undefined,
    cache_write: model.pricing?.cache_write_usd_per_mtok ?? undefined,
  };
  // The list has no long-context prices. Each keeps its multiple of the base price.
  const scale = (tier: number | undefined, from: number | undefined, to: number | undefined) =>
    tier === undefined || !from || to === undefined ? undefined : round(round(tier / from, 4) * to, 6);
  const tiers = old?.tiers?.map((tier) => ({
    ...tier,
    input: scale(tier.input, old.input, base.input),
    output: scale(tier.output, old.output, base.output),
    cache_read: scale(tier.cache_read, old.cache_read, base.cache_read),
    cache_write: scale(tier.cache_write, old.cache_write, base.cache_write),
  }));

  return { ...preserved, cost: { ...old, ...base, tiers } } as SyncedModel;
}

function round(value: number, digits: number) {
  return Number(value.toFixed(digits));
}
