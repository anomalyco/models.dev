import { z } from "zod";

import type { ExistingModel, SyncedFullModel, SyncedModel, SyncProvider } from "../index.js";
import { factorBaseModel, modelMetadata } from "./openrouter.js";

// Public, no key: every model IranRouter serves, with the endpoints each one is served on.
const API_ENDPOINT = "https://iranrouter.com/v1/models";
const CHAT_ENDPOINT = "/v1/chat/completions";
// The catalog holds a few hundred chat models; an answer with fewer than this is partial (an outage page, a cut
// response) and must not be read as retirements.
const MIN_CHAT_MODELS = 100;

export const IranRouterModel = z.object({
  id: z.string().min(1),
  // 0 or null: not stated (image and audio ids carry no token limits).
  context_length: z.number().int().nonnegative().nullish(),
  max_output_tokens: z.number().int().nonnegative().nullish(),
  endpoints: z.array(z.string()).optional(),
}).passthrough();

const IranRouterResponse = z.object({
  data: z.array(IranRouterModel),
}).passthrough();

export type IranRouterModel = z.infer<typeof IranRouterModel>;

// The provider lists chat models only; image, audio, transcription and moderation ids are served elsewhere.
export function parseIranRouterModels(raw: unknown) {
  const models = IranRouterResponse.parse(raw).data.filter((model) => model.endpoints?.includes(CHAT_ENDPOINT));
  if (models.length < MIN_CHAT_MODELS) {
    throw new Error(`IranRouter listed ${models.length} chat models (expected at least ${MIN_CHAT_MODELS}); not syncing a partial list`);
  }
  return models;
}

export async function fetchIranRouterModels(fetcher: typeof fetch = fetch) {
  const response = await fetcher(API_ENDPOINT, { headers: { Accept: "application/json" } });
  if (!response.ok) {
    throw new Error(`IranRouter models request failed: ${response.status} ${response.statusText}`);
  }
  return response.json();
}

// IranRouter states the context and output it serves; a file writes them only where they are below the lab's.
// Everything else (base_model, reasoning controls, API tables) is hand-authored and kept.
export function buildIranRouterModel(model: IranRouterModel, existing: ExistingModel): SyncedModel {
  const { base_model: baseModel, base_model_omit: baseModelOmit, ...current } = existing;
  if (baseModel === undefined) return current as SyncedFullModel;

  const lab = modelMetadata(baseModel).limit as Partial<SyncedFullModel["limit"]> | undefined;
  const context = below(model.context_length, lab?.context);
  const output = below(Math.min(model.max_output_tokens || Infinity, context ?? Infinity), lab?.output);
  // The `limit.input` omit is worked out again each run: the lab's input is put back, and factorBaseModel drops it
  // where the served context is below it. An empty list still replaces the file's own.
  const input = existing.limit?.input ?? lab?.input;
  const omit = baseModelOmit?.filter((key) => key !== "limit.input");
  const limit = { ...existing.limit, ...(input === undefined ? {} : { input }), context, output } as Partial<SyncedFullModel["limit"]>;
  return factorBaseModel(baseModel, { ...current, limit } as SyncedFullModel, limit, omit);
}

function below(served: number | null | undefined, lab: number | undefined) {
  return served && lab !== undefined && served < lab ? served : lab;
}

export const iranrouter = {
  id: "iranrouter",
  name: "IranRouter",
  modelsDir: "providers/iranrouter/models",
  // A new id needs its base_model and reasoning controls authored by hand, so it is listed, not created. Ids the
  // catalog no longer serves on chat completions are retired and removed.
  skipCreates: true,
  trackMissingModels: false,
  sourceID(model) {
    return model.id;
  },
  skippedNotice(ids) {
    if (ids.length === 0) return [];
    return [
      `${ids.length} IranRouter chat models are not in the catalog yet; they need a hand-authored base_model and reasoning controls.`,
      `Missing remote IDs: ${ids.map((id) => `\`${id}\``).join(", ")}`,
    ];
  },
  async fetchModels() {
    return fetchIranRouterModels();
  },
  parseModels: parseIranRouterModels,
  translateModel(model, context) {
    const existing = context.existing(model.id);
    if (existing === undefined) return undefined;
    return { id: model.id, model: buildIranRouterModel(model, existing) };
  },
} satisfies SyncProvider<IranRouterModel>;
