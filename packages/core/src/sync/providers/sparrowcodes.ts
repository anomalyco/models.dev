import { z } from "zod";

import type { ExistingModel, SyncProvider, SyncedModel } from "../index.js";

// Public, needs no key.
const API_ENDPOINT = "https://api.sparrowcodes.com/v1/models";

// SparrowCodes serves over 70 models, so a much shorter list is a broken response and must not delete files.
const MIN_MODELS = 50;

// Served, but not callable with an API key, so it has no catalog entry.
const NOT_ON_API_KEYS = new Set(["sparrow/free"]);

const Price = z.number().finite().nonnegative();

const Pricing = z
  .object({
    currency: z.literal("USD"),
    unit: z.literal("per 1M tokens"),
    input: Price,
    output: Price,
    cache_read: Price.nullish(),
    // The higher rate for the whole request, from this many prompt tokens (inclusive).
    long_context: z
      .object({ from_prompt_tokens: z.number().int().positive(), input: Price, output: Price })
      .passthrough()
      .nullish(),
  })
  .passthrough();

export const SparrowCodesModel = z
  .object({
    id: z.string().min(1),
    type: z.string(),
    available: z.boolean(),
    // Missing on the router (`sparrow/auto`), which bills as the model it picks.
    pricing_usd: Pricing.nullish(),
  })
  .passthrough();

export type SparrowCodesModel = z.infer<typeof SparrowCodesModel>;

const ModelsResponse = z.object({ data: z.array(z.object({ id: z.string() }).passthrough()) }).passthrough();

export function parseSparrowCodesModels(raw: unknown): SparrowCodesModel[] {
  const listed = ModelsResponse.parse(raw).data.filter((model) => !NOT_ON_API_KEYS.has(model.id));
  const models = z.array(SparrowCodesModel).min(MIN_MODELS).parse(listed);
  if (new Set(models.map((model) => model.id)).size !== models.length) {
    throw new Error("SparrowCodes returned duplicate model IDs");
  }
  return models;
}

/**
 * Applies the listed prices to a file. The API has no cache write prices, no cache rates for long prompts and only the
 * first long-prompt band, so those stay as authored and a notice says when they need a check.
 */
export function buildSparrowCodesModel(
  model: SparrowCodesModel,
  authored: ExistingModel,
): { model: SyncedModel; notices: string[] } {
  const { id: _id, ...preserved } = authored;
  const notices: string[] = [];
  const pricing = model.pricing_usd;
  if (pricing == null || authored.cost === undefined) {
    if (pricing != null || authored.cost !== undefined) {
      notices.push(`SparrowCodes ${model.id}: only one of the API and the file has a price; the file was kept as is.`);
    }
    return { model: preserved as SyncedModel, notices };
  }

  const cost = {
    ...authored.cost,
    input: pricing.input,
    output: pricing.output,
    cache_read: pricing.cache_read ?? authored.cost.cache_read,
  };
  if (pricing.cache_read == null && authored.cost.cache_read !== undefined) {
    notices.push(`SparrowCodes ${model.id}: the API lists no cache read price; the file's was kept, so check it.`);
  }
  const long = pricing.long_context;
  // The API's boundary is the first long prompt; a context tier applies above its size.
  const size = long == null ? undefined : long.from_prompt_tokens - 1;
  const tiers = authored.cost.tiers;
  const matches = tiers?.some((tier) => tier?.tier?.size === size) ?? false;
  if (long != null && matches) {
    cost.tiers = tiers!.map((tier) =>
      tier?.tier?.size === size ? { ...tier, input: long.input, output: long.output } : tier,
    );
  } else if (long != null || (tiers?.length ?? 0) > 0) {
    const listed = long == null ? "no long-prompt price" : `a long-prompt price above ${size} tokens`;
    notices.push(`SparrowCodes ${model.id}: the API lists ${listed}, which doesn't match the file; review its bands.`);
  }

  const changed =
    cost.input !== authored.cost.input ||
    cost.output !== authored.cost.output ||
    cost.cache_read !== authored.cost.cache_read;
  if (changed && ((tiers?.length ?? 0) > 0 || authored.cost.cache_write !== undefined)) {
    notices.push(
      `SparrowCodes ${model.id}: the base price changed; check its cache write and long-prompt cache prices, which the API doesn't list.`,
    );
  }
  return { model: { ...preserved, cost } as SyncedModel, notices };
}

export const sparrowcodes = {
  id: "sparrowcodes",
  name: "SparrowCodes",
  modelsDir: "providers/sparrowcodes/models",
  // A new model needs its lab entry and reasoning controls researched, so it opens a missing-model issue.
  skipCreates: true,
  // The list is the full public catalog.
  deleteMissing: true,
  sourceID(model) {
    return model.type === "chat" ? model.id : undefined;
  },
  async fetchModels() {
    const response = await fetch(API_ENDPOINT);
    if (!response.ok) throw new Error(`SparrowCodes request failed: ${response.status} ${response.statusText}`);
    return response.json();
  },
  parseModels: parseSparrowCodesModels,
  translateModel(model, context) {
    const authored = context.authored(model.id);
    if (authored === undefined) return undefined;
    const built = buildSparrowCodesModel(model, authored);
    if (!model.available) built.notices.push(`SparrowCodes ${model.id} is listed as unavailable; its file was kept.`);
    return { id: model.id, ...built };
  },
} satisfies SyncProvider<SparrowCodesModel>;
