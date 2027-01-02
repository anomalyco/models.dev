import { z } from "zod";

import type { ExistingModel, SyncedFullModel, SyncedModel, SyncProvider } from "../index.js";
import { factorBaseModel } from "./openrouter.js";

// Linkrra AI's public catalog (https://linkrra.ai/docs/): no key needed. It lists every
// ID the API accepts, including the embedding model.
const API_ENDPOINT = "https://ai.linkrra.com/v1/models";

// A list this short is a broken response, not a mass retirement: absence removes a file.
const MIN_CHAT_MODELS = 5;

const PerMillion = z.number().finite().nonnegative();

const Pricing = z.object({
  currency: z.literal("USD"),
  prompt_per_million: PerMillion,
  // The input-only embedding row publishes null: there is no output price to bill.
  // Chat rows still need a numeric price before they can be translated.
  completion_per_million: PerMillion.nullable(),
  cached_prompt_per_million: PerMillion.optional(),
}).passthrough();

// Rows served on the operator's own GPUs carry a detailed output entry with the
// served max_tokens; brokered rows carry only context_length.
const OutputModality = z.object({
  type: z.string(),
  max_length: z.object({ value: z.number().int().positive() }).passthrough().optional(),
}).passthrough();

export const LinkrraAiModel = z.object({
  id: z.string().min(1),
  context_length: z.number().int().positive().nullable(),
  pricing: Pricing.optional(),
  output_modalities: z.array(OutputModality).optional(),
  architecture: z.object({ output_modalities: z.array(z.string()) }).passthrough().nullable(),
}).passthrough();

export type LinkrraAiModel = z.infer<typeof LinkrraAiModel>;

export const LinkrraAiResponse = z.object({ data: z.array(LinkrraAiModel) }).passthrough();

// The feed gives chat rows a text-output architecture; the embedding row has none.
function isChatRow(model: LinkrraAiModel) {
  return model.architecture?.output_modalities.includes("text") === true;
}

export const linkrraAi = {
  id: "linkrra-ai",
  name: "Linkrra AI",
  modelsDir: "providers/linkrra-ai/models",
  // Rows the feed drops are removed.
  deleteMissing: true,
  // Reasoning controls, input formats and top_k come from live probes the feed can't
  // fully express, and the feed's context_length is not checked against what is served,
  // so a new ID is left to a hand-authored PR from the host.
  skipCreates: true,
  trackMissingModels: false,
  sourceID(model) {
    return isChatRow(model) ? model.id : undefined;
  },
  skippedNotice(ids) {
    if (ids.length === 0) return [];
    return [
      `${ids.length} Linkrra AI models were not created: their reasoning controls, input formats and served limits are hand-authored.`,
      `Skipped remote IDs: ${ids.map((id) => `\`${id}\``).join(", ")}`,
    ];
  },
  async fetchModels() {
    return fetchLinkrraAiModels();
  },
  parseModels(raw) {
    return parseLinkrraAiModels(raw);
  },
  translateModel(model, context) {
    if (!isChatRow(model)) return undefined;
    const existing = context.existing(model.id);
    if (existing === undefined) return undefined;
    return { id: model.id, model: buildLinkrraAiModel(model, existing) };
  },
} satisfies SyncProvider<LinkrraAiModel>;

export async function fetchLinkrraAiModels(fetcher: typeof fetch = fetch) {
  const response = await fetcher(API_ENDPOINT);
  if (!response.ok) {
    throw new Error(`Linkrra AI models request failed: ${response.status} ${response.statusText}`);
  }
  return response.json();
}

// Empty, truncated and duplicate-ID lists fail before any file is touched.
export function parseLinkrraAiModels(raw: unknown) {
  const models = LinkrraAiResponse.parse(raw).data;
  const seen = new Set<string>();
  for (const model of models) {
    if (seen.has(model.id)) throw new Error(`Linkrra AI feed lists ${model.id} twice`);
    seen.add(model.id);
  }
  const chat = models.filter(isChatRow).length;
  if (chat < MIN_CHAT_MODELS) {
    throw new Error(`Linkrra AI feed lists ${chat} chat models, fewer than ${MIN_CHAT_MODELS}: refusing to treat it as complete`);
  }
  return models;
}

// The served max_tokens, where the row states one.
export function linkrraAiOutputLimit(model: LinkrraAiModel) {
  return model.output_modalities?.find((modality) => modality.type === "text")?.max_length?.value;
}

/**
 * The feed states list prices, the cached-input price and the context; rows served on
 * the operator's GPUs also state max_tokens. A row without max_tokens keeps the file's
 * output limit, capped at the context. Everything else in the file is hand-authored and
 * kept. Batch prices in the feed are not synced: this host serves no batch API.
 */
export function buildLinkrraAiModel(model: LinkrraAiModel, existing: ExistingModel): SyncedModel {
  const pricing = model.pricing;
  const context = model.context_length;
  if (pricing === undefined || pricing.completion_per_million === null || context === null) {
    throw new Error(`Linkrra AI model ${model.id} is missing a price or context length in the feed`);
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
  const output = linkrraAiOutputLimit(model) ?? existing.limit?.output;
  if (output === undefined) {
    throw new Error(`Linkrra AI model ${model.id} has no output limit in the feed or the file`);
  }
  const limit = { ...existing.limit, context, output: Math.min(output, context) };
  const values = { ...current, cost, limit } as SyncedFullModel;

  return baseModel === undefined
    ? values
    : factorBaseModel(baseModel, values, limit, baseModelOmit);
}

function round(value: number) {
  return Math.round(value * 1e6) / 1e6;
}
