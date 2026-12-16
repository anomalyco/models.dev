import { readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";

import type { ExistingModel, SyncProvider, SyncedModel } from "../index.js";
import { resolveModelMetadataBaseModel } from "./openrouter.js";

const API_ENDPOINT = "https://api.respan.ai/api/v1/models";
const MODELS_DIR = path.join(import.meta.dir, "..", "..", "..", "..", "..", "models");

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

// Price parts the public list doesn't carry. They come from the lab's list, so
// they no longer hold once Respan bills a model at another price.
const LAB_PRICE_PATHS = [
  "cost.text.input.cache",
  "cost.text.input.overrides",
  "cost.text.output.reasoning",
  "cost.text.output.overrides",
  "cost.multipliers",
  "cost.audio",
];

/**
 * The public list carries only the billed input and output price per model, so
 * this sync keeps those two prices current on the files already in the catalog
 * and preserves everything else as hand-authored. New models are reported, not
 * created.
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
  skippedNotice(ids) {
    const chat = ids.filter(labChatModel);
    return chat.length === 0 ? [] : [`Respan chat models not in the catalog yet: ${chat.join(", ")}`];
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
    const synced = buildRespanModel(prices, authored);
    if (synced.cost === authored.cost) return { id: model.id, model: synced };
    return {
      id: model.id,
      model: synced,
      v2Set: Object.fromEntries(LAB_PRICE_PATHS.map((key) => [key, () => undefined])),
    };
  },
} satisfies SyncProvider<RespanModel>;

export function tokenPrices(model: RespanModel) {
  const pricing = model.pricing;
  if (pricing?.input_price_unit !== "token" || pricing.output_price_unit !== "token") return undefined;
  const input = pricing.input_cost;
  const output = pricing.output_cost;
  if (input == null || output == null || input <= 0 || output <= 0) return undefined;
  return { input: round(input), output: round(output) };
}

// Respan serves Claude under Anthropic's dotted names (claude-sonnet-5.5); the
// anthropic/ form maps them onto the lab's dashed files.
export function respanBaseModel(id: string) {
  return resolveModelMetadataBaseModel(id)
    ?? (id.startsWith("claude-") ? resolveModelMetadataBaseModel(`anthropic/${id}`) : undefined);
}

function labChatModel(id: string) {
  const base = respanBaseModel(id);
  if (base === undefined) return false;
  let lab: {
    status?: string;
    modalities?: { output?: string[] };
    capabilities?: { tools?: { supported?: boolean } };
  };
  try {
    lab = Bun.TOML.parse(readFileSync(path.join(MODELS_DIR, `${base}.toml`), "utf8")) as typeof lab;
  } catch {
    return false;
  }
  return lab.status !== "deprecated"
    && lab.modalities?.output?.length === 1
    && lab.modalities.output[0] === "text"
    && lab.capabilities?.tools?.supported === true;
}

/**
 * A changed price replaces the whole cost: cache prices, tiers, a reasoning
 * price, audio prices and multipliers came from the lab's list and are dropped
 * with it.
 */
export function buildRespanModel(prices: { input: number; output: number }, authored: ExistingModel): SyncedModel {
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
