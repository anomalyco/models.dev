import { z } from "zod";

import type { ExistingModel, SyncedFullModel, SyncedModel, SyncProvider } from "../index.js";
import { factorBaseModel } from "./openrouter.js";

// Authenticated catalog: GET /v1/models lists the routes the key can call (https://docs.paranine.com/models), with
// USD prices per 1M units, context_window, max_output_tokens and, for routes served in Pakistan, pool = ["pk"].
// Request-access routes are enabled for selected organisations only, so models.dev lists only the Open ones: the
// sync key must be an ordinary organisation key with no Request-access grants, and then the list is the Open set.
const API_ENDPOINT = process.env.PARANINE_MODELS_URL ?? "https://sovereign.paranine.com/v1/models";

// Decimal strings, USD per 1M units.
const Price = z.string().regex(/^\d+(?:\.\d+)?$/);

export const ParanineModel = z.object({
  id: z.string().min(1),
  type: z.string(),
  pool: z.array(z.string()).nullish(),
  context_window: z.number().int().positive().nullish(),
  max_output_tokens: z.number().int().positive().nullish(),
  pricing: z.object({
    currency: z.literal("USD"),
    unit: z.string(),
    input_per_million: Price,
    output_per_million: Price.nullish(),
    cached_input_per_million: Price.nullish(),
  }).passthrough(),
}).passthrough();

export const ParanineResponse = z.object({ data: z.array(ParanineModel) }).passthrough();

export type ParanineModel = z.infer<typeof ParanineModel>;

// Fail closed on a short list: a route that leaves the list has its file removed, so a truncated or scoped-down read
// that still parses would be indistinguishable from a mass retirement. There are 8 Open text routes (2026-12-09);
// below this floor the run fails before writing. Lower it when paranine really retires routes.
export const MIN_TEXT_ROUTES = 6;

// Route ids carry the gateway prefix (paranine/qwen3.5-9b); files live under models/paranine/.
const PREFIX = "paranine/";

// The sync owns token-priced text routes only (chat and OCR). Speech, transcription, embedding and decision routes
// are priced per character, per second or per input token only; any file for one is hand-authored.
export function isTextModel(model: ParanineModel) {
  return (model.type === "chat" || model.type === "ocr") && model.pricing.unit === "token" && model.pricing.output_per_million != null;
}

// Routes without pool = ["pk"] run with paranine's partners. Today every one of them is Request-access
// (docs.paranine.com/models), so one in the list most likely means the key has grants it shouldn't.
export function isPartnerRoute(model: ParanineModel) {
  return !(model.pool ?? []).includes("pk");
}

export async function fetchParanineModels(fetcher: typeof fetch = fetch) {
  const key = process.env.P9_API_KEY;
  if (!key) throw new Error("P9_API_KEY is required to sync paranine");
  const response = await fetcher(API_ENDPOINT, { headers: { Authorization: `Bearer ${key}` } });
  if (!response.ok) throw new Error(`paranine models request failed: ${response.status} ${response.statusText}`);
  return ParanineResponse.parse(await response.json());
}

const price = (value: string) => Number(Number(value).toFixed(6));

// The list owns prices, the cached-input price and the limits. Reasoning controls, modalities, tools and the API
// table are hand-authored (the list has no reasoning fields) and kept.
export function buildParanineModel(model: ParanineModel, existing: ExistingModel): SyncedModel {
  const { base_model: baseModel, base_model_omit: baseModelOmit, ...current } = existing;
  const cached = model.pricing.cached_input_per_million ?? undefined;
  const cost = {
    ...existing.cost,
    input: price(model.pricing.input_per_million),
    output: price(model.pricing.output_per_million ?? "0"),
    cache_read: cached === undefined ? undefined : price(cached),
  };
  const context = model.context_window ?? existing.limit?.context;
  const maxOutput = model.max_output_tokens ?? undefined;
  // A max_output_tokens equal to the context window is the whole window, not an output cap (as in
  // models/thinkingmachines/inkling-2-mini.toml): keep the authored or lab cap, limited to the context. A few routes
  // list a cap above their context window; output is capped at the context.
  const echoesContext = maxOutput !== undefined && maxOutput === model.context_window;
  const authoredOutput = existing.limit?.output;
  const output = maxOutput === undefined || (echoesContext && authoredOutput !== undefined)
    ? (authoredOutput === undefined || context === undefined ? authoredOutput : Math.min(authoredOutput, context))
    : Math.min(maxOutput, context ?? maxOutput);
  const limit = { ...existing.limit, context, output } as NonNullable<SyncedFullModel["limit"]>;
  const values = { ...current, cost, limit } as SyncedFullModel;
  return baseModel === undefined ? values : factorBaseModel(baseModel, values, limit, baseModelOmit);
}

export const paranine = {
  id: "paranine",
  name: "paranine",
  modelsDir: "providers/paranine/models",
  // Reasoning controls need hand-authored metadata, so a new text route opens an issue instead of creating a file.
  // The list is the served set, so a text route that leaves it has its file removed.
  skipCreates: true,
  sourceID(model) {
    return isTextModel(model) ? model.id : undefined;
  },
  // A listed non-text route the sync doesn't own: its hand-authored file is kept, not rewritten or deleted, and the
  // runner reports the id as a missing model (one issue per id, deduped by title, so closing it suppresses it). Once
  // a route leaves /v1/models it is no longer served, so its file is removed like any other delisted route.
  missingModelID(model) {
    return isTextModel(model) || !model.id.startsWith(PREFIX) ? undefined : model.id;
  },
  sourceNotices(models) {
    const partner = models.filter((model) => isTextModel(model) && isPartnerRoute(model)).map((model) => `\`${model.id}\``);
    if (partner.length === 0) return [];
    return [`paranine listed ${partner.length} routes outside the Pakistan pool (${partner.join(", ")}). These are usually Request-access, enabled for selected organisations only: sync with a key that has no Request-access grants, and add such a route only once every organisation can call it.`];
  },
  skippedNotice(ids) {
    if (ids.length === 0) return [];
    return [`${ids.length} paranine routes have no local file: ${ids.map((id) => `\`${id}\``).join(", ")}`];
  },
  async fetchModels() {
    return fetchParanineModels();
  },
  parseModels(raw) {
    const models = ParanineResponse.parse(raw).data;
    const text = models.filter(isTextModel).length;
    if (text < MIN_TEXT_ROUTES) {
      throw new Error(`paranine catalog looks truncated: only ${text} chat/OCR routes (expected at least ${MIN_TEXT_ROUTES}); refusing to sync`);
    }
    return models;
  },
  translateModel(model, context) {
    if (!isTextModel(model) || !model.id.startsWith(PREFIX)) return undefined;
    const existing = context.existing(model.id);
    if (existing === undefined) return undefined;
    // Keep the hand-authored MIME lists: the v1 view reduces them to generic kinds, which factoring would drop.
    const modalities = context.v2?.(model.id)?.modalities;
    return {
      id: model.id,
      model: buildParanineModel(model, existing),
      v2Set: modalities === undefined ? undefined : { modalities },
    };
  },
} satisfies SyncProvider<ParanineModel>;
