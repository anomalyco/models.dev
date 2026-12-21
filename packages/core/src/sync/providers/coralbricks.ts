import { z } from "zod";

import type { ExistingModel, SyncedFullModel, SyncedModel, SyncProvider } from "../index.js";
import { factorBaseModel } from "./openrouter.js";

// The public model list: no key needed, and the same list an API key sees.
// Prices are USD per 1M tokens as decimal strings.
const API_ENDPOINT = "https://inference.coralbricks.ai/v1/models";
// The website's catalog, served by a different system. A model absent from the
// list deletes its file, so the run only proceeds when both name the same
// models: a truncated 200 from either one fails before any write.
const CATALOG_ENDPOINT = "https://www.coralbricks.ai/api/public/models";
const PREFIX = "coralbricks/";

const Price = z.string().regex(/^\d+(\.\d+)?$/);

export const CoralBricksModel = z.object({
  id: z.string().startsWith(PREFIX),
  type: z.string(),
  context_length: z.number().int().positive(),
  max_output_tokens: z.number().int().positive(),
  pricing: z.object({
    currency: z.literal("USD"),
    unit: z.literal("per_1m_tokens"),
    input: Price,
    output: Price,
    cached_input: Price.optional(),
    // The surcharge for writing a token to the cache, on top of the input price
    // ("0.00" when writes bill at the input rate). Not the full write price.
    cache_write: Price.optional(),
  }).passthrough(),
  lifecycle: z.object({
    status: z.string(),
  }).passthrough().optional(),
}).passthrough();

export const CoralBricksResponse = z.object({
  data: z.array(CoralBricksModel).min(1),
}).passthrough().superRefine((response, ctx) => {
  const ids = response.data.map((model) => model.id);
  if (new Set(ids).size !== ids.length) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "CoralBricks model list has duplicate IDs" });
  }
});

export type CoralBricksModel = z.infer<typeof CoralBricksModel>;

// The website catalog also lists models that are not chat models (text-to-speech,
// for example), which /v1/models leaves out. Every row names its kind, so only the
// chat rows are compared; a row without one fails here rather than being guessed.
export const CoralBricksCatalog = z.object({
  models: z.array(z.object({ slug: z.string().min(1), type: z.string().min(1) }).passthrough()).min(1),
}).passthrough();

/** The list's models, after checking the website catalog names exactly the same chat models. */
export function crossChecked(raw: unknown) {
  const { list, catalog } = z.object({ list: z.unknown(), catalog: z.unknown() }).parse(raw);
  const models = CoralBricksResponse.parse(list).data;
  const listed = new Set(models.filter((model) => model.type === "chat").map(localID));
  const published = new Set(
    CoralBricksCatalog.parse(catalog).models.filter((model) => model.type === "chat").map((model) => model.slug),
  );
  const onlyListed = [...listed].filter((id) => !published.has(id));
  const onlyPublished = [...published].filter((id) => !listed.has(id));
  if (onlyListed.length > 0 || onlyPublished.length > 0) {
    throw new Error(
      `CoralBricks sources disagree (only in /v1/models: ${onlyListed.join(", ") || "none"}; ` +
        `only in the website catalog: ${onlyPublished.join(", ") || "none"}); refusing to sync`,
    );
  }
  return models;
}

export const coralbricks = {
  id: "coralbricks",
  name: "CoralBricks",
  modelsDir: "providers/coralbricks/models",
  // The list is the full public catalog, so a model it drops (or marks retired)
  // is no longer served and its file goes. crossChecked() guards against a
  // truncated response deleting files.
  deleteMissing: true,
  // Reasoning controls, the lab base_model and API compatibility are
  // hand-authored, so a new ID opens an issue instead of a guessed file.
  skipCreates: true,
  sourceID(model) {
    return isServed(model) ? localID(model) : undefined;
  },
  skippedNotice(ids) {
    if (ids.length === 0) return [];
    return [
      `${ids.length} CoralBricks models were not created because their reasoning controls and base model need hand-authored metadata.`,
      `Skipped remote IDs: ${ids.map((id) => `\`${id}\``).join(", ")}`,
    ];
  },
  async fetchModels() {
    const [list, catalog] = await Promise.all([fetchCoralBricksModels(), fetchJSON(CATALOG_ENDPOINT)]);
    return { list, catalog };
  },
  parseModels(raw) {
    return crossChecked(raw);
  },
  translateModel(model, context) {
    const id = localID(model);
    const existing = context.existing(id);
    if (existing === undefined || !isServed(model)) return undefined;
    return { id, model: buildCoralBricksModel(model, existing) };
  },
} satisfies SyncProvider<CoralBricksModel>;

export async function fetchCoralBricksModels(fetcher: typeof fetch = fetch) {
  return CoralBricksResponse.parse(await fetchJSON(API_ENDPOINT, fetcher));
}

async function fetchJSON(url: string, fetcher: typeof fetch = fetch) {
  const response = await fetcher(url);
  if (!response.ok) {
    throw new Error(`CoralBricks request to ${url} failed: ${response.status} ${response.statusText}`);
  }
  return response.json();
}

// The list states prices, context, output limit and lifecycle; reasoning
// controls, modalities, API tables and everything else in the file are
// hand-authored and kept.
export function buildCoralBricksModel(model: CoralBricksModel, existing: ExistingModel): SyncedModel {
  const { base_model: baseModel, base_model_omit: baseModelOmit, ...current } = existing;
  const input = perMillion(model.pricing.input);
  const cost = {
    ...existing.cost,
    input,
    output: perMillion(model.pricing.output),
    cache_read: model.pricing.cached_input === undefined ? undefined : perMillion(model.pricing.cached_input),
    // models.dev's cache write is the full price of a written token, so it is the
    // input price plus the list's surcharge.
    // A row with no cache pricing at all publishes no cache prices.
    cache_write: model.pricing.cached_input === undefined && model.pricing.cache_write === undefined
      ? undefined
      : round(input + perMillion(model.pricing.cache_write ?? "0")),
  };
  const limit = { ...existing.limit, context: model.context_length, output: model.max_output_tokens };
  const status = model.lifecycle?.status === "deprecated" ? "deprecated" : existing.status;
  const values = { ...current, cost, limit, status } as SyncedFullModel;

  return baseModel === undefined
    ? values
    : factorBaseModel(baseModel, values, limit, baseModelOmit);
}

function localID(model: CoralBricksModel) {
  return model.id.slice(PREFIX.length);
}

// Chat models still accepting requests. A retired model answers 404, so it is
// treated as absent and its file is removed.
function isServed(model: CoralBricksModel) {
  return model.type === "chat" && model.lifecycle?.status !== "retired";
}

function perMillion(value: string) {
  return round(Number(value));
}

function round(value: number) {
  return Math.round(value * 1e6) / 1e6;
}
