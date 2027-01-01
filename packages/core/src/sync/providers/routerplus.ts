import { z } from "zod";

import type { ExistingModel, SyncedModel, SyncProvider } from "../index.js";

// Public catalog, no authentication: https://app.routerplus.com/docs/models#machine-readable-apimodelsjson
const API_ENDPOINT = "https://app.routerplus.com/api/models.json";

// The catalog lists over 100 chat models. A much shorter list is a bad response, not a mass
// retirement, and must not delete files.
const MIN_CHAT_MODELS = 60;

// Decimal strings in USD per 1M tokens. Anything else must fail the run, not become a free model.
const Price = z.string().regex(/^\d+(?:\.\d+)?$/, "RouterPlus price is not a non-negative decimal");

const Pricing = z
  .object({
    prompt: Price.optional(),
    completion: Price.optional(),
    cached_prompt: Price.optional(),
    cache_write: Price.optional(),
  })
  .passthrough();

const RouterPlusModel = z
  .object({
    id: z.string().min(1),
    output_modalities: z.array(z.string()),
    context_length: z.number().int().positive().nullable(),
    max_output_tokens: z.number().int().positive().nullable(),
    // Absent while no provider serves the model.
    pricing_usd_per_million: Pricing.optional(),
    // Only ever false: every provider has the model off now, and one turns it back on later.
    enabled: z.boolean().optional(),
  })
  .passthrough();

const RouterPlusResponse = z.object({ models: z.array(RouterPlusModel) }).passthrough();

export type RouterPlusModel = z.infer<typeof RouterPlusModel>;

export const routerplus = {
  id: "routerplus",
  name: "RouterPlus",
  modelsDir: "providers/routerplus/models",
  // The catalog has no tool, reasoning or input data for chat models, so new files are written by hand.
  skipCreates: true,
  trackMissingModels: true,
  // An ID that isn't in the catalog is a 404 on the API.
  deleteMissing: true,
  sourceID(model) {
    return isChat(model) && model.enabled !== false ? model.id : undefined;
  },
  skippedNotice(ids) {
    if (ids.length === 0) return [];
    return [
      `${ids.length} RouterPlus chat models have no local file and were not created: ${ids.map((id) => `\`${id}\``).join(", ")}`,
    ];
  },
  async fetchModels() {
    return fetchRouterPlusModels();
  },
  parseModels(raw) {
    return parseRouterPlusModels(raw);
  },
  translateModel(model, context) {
    if (!isChat(model)) return undefined;
    const authored = context.authored(model.id);
    if (authored === undefined) return undefined;
    // A temporary shutdown: keep the file as it is.
    if (model.enabled === false) return { id: model.id, model: authored as SyncedModel };

    const synced = buildRouterPlusModel(model, authored, context.existing(model.id));
    const repriced = authored.cost?.tiers !== undefined
      && (authored.cost.input !== synced.cost?.input || authored.cost.output !== synced.cost?.output);
    return {
      id: model.id,
      model: synced,
      notices: repriced
        ? [`\`${model.id}\` has a new base price; its long-context prices aren't in the catalog and need a manual check`]
        : undefined,
    };
  },
} satisfies SyncProvider<RouterPlusModel>;

export async function fetchRouterPlusModels(fetcher: typeof fetch = fetch) {
  const response = await fetcher(API_ENDPOINT);
  if (!response.ok) {
    throw new Error(`RouterPlus models request failed: ${response.status} ${response.statusText}`);
  }
  return response.json();
}

export function parseRouterPlusModels(raw: unknown): RouterPlusModel[] {
  const { models } = RouterPlusResponse.parse(raw);
  const chat = models.filter(isChat).length;
  if (chat < MIN_CHAT_MODELS) {
    throw new Error(`RouterPlus catalog looks truncated: only ${chat} chat models`);
  }
  return models;
}

export function buildRouterPlusModel(
  model: RouterPlusModel,
  authored: ExistingModel,
  existing: ExistingModel | undefined = authored,
): SyncedModel {
  const { cost: _cost, limit: _limit, ...rest } = authored;
  const cost = buildCost(model, authored.cost);
  const limit = buildLimit(model, authored.limit, existing?.limit);
  return {
    ...rest,
    ...(cost === undefined ? {} : { cost }),
    ...(limit === undefined ? {} : { limit }),
  } as SyncedModel;
}

function isChat(model: RouterPlusModel) {
  return model.output_modalities.length === 1 && model.output_modalities[0] === "text";
}

// The top-level price is the primary provider's. Requests routed to another provider bill at its own price.
function buildCost(model: RouterPlusModel, authored: ExistingModel["cost"]): ExistingModel["cost"] {
  const pricing = model.pricing_usd_per_million;
  if (pricing?.prompt === undefined || pricing.completion === undefined) return authored;
  const { cache_read: _read, cache_write: _write, ...rest } = authored ?? {};
  return {
    ...rest,
    input: Number(pricing.prompt),
    output: Number(pricing.completion),
    ...(pricing.cached_prompt === undefined ? {} : { cache_read: Number(pricing.cached_prompt) }),
    ...(pricing.cache_write === undefined ? {} : { cache_write: Number(pricing.cache_write) }),
  };
}

type Limit = Partial<NonNullable<ExistingModel["limit"]>>;

function buildLimit(model: RouterPlusModel, authored: Limit | undefined, resolved: Limit | undefined): Limit | undefined {
  const limit: Limit = { ...authored };
  // A value the lab file already has stays inherited.
  if (model.context_length !== null && model.context_length !== resolved?.context) limit.context = model.context_length;
  if (model.max_output_tokens !== null && model.max_output_tokens !== resolved?.output) limit.output = model.max_output_tokens;
  return Object.keys(limit).length === 0 ? undefined : limit;
}
