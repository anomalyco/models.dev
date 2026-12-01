import { z } from "zod";

import type { ExistingModel, SyncProvider, SyncedModel } from "../index.js";
import { rawLabModel, resolveModelMetadataBaseModel } from "./openrouter.js";

const API_ENDPOINT = "https://api.respan.ai/api/v1/models";

// Prices are USD per million units of `*_price_unit`.
const Pricing = z.object({
  input_cost: z.number().nonnegative().nullish(),
  output_cost: z.number().nonnegative().nullish(),
  input_price_unit: z.string().nullish(),
  output_price_unit: z.string().nullish(),
}).passthrough();

export const RespanModel = z.object({
  id: z.string().min(1),
  owned_by: z.string().nullish(),
  context_length: z.number().int().nonnegative().nullish(),
  pricing: Pricing.nullish(),
}).passthrough();

export const RespanResponse = z.object({
  data: z.array(RespanModel).min(1, "Respan returned an empty catalog; refusing to touch local models"),
}).passthrough();

export type RespanModel = z.infer<typeof RespanModel>;

/**
 * The public list carries only the billed input and output price per model, so
 * this sync keeps those two prices current on the files already in the catalog
 * and preserves everything else as hand-authored: `base_model`, capabilities,
 * cache prices and context tiers. New models are reported, not created.
 */
export const respan = {
  id: "respan",
  name: "Respan",
  modelsDir: "providers/respan/models",
  skipCreates: true,
  trackMissingModels: false,
  deleteMissing: false,
  sourceID(model) {
    return tokenPrices(model) === undefined ? undefined : model.id;
  },
  missingModelID(model) {
    return tokenPrices(model) !== undefined && labChatModel(model.id) ? model.id : undefined;
  },
  skippedNotice(ids) {
    return ids.length === 0 ? [] : [`Respan chat models not in the catalog yet: ${ids.join(", ")}`];
  },
  missingNotice(paths) {
    return paths.map((file) => `Respan's public model list no longer prices ${file}; review it by hand.`);
  },
  async fetchModels() {
    const response = await fetch(API_ENDPOINT, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) {
      throw new Error(`Respan catalog request failed: ${response.status} ${response.statusText}`);
    }
    return response.json();
  },
  parseModels(raw) {
    return RespanResponse.parse(raw).data;
  },
  translateModel(model, context) {
    const prices = tokenPrices(model);
    const authored = context.authored(model.id);
    if (prices === undefined || authored === undefined) return undefined;
    // Reasoning tokens bill as output tokens, so a separate reasoning price
    // left from an earlier output price would contradict the synced one.
    return {
      id: model.id,
      model: buildRespanModel(prices, authored),
      v2Set: { "cost.text.output.reasoning": () => undefined },
    };
  },
} satisfies SyncProvider<RespanModel>;

export function tokenPrices(model: RespanModel) {
  const pricing = model.pricing;
  if (pricing?.input_price_unit !== "token" || pricing.output_price_unit !== "token") return undefined;
  const input = pricing.input_cost;
  const output = pricing.output_cost;
  if (input == null || output == null || input <= 0 || output <= 0) return undefined;
  return { input, output };
}

function labChatModel(id: string) {
  const base = resolveModelMetadataBaseModel(id);
  const lab = base === undefined ? undefined : rawLabModel(base) as {
    status?: string;
    modalities?: { output?: string[] };
    capabilities?: { tools?: { supported?: boolean } };
  } | undefined;
  return lab !== undefined
    && lab.status !== "deprecated"
    && lab.modalities?.output?.length === 1
    && lab.modalities.output[0] === "text"
    && lab.capabilities?.tools?.supported === true;
}

export function buildRespanModel(prices: { input: number; output: number }, authored: ExistingModel): SyncedModel {
  const { id: _id, ...preserved } = authored;
  return {
    ...preserved,
    cost: { ...authored.cost, input: round(prices.input), output: round(prices.output), reasoning: undefined },
  } as SyncedModel;
}

function round(value: number) {
  return Math.round(value * 1_000_000) / 1_000_000;
}
