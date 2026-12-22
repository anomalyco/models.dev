import { z } from "zod";

import type { ExistingModel, SyncProvider, SyncedModel } from "../index.js";

const API_ENDPOINT = "https://api.ulkcloud.com/console/models";

// Prices are USD per 1M tokens as decimal strings ("0.35").
const UsdPerMillion = z
  .string()
  .regex(/^\d+(\.\d+)?$/)
  .transform(Number);

export const UlkCloudModel = z
  .object({
    id: z.string().min(1),
    inputPriceUsd: UsdPerMillion,
    outputPriceUsd: UsdPerMillion,
    cachedInputPriceUsd: UsdPerMillion,
  })
  .passthrough();

export const UlkCloudResponse = z
  .object({
    models: z.array(UlkCloudModel).min(1),
  })
  .passthrough();

export type UlkCloudModel = z.infer<typeof UlkCloudModel>;

/**
 * ULK Cloud's public `/console/models` (no key; the same data as
 * https://ulkcloud.com/models) states its prices in USD per 1M tokens. ULK Cloud
 * re-prices models when its own costs change, so the sync only reprices the
 * hand-authored TOMLs (`skipCreates`): limits, names, base models and
 * capabilities stay as authored. A model missing from a response is reported,
 * not removed (`deleteMissing: false`).
 */
export const ulkCloud = {
  id: "ulk-cloud",
  name: "ULK Cloud",
  modelsDir: "providers/ulk-cloud/models",
  skipCreates: true,
  trackMissingModels: false,
  deleteMissing: false,
  missingNotice(paths) {
    return paths.map(
      (file) => `ULK Cloud /console/models no longer lists ${file}; review for manual deprecation or removal.`,
    );
  },
  async fetchModels() {
    const response = await fetch(API_ENDPOINT);
    if (!response.ok) {
      throw new Error(`ULK Cloud models request failed: ${response.status} ${response.statusText}`);
    }
    return response.json();
  },
  parseModels(raw) {
    return UlkCloudResponse.parse(raw).models;
  },
  translateModel(model, context) {
    const authored = context.authored(model.id);
    if (authored === undefined) return undefined;
    return {
      id: model.id,
      model: buildUlkCloudModel(model, authored),
    };
  },
} satisfies SyncProvider<UlkCloudModel>;

export function buildUlkCloudModel(model: UlkCloudModel, authored: ExistingModel): SyncedModel {
  const { id: _authoredID, ...preserved } = authored;

  const cost = {
    ...authored.cost,
    input: model.inputPriceUsd,
    output: model.outputPriceUsd,
    cache_read: model.cachedInputPriceUsd,
  };

  return { ...preserved, cost } as SyncedModel;
}
