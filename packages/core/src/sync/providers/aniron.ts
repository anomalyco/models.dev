import { readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";

import type { ExistingModel, SyncedFullModel, SyncedModel, SyncProvider } from "../index.js";
import { factorBaseModel } from "./openrouter.js";

// Public, unauthenticated catalog (USD per 1M tokens already). No API key needed.
const API_ENDPOINT = "https://portal-api.aniron.ai/v1/catalog";
const MODELS_DIR = path.join(import.meta.dir, "..", "..", "..", "..", "..", "models");

export const AnironModel = z.object({
  name: z.string().min(1),
  contextWindow: z.number().int().positive().nullish(),
  maxOutput: z.number().int().positive().nullish(),
  inputPerMTok: z.number().nonnegative(),
  outputPerMTok: z.number().nonnegative(),
  cacheReadInputPerMTok: z.number().nonnegative().nullish(),
}).passthrough();

export const AnironResponse = z.object({
  models: z.array(AnironModel).min(1, "Aniron returned an empty catalog; refusing to touch local models"),
}).passthrough();

export type AnironModel = z.infer<typeof AnironModel>;

// Files live in providers/aniron/models/aniron/<id>.toml, so a model id is the catalog name (aniron/<id>).
const localID = (model: AnironModel) => model.name;

/**
 * The catalog states per-model prices, the context window and the output cap.
 * Reasoning controls (with their wire-path headers), tool support, modalities and
 * base_model are hand-authored and kept. New IDs open an issue instead of creating a
 * file, and a model that drops out of the catalog is reported, not deleted.
 */
export const aniron = {
  id: "aniron",
  name: "Aniron",
  modelsDir: "providers/aniron/models",
  skipCreates: true,
  deleteMissing: false,
  sourceID: localID,
  skippedNotice(ids) {
    if (ids.length === 0) return [];
    return [
      `${ids.length} Aniron catalog models were not created because their base_model and reasoning controls need hand-authored metadata.`,
      `Skipped remote IDs: ${ids.map((id) => `\`${id}\``).join(", ")}`,
    ];
  },
  missingNotice(paths) {
    return paths.map((file) => `Aniron's catalog no longer lists ${file}; review whether to remove it.`);
  },
  async fetchModels() {
    const response = await fetch(API_ENDPOINT, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`Aniron catalog request failed: ${response.status} ${response.statusText}`);
    return response.json();
  },
  parseModels(raw) {
    return AnironResponse.parse(raw).models;
  },
  translateModel(model, context) {
    const existing = context.existing(localID(model));
    if (existing === undefined) return undefined;
    return { id: localID(model), model: buildAnironModel(model, existing) };
  },
} satisfies SyncProvider<AnironModel>;

function labLimit(baseModel: string | undefined): { context?: number; output?: number } {
  if (baseModel === undefined) return {};
  try {
    const lab = Bun.TOML.parse(readFileSync(path.join(MODELS_DIR, `${baseModel}.toml`), "utf8")) as { limit?: { context?: number; output?: number } };
    return lab.limit ?? {};
  } catch {
    return {};
  }
}

export function buildAnironModel(model: AnironModel, existing: ExistingModel): SyncedModel {
  const { base_model: baseModel, base_model_omit: baseModelOmit, ...current } = existing;
  const cost = {
    ...existing.cost,
    input: model.inputPerMTok,
    output: model.outputPerMTok,
    // The catalog lists a cache read price for every model (equal to input when caching saves nothing),
    // so only a cache price already in the file is kept in step.
    cache_read: existing.cost?.cache_read === undefined ? undefined : (model.cacheReadInputPerMTok ?? existing.cost.cache_read),
  };
  // A host limit is written only when it is below the lab's; a higher catalog value leaves the lab's in place.
  const lab = labLimit(baseModel);
  const limit = { ...existing.limit } as NonNullable<SyncedFullModel["limit"]>;
  if (model.contextWindow != null) limit.context = lab.context === undefined ? model.contextWindow : Math.min(model.contextWindow, lab.context);
  if (model.maxOutput != null) limit.output = lab.output === undefined ? model.maxOutput : Math.min(model.maxOutput, lab.output);
  const values = { ...current, cost, limit } as SyncedFullModel;
  return baseModel === undefined ? values : factorBaseModel(baseModel, values, limit, baseModelOmit);
}
