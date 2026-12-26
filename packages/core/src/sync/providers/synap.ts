import { z } from "zod";

import type { CostFactorV2 } from "../../schema-v2.js";
import { batchV2Set } from "../batch.js";
import type { ExistingModel, SyncedFullModel, SyncedModel, SyncProvider } from "../index.js";
import { factorBaseModel } from "./openrouter.js";

// Synap402's public catalog (https://synap402.com/docs.html): no key needed. It lists
// every ID the API accepts, including routers and aliases that resolve to other rows.
const API_ENDPOINT = "https://synap402.com/v1/models";

// A list this short is a broken response, not a mass retirement: absence removes a file.
const MIN_CHAT_MODELS = 5;

const PerMillion = z.number().finite().nonnegative();

const Pricing = z.object({
  currency: z.literal("USD"),
  prompt_per_million: PerMillion,
  // Input-only embedding rows publish null: there is no output price to bill.
  // Chat rows still require a numeric price before they can be translated.
  completion_per_million: PerMillion.nullable(),
  cached_prompt_per_million: PerMillion.optional(),
  batch_prompt_per_million: PerMillion.optional(),
  batch_completion_per_million: PerMillion.optional(),
}).passthrough();

const Limit = z.number().int().positive().nullable();

export const SynapModel = z.object({
  id: z.string().min(1),
  // fleet (Synap402's own GPUs), upstream (brokered), router (synap-v1, synap-v1-pro) or alias (team-*).
  route: z.string(),
  available: z.boolean(),
  // Only some rows carry it; a row without it is served while available.
  is_ready: z.boolean().nullable().optional(),
  pricing: Pricing.optional(),
  batch: z.object({ eligible: z.boolean() }).passthrough().optional(),
  top_provider: z.object({ context_length: Limit, max_completion_tokens: Limit }).passthrough(),
  architecture: z.object({ output_modalities: z.array(z.string()) }).passthrough().nullable(),
}).passthrough();

export type SynapModel = z.infer<typeof SynapModel>;

export const SynapResponse = z.object({ data: z.array(SynapModel) }).passthrough();

// Routers and aliases resolve to rows the catalog already lists.
function isCatalogRow(model: SynapModel) {
  return model.route !== "router" && model.route !== "alias";
}

// The feed gives chat rows a text-output architecture; the embedding row has none.
function isChatRow(model: SynapModel) {
  return model.architecture?.output_modalities.includes("text") === true;
}

// A served row: listed as available, and not flagged as not ready.
function isServed(model: SynapModel) {
  return model.available && model.is_ready !== false;
}

