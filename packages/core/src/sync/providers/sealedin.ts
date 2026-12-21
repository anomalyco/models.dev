import { z } from "zod";

import type { ExistingModel, SyncedModel, SyncProvider } from "../index.js";

const ENDPOINT = "https://api.sealedin.ai/v1/catalog";
// The catalog quotes USD per million tokens already. Reject blank/invalid rates,
// rather than coercing them to zero and advertising a paid model as free.
const Price = z.string().regex(/^\d+(?:\.\d+)?$/).transform(Number).pipe(z.number().finite().nonnegative());
const Model = z.object({
  id: z.string().min(1),
  input_usd_per_mtok: Price,
  output_usd_per_mtok: Price,
}).passthrough();
const Catalog = z.object({ models: z.array(Model).min(1) }).passthrough();
export type SealedInModel = z.infer<typeof Model>;

export const sealedin = {
  id: "sealedin",
  name: "SealedIn",
  modelsDir: "providers/sealedin/models",
  // The list does not describe capabilities or exact identities of modified
  // weights. Keep new routes as notices for manual review, not automatic issues.
  skipCreates: true,
  trackMissingModels: false,
  deleteMissing: false,
  sourceID(model) {
    return model.id;
  },
  skippedNotice(ids) {
    return ids.length === 0 ? [] : [`SealedIn routes need manual model/capability review: ${ids.join(", ")}`];
  },
  missingNotice(paths) {
    return paths.map((file) => `SealedIn no longer lists ${file}; retained for manual lifecycle review.`);
  },
  async fetchModels() {
    const response = await fetch(ENDPOINT, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`SealedIn catalog request failed: ${response.status}`);
    return response.json();
  },
  parseModels: parseSealedInModels,
  translateModel(model, context) {
    const authored = context.authored(model.id);
    if (authored === undefined) return undefined;
    return { id: model.id, model: buildSealedInModel(model, authored) };
  },
} satisfies SyncProvider<SealedInModel>;

export function parseSealedInModels(raw: unknown): SealedInModel[] {
  const models = Catalog.parse(raw).models;
  const ids = new Set<string>();
  for (const model of models) {
    if (model.id.trim() !== model.id || model.id.split("/").some((part) => !part || part === "." || part === "..")) {
      throw new Error(`Invalid SealedIn model ID: ${model.id}`);
    }
    if (ids.has(model.id)) throw new Error(`Duplicate SealedIn model ID: ${model.id}`);
    ids.add(model.id);
  }
  return models;
}

export function buildSealedInModel(model: SealedInModel, authored: ExistingModel): SyncedModel {
  const { id: _id, ...preserved } = authored;
  return {
    ...preserved,
    cost: {
      ...authored.cost,
      input: model.input_usd_per_mtok,
      output: model.output_usd_per_mtok,
    },
  } as SyncedModel;
}
