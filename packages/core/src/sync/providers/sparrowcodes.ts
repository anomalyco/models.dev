import { z } from "zod";

import type { ExistingModel, SyncProvider, SyncedModel } from "../index.js";

// Public, needs no key.
const API_ENDPOINT = "https://api.sparrowcodes.com/v1/models";

// SparrowCodes serves over 70 models, so a much shorter list is a broken response and must not delete files.
const MIN_MODELS = 50;

// Served, but not callable with an API key, so it has no catalog entry.
const NOT_ON_API_KEYS = new Set(["sparrow/free"]);

const Price = z.number().finite().nonnegative();

// A higher rate for the whole request, from this many prompt tokens (inclusive).
const LongPromptBand = z
  .object({ from_prompt_tokens: z.number().int().positive(), input: Price, output: Price })
  .passthrough();

const Pricing = z
  .object({
    currency: z.literal("USD"),
    unit: z.literal("per 1M tokens"),
    input: Price,
    output: Price,
    cache_read: Price.nullish(),
    long_context: LongPromptBand.nullish(),
    // The bands after `long_context`, for models with more than one.
    longer_tiers: z.array(LongPromptBand).nullish(),
  })
  .passthrough();

export const SparrowCodesModel = z
  .object({
    id: z.string().min(1),
    type: z.string(),
    available: z.boolean(),
    test: z.boolean().optional(),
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

function longPromptBands(pricing: z.infer<typeof Pricing>) {
  return [...(pricing.long_context ? [pricing.long_context] : []), ...(pricing.longer_tiers ?? [])];
}

/** Every catalog model is paid, so a $0 input or output price is an API mistake. Free cache reads are possible. */
function hasZeroPrice(pricing: z.infer<typeof Pricing>) {
  return [pricing, ...longPromptBands(pricing)].some((price) => price.input === 0 || price.output === 0);
}

/**
 * Applies the listed prices to a file. The API has no cache write prices and no cache rates for long prompts, so those
 * stay as authored and a notice says when they need a check.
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
  if (hasZeroPrice(pricing)) {
    notices.push(`SparrowCodes ${model.id}: the API lists a $0 input or output price; the file's prices were kept.`);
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
  // The API's boundary is the first long prompt; a context tier applies above its size.
  const bands = new Map(longPromptBands(pricing).map((band) => [band.from_prompt_tokens - 1, band]));
  const tiers = authored.cost.tiers ?? [];
  let changed =
    cost.input !== authored.cost.input ||
    cost.output !== authored.cost.output ||
    cost.cache_read !== authored.cost.cache_read;
  if (tiers.length > 0) {
    cost.tiers = tiers.map((tier) => {
      const band = bands.get(tier.tier.size);
      if (band === undefined) return tier;
      if (band.input !== tier.input || band.output !== tier.output) changed = true;
      return { ...tier, input: band.input, output: band.output };
    });
  }
  const sizes = new Set(tiers.map((tier) => tier.tier.size));
  if (sizes.size !== bands.size || [...bands.keys()].some((size) => !sizes.has(size))) {
    const listed =
      bands.size === 0 ? "no long-prompt price" : `long-prompt prices above ${[...bands.keys()].join(" and ")} tokens`;
    notices.push(`SparrowCodes ${model.id}: the API lists ${listed}, which doesn't match the file; review its bands.`);
  }

  if (changed && (tiers.length > 0 || authored.cost.cache_write !== undefined)) {
    notices.push(
      `SparrowCodes ${model.id}: its prices changed; check its cache write and long-prompt cache prices, which the API doesn't list.`,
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
  // Only used for models without a file: test, unavailable and $0 models don't need one yet.
  sourceID(model) {
    if (model.type !== "chat" || model.test === true || !model.available) return undefined;
    if (model.pricing_usd != null && hasZeroPrice(model.pricing_usd)) return undefined;
    return model.id;
  },
  async fetchModels() {
    const response = await fetch(API_ENDPOINT, { signal: AbortSignal.timeout(30_000) });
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