export const synap = {
  id: "synap",
  name: "Synap402",
  modelsDir: "providers/synap/models",
  // Rows the feed drops, or lists as unavailable or not ready, are removed.
  deleteMissing: true,
  // Reasoning controls, input formats and tool details come from live probes the feed
  // can't express, so a new ID is left to a hand-authored PR from the host.
  skipCreates: true,
  trackMissingModels: false,
  sourceID(model) {
    return isCatalogRow(model) && isServed(model) ? model.id : undefined;
  },
  skippedNotice(ids) {
    if (ids.length === 0) return [];
    return [
      `${ids.length} Synap402 models were not created: their reasoning controls and input formats are hand-authored.`,
      `Skipped remote IDs: ${ids.map((id) => `\`${id}\``).join(", ")}`,
    ];
  },
  async fetchModels() {
    return fetchSynapModels();
  },
  parseModels(raw) {
    return parseSynapModels(raw);
  },
  translateModel(model, context) {
    if (!isCatalogRow(model) || !isServed(model)) return undefined;
    const existing = context.existing(model.id);
    if (existing === undefined) return undefined;
    const batch = synapBatch(model);
    return {
      id: model.id,
      model: isChatRow(model) ? buildSynapModel(model, existing) : buildSynapEmbeddingModel(model, existing),
      v2Set: "factor" in batch ? batchV2Set(batch.factor) : {},
      notices: "reason" in batch ? [`${model.id}: batch price not synced: ${batch.reason}`] : undefined,
    };
  },
} satisfies SyncProvider<SynapModel>;

export async function fetchSynapModels(fetcher: typeof fetch = fetch) {
  const response = await fetcher(API_ENDPOINT);
  if (!response.ok) {
    throw new Error(`Synap402 models request failed: ${response.status} ${response.statusText}`);
  }
  return response.json();
}

// Empty, truncated and duplicate-ID lists fail before any file is touched.
export function parseSynapModels(raw: unknown) {
  const models = SynapResponse.parse(raw).data;
  const seen = new Set<string>();
  for (const model of models) {
    if (seen.has(model.id)) throw new Error(`Synap402 feed lists ${model.id} twice`);
    seen.add(model.id);
  }
  const chat = models.filter((model) => isCatalogRow(model) && isChatRow(model)).length;
  if (chat < MIN_CHAT_MODELS) {
    throw new Error(`Synap402 feed lists ${chat} chat models, fewer than ${MIN_CHAT_MODELS}: refusing to treat it as complete`);
  }
  return models;
}

// The feed states the list prices, the cached-input price and the served limits
// (top_provider); everything else in the file is hand-authored and kept.
export function buildSynapModel(model: SynapModel, existing: ExistingModel): SyncedModel {
  const pricing = model.pricing;
  const context = model.top_provider.context_length;
  const output = model.top_provider.max_completion_tokens;
  if (pricing === undefined || pricing.completion_per_million === null || context === null || output === null) {
    throw new Error(`Synap402 model ${model.id} is missing a price or limit in the feed`);
  }

  const { base_model: baseModel, base_model_omit: baseModelOmit, ...current } = existing;
  const input = round(pricing.prompt_per_million);
  const cached = pricing.cached_prompt_per_million === undefined ? undefined : round(pricing.cached_prompt_per_million);
  const cost = {
    ...existing.cost,
    input,
    output: round(pricing.completion_per_million),
    // A cached price equal to the list price is no discount, so no cache read price.
    cache_read: cached !== undefined && cached < input ? cached : undefined,
  };
  const limit = { ...existing.limit, context, output: Math.min(output, context) };
  const values = { ...current, cost, limit } as SyncedFullModel;

  return baseModel === undefined
    ? values
    : factorBaseModel(baseModel, values, limit, baseModelOmit);
}

// Embedding rows carry only an input price: no limits, and no output to bill.
// POST /v1/embeddings bills every input token at the list price and has no cached-input
// discount, so the feed's cached_prompt_per_million is deliberately not synced here.
export function buildSynapEmbeddingModel(model: SynapModel, existing: ExistingModel): SyncedModel {
  if (model.pricing === undefined) {
    throw new Error(`Synap402 model ${model.id} is missing a price in the feed`);
  }
  const { base_model: baseModel, base_model_omit: baseModelOmit, ...current } = existing;
  const cost = { ...existing.cost, input: round(model.pricing.prompt_per_million), output: 0, cache_read: undefined };
  const values = { ...current, cost } as SyncedFullModel;

  return baseModel === undefined
    ? values
    : factorBaseModel(baseModel, values, existing.limit, baseModelOmit);
}

/**
 * The batch multiplier from the feed's batch prices. Synap402 publishes batch input and
 * output prices but no batch cached-input price, so the factor names `input.price` and
 * `output` and leaves cache reads at their own price. A row that isn't batch-eligible
 * loses its multiplier; prices that no ratio reproduces keep the file's and are reported.
 */
export function synapBatch(model: SynapModel): { factor: CostFactorV2 | undefined } | { reason: string } {
  const pricing = model.pricing;
  const batchInput = pricing?.batch_prompt_per_million;
  const batchOutput = pricing?.batch_completion_per_million;
  if (pricing === undefined || model.batch?.eligible !== true || batchInput === undefined || batchOutput === undefined) {
    return { factor: undefined };
  }
  const inputRatio = ratio(pricing.prompt_per_million, batchInput);
  if (!isChatRow(model) && pricing.completion_per_million === null) {
    return inputRatio === undefined
      ? { reason: "no ratio of at most 8 decimals reproduces the batch input price" }
      : { factor: { text: { input: { price: inputRatio } } } };
  }
  if (pricing.completion_per_million === null) {
    return { reason: "chat model is missing an output price" };
  }
  const outputRatio = ratio(pricing.completion_per_million, batchOutput);
  if (inputRatio === undefined || outputRatio === undefined) {
    return { reason: "no ratio of at most 8 decimals reproduces the batch prices" };
  }
  return { factor: { text: { input: { price: inputRatio }, output: outputRatio } } };
}

// The ratio, at the fewest decimals from 4, that gives the batch price from the list
// price at the 6 decimals prices are rounded to (as in ../batch.ts).
function ratio(base: number, batch: number) {
  if (base <= 0 || batch > base) return undefined;
  for (let decimals = 4; decimals <= 8; decimals++) {
    const value = Math.round((batch / base) * 10 ** decimals) / 10 ** decimals;
    if (Math.round(base * value * 1e6) === Math.round(batch * 1e6)) return value;
  }
  return undefined;
}

function round(value: number) {
  return Math.round(value * 1e6) / 1e6;
}
