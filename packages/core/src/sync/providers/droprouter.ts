import { z } from "zod";

import type { ExistingModel, SyncProvider, SyncedModel } from "../index.js";

const API_ENDPOINT = "https://droprouter.com/v1/models";

export const DropRouterModel = z
  .object({
    id: z.string().min(1),
    kind: z.string(),
    status: z.string(),
    pricing: z
      .object({
        input_per_million: z.number().nonnegative().optional(),
        output_per_million: z.number().nonnegative().optional(),
        cached_input_per_million: z.number().nonnegative().optional(),
      })
      .passthrough(),
  })
  .passthrough();

export const DropRouterResponse = z
  .object({
    object: z.literal("list"),
    data: z.array(DropRouterModel).min(1),
  })
  .passthrough();

export type DropRouterModel = z.infer<typeof DropRouterModel>;

/**
 * DropRouter's public `/v1/models` states its prices in USD per 1M tokens and
 * also lists image, video and embedding models. The sync only reprices the
 * hand-picked text files (`skipCreates`). A model missing from one response is
 * reported, not removed (`deleteMissing: false`).
 */
export const droprouter = {
  id: "droprouter",
  name: "DropRouter",
  modelsDir: "providers/droprouter/models",
  skipCreates: true,
  trackMissingModels: false,
  deleteMissing: false,
  missingNotice(paths) {
    return paths.map(
      (file) => `DropRouter /v1/models no longer lists ${file}; review for manual deprecation or removal.`,
    );
  },
  async fetchModels() {
    const response = await fetch(API_ENDPOINT);
    if (!response.ok) {
      throw new Error(`DropRouter models request failed: ${response.status} ${response.statusText}`);
    }
    return response.json();
  },
  parseModels(raw) {
    return DropRouterResponse.parse(raw).data.filter((model) => model.kind === "text" && model.status === "live");
  },
  translateModel(model, context) {
    const authored = context.authored(model.id);
    if (authored === undefined) return undefined;
    return {
      id: model.id,
      model: buildDropRouterModel(model, authored),
    };
  },
} satisfies SyncProvider<DropRouterModel>;

export function buildDropRouterModel(model: DropRouterModel, authored: ExistingModel): SyncedModel {
  const { id: _authoredID, ...preserved } = authored;
  const { input_per_million: input, output_per_million: output, cached_input_per_million: cached } = model.pricing;
  if (input === undefined || output === undefined) return preserved as SyncedModel;

  // A cached price is kept only on files that already declare one.
  const cost = {
    ...authored.cost,
    input: roundPrice(input),
    output: roundPrice(output),
    cache_read: authored.cost?.cache_read === undefined || cached === undefined ? undefined : roundPrice(cached),
  };

  return { ...preserved, cost } as SyncedModel;
}

function roundPrice(price: number) {
  return Number(price.toPrecision(6));
}
