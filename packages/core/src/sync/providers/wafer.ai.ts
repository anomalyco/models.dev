import { z } from "zod";

import type { ExistingModel, SyncedModel, SyncProvider } from "../index.js";
import { rawLabModel } from "./openrouter.js";

const API_ENDPOINT = "https://pass.wafer.ai/v1/models";

// US cents or microcents (1 cent = 1,000,000 microcents) per million tokens.
const Rate = z.number().int().nonnegative();

// https://docs.wafer.ai/serverless/models: a cents field is the rate rounded to whole cents. The microcents field
// next to it is the exact rate, and the list leaves it out for an input or output rate that is a whole number of cents.
const Pricing = z.object({
  currency: z.literal("usd"),
  input_cents_per_million: Rate,
  input_microcents_per_million: Rate.optional(),
  output_cents_per_million: Rate,
  output_microcents_per_million: Rate.optional(),
  cache_read_cents_per_million: Rate.optional(),
  cache_read_microcents_per_million: Rate.optional(),
}).passthrough();

export const WaferModel = z.object({
  id: z.string().min(1),
  wafer: z.object({
    context_length: z.number().int(),
    max_output_tokens: z.number().int().nullable().optional(),
    pricing: Pricing,
  }).passthrough(),
}).passthrough();

export const WaferResponse = z.object({
  object: z.literal("list").optional(),
  data: z.array(WaferModel),
}).passthrough();

export type WaferModel = z.infer<typeof WaferModel>;

export const waferAi = {
  id: "wafer.ai",
  name: "Wafer",
  modelsDir: "providers/wafer.ai/models",
  // Reasoning controls, input formats, cache kinds, API tables and headers are
  // reviewed by hand. A created file would guess them.
  skipCreates: true,
  trackMissingModels: true,
  // The list is about fifteen rows, so a response cut short looks like a real
  // one. A file the list leaves out is kept and reported.
  deleteMissing: false,
  sourceID(model) {
    return model.id;
  },
  skippedNotice(ids) {
    if (ids.length === 0) return [];
    return [
      `${ids.length} Wafer models have no local catalog file and were not created; author their capabilities and reasoning controls by hand: ${ids.map((id) => `\`${id}\``).join(", ")}`,
    ];
  },
  missingNotice(paths) {
    if (paths.length === 0) return [];
    return [
      `${paths.length} local Wafer models are missing from the public list and were retained; a human removes retired models: ${paths.map((path) => `\`${path}\``).join(", ")}`,
    ];
  },
  async fetchModels() {
    return fetchWaferModels();
  },
  parseModels(raw) {
    return parseWaferModels(raw);
  },
  translateModel(model, context) {
    const authored = context.authored(model.id);
    if (authored === undefined) return undefined;
    return { id: model.id, model: buildWaferModel(model, authored) };
  },
} satisfies SyncProvider<WaferModel>;

// The list is public. With a key its prices are the account's own rates, so the request sends none.
export async function fetchWaferModels(fetcher: typeof fetch = fetch) {
  const response = await fetcher(API_ENDPOINT);
  if (!response.ok) {
    throw new Error(`Wafer models request failed: ${response.status} ${response.statusText}`);
  }
  return response.json();
}

export function parseWaferModels(raw: unknown): WaferModel[] {
  const rows = WaferResponse.parse(raw).data;
  if (rows.length === 0) throw new Error("Wafer model list is empty");
  const seen = new Set<string>();
  for (const model of rows) {
    if (seen.has(model.id)) throw new Error(`Duplicate Wafer model ID: ${model.id}`);
    seen.add(model.id);
    // No listed model is free. $0 for both input and output is a promotion or a bad row, and writing it would replace
    // a paid price, so the sync stops before any writes.
    const { input, output } = listPrice(model.wafer.pricing);
    if (input === 0 && output === 0) throw new Error(`Wafer model ${model.id} is listed at $0 for input and output`);
  }
  return rows;
}

// `authored` is the file's own fields, which the result keeps.
export function buildWaferModel(model: WaferModel, authored: ExistingModel): SyncedModel {
  const cost = buildCost(model.wafer.pricing, authored.cost);
  const limit = buildLimit(model, authored);
  const { cost: _cost, limit: _limit, ...rest } = authored;
  return { ...rest, cost, ...(limit === undefined ? {} : { limit }) } as SyncedModel;
}

function listPrice(pricing: WaferModel["wafer"]["pricing"]) {
  return {
    input: dollars(pricing.input_cents_per_million, pricing.input_microcents_per_million),
    output: dollars(pricing.output_cents_per_million, pricing.output_microcents_per_million),
  };
}

function buildCost(pricing: WaferModel["wafer"]["pricing"], authored: ExistingModel["cost"]) {
  const cost = { ...(authored ?? {}), ...listPrice(pricing) };
  const cacheRead = dollars(pricing.cache_read_cents_per_million ?? 0, pricing.cache_read_microcents_per_million);
  if (cacheRead > 0) cost.cache_read = cacheRead;
  else delete cost.cache_read;
  return cost;
}

// USD per 1M tokens, from the exact rate where the list gives one.
function dollars(cents: number, microcents: number | undefined) {
  return microcents === undefined ? cents / 100 : microcents / 1e8;
}

type Limit = Partial<NonNullable<ExistingModel["limit"]>>;

function buildLimit(model: WaferModel, authored: ExistingModel): Limit | undefined {
  const limit: Limit = { ...(authored.limit ?? {}) };
  const lab = authored.base_model === undefined ? undefined : (rawLabModel(authored.base_model)?.limit as Limit | undefined);
  const context = model.wafer.context_length;
  const cap = model.wafer.max_output_tokens;
  updateBound("context", context);
  // `max_output_tokens` is a separate output cap. null means output is bounded only by the context window, and so does
  // a cap at the window (GLM-5.3 lists 1,048,576 for both).
  const uncapped = cap === null || (cap !== undefined && context > 0 && cap >= context);
  if (!uncapped) updateBound("output", cap);
  // With no separate cap the lab's output limit applies, so a cap the list used to state leaves the file. A file with
  // no lab model keeps its own: it has no limit to fall back on.
  else if (authored.base_model !== undefined) delete limit.output;
  return Object.keys(limit).length === 0 ? undefined : limit;

  function updateBound(key: "context" | "output", api: number | undefined) {
    // A zero or negative limit is a bad row, not a limit: treat it as missing.
    if (api === undefined || api <= 0) return;
    // The file holds only what differs from its lab model: a limit equal to the lab's is inherited, and an override
    // the lab has caught up with leaves the file.
    if (api === lab?.[key]) delete limit[key];
    else limit[key] = api;
  }
}
