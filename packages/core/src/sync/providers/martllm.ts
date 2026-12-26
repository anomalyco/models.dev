import { z } from "zod";

import type { ExistingModel, SyncProvider, SyncedModel } from "../index.js";

const API_ENDPOINT = "https://api.martllm.com/v1/models?type=chat";

// Prices are USD per million tokens as returned for the cheapest live offer.
const Pricing = z.object({
  input_usd: z.number().nonnegative().nullish(),
  output_usd: z.number().nonnegative().nullish(),
  cache_read_usd: z.number().nonnegative().nullish(),
}).passthrough();

export const MartllmModel = z.object({
  id: z.string().min(1),
  available: z.boolean().nullish(),
  pricing: Pricing.nullish(),
}).passthrough();

export const MartllmResponse = z.object({
  data: z.array(MartllmModel).min(1, "MartLLM returned an empty catalog; refusing to touch local models"),
}).passthrough();

export type MartllmModel = z.infer<typeof MartllmModel>;

/**
 * MartLLM is an open market: GET /v1/models is public and lists the current
 * cheapest offer per model. This sync keeps the prices current on the files
 * already in the catalog and preserves everything else as hand-authored.
 * New models are reported, not created.
 */
export const martllm = {
  id: "martllm",
  name: "MartLLM",
  modelsDir: "providers/martllm/models",
  skipCreates: true,
  trackMissingModels: false,
  deleteMissing: false,
  sourceID(model) {
    return tokenPrices(model) === undefined ? undefined : model.id;
  },
  skippedNotice(ids) {
    if (ids.length === 0) return [];
    return [`MartLLM lists ${ids.length} models not in the catalog yet; first five: ${ids.slice(0, 5).join(", ")}`];
  },
  missingNotice(paths) {
    return paths.map((file) => `MartLLM's public model list no longer prices ${file}; review it by hand.`);
  },
  async fetchModels() {
    const response = await fetch(API_ENDPOINT, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) {
      throw new Error(`MartLLM catalog request failed: ${response.status} ${response.statusText}`);
    }
    return response.json();
  },
  parseModels(raw) {
    return MartllmResponse.parse(raw).data;
  },
  translateModel(model, context) {
    const prices = tokenPrices(model);
    const authored = context.authored(model.id);
    if (prices === undefined || authored === undefined) return undefined;
    return { id: model.id, model: buildMartllmModel(prices, authored) };
  },
} satisfies SyncProvider<MartllmModel>;

export function tokenPrices(model: MartllmModel) {
  if (model.available === false) return undefined;
  const pricing = model.pricing;
  const input = pricing?.input_usd;
  const output = pricing?.output_usd;
  if (input == null || output == null || input <= 0 || output <= 0) return undefined;
  const cacheRead = pricing?.cache_read_usd;
  return {
    input: round(input),
    output: round(output),
    cacheRead: cacheRead != null && cacheRead >= 0 ? round(cacheRead) : undefined,
  };
}

export function buildMartllmModel(
  prices: { input: number; output: number; cacheRead?: number },
  authored: ExistingModel,
): SyncedModel {
  const { id: _id, ...preserved } = authored;
  const unchanged = authored.cost?.input === prices.input
    && authored.cost?.output === prices.output
    && (prices.cacheRead === undefined || authored.cost?.cache_read === prices.cacheRead);
  if (unchanged) return { ...preserved, cost: authored.cost } as SyncedModel;
  const cacheRead = prices.cacheRead ?? authored.cost?.cache_read;
  return {
    ...preserved,
    cost: {
      ...authored.cost,
      input: prices.input,
      output: prices.output,
      ...(cacheRead === undefined ? {} : { cache_read: cacheRead }),
    },
  } as SyncedModel;
}

function round(value: number) {
  return Math.round(value * 1_000_000) / 1_000_000;
}
