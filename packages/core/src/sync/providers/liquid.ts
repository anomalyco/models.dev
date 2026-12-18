import { z } from "zod";

import type { SyncProvider, SyncedModel } from "../index.js";

const API_ENDPOINT = "https://router.inference.ai.exchange/v1/exchange/models";

// USD per 1M tokens, with the exchange fee.
const Rate = z.number().nonnegative().finite();

// Every hour the exchange takes the lowest rate of each independent seller, then
// the median across sellers. reference_price is the median of those samples over
// the last 24 hours, so a seller whose quote is late at one sample does not move
// it, and a seller with two offers has one vote. A kind that no offer meters is
// absent. The whole field is absent on non-chat rows and for about two hours
// after the exchange restarts.
const ReferencePrice = z
  .object({
    input_usd_per_mtok: Rate.optional(),
    cache_read_usd_per_mtok: Rate.optional(),
    output_usd_per_mtok: Rate.optional(),
    since: z.string(),
  })
  .passthrough();

export const LiquidModel = z
  .object({
    model: z.string().min(1),
    reference_price: ReferencePrice.optional(),
  })
  .passthrough();

export const LiquidResponse = z.array(LiquidModel);

export type LiquidModel = z.infer<typeof LiquidModel>;

// Architect Auto picks the model and the offer for each request, so it has no
// row on the market list and no fixed price.
const AUTO = "architect.auto.toml";

export const liquid = {
  id: "liquid",
  name: "Architect Inference",
  modelsDir: "providers/liquid/models",
  // The list prices every chat model on the exchange. A model is listed here
  // only when it passes the bar in providers/liquid/README.md, and its
  // reasoning controls need a probe of the host, so a row with no file is
  // skipped without a notice or an issue.
  skipCreates: true,
  trackMissingModels: false,
  // A model can leave the book for a few minutes when a seller's quote is late;
  // that must not delete a reviewed file.
  deleteMissing: false,
  missingNotice(paths) {
    const retained = paths.filter((item) => item !== AUTO);
    if (retained.length === 0) return [];
    return [
      `${retained.length} local Architect Inference models are not on the exchange's market list and were retained; a human removes retired models: ${retained.map((item) => `\`${item}\``).join(", ")}`,
    ];
  },
  async fetchModels() {
    return fetchLiquidModels();
  },
  parseModels(raw) {
    return LiquidResponse.parse(raw);
  },
  translateModel(model, context) {
    const authored = context.authored(model.model);
    if (authored === undefined) return undefined;
    return {
      id: model.model,
      model: { ...authored, cost: referenceCost(model, authored.cost) } as SyncedModel,
    };
  },
} satisfies SyncProvider<LiquidModel>;

export async function fetchLiquidModels(fetcher: typeof fetch = fetch) {
  const response = await fetcher(API_ENDPOINT);
  if (!response.ok) {
    throw new Error(`Architect Inference models request failed: ${response.status} ${response.statusText}`);
  }
  return response.json();
}

type Cost = SyncedModel["cost"];

// Rewrites the input, cache read and output prices of a file that has a cost
// with the reference price. A kind that the reference omits keeps its authored
// value, and a file with no cost stays without one.
export function referenceCost(model: LiquidModel, current: Cost): Cost {
  const reference = model.reference_price;
  if (reference === undefined || current === undefined) return current;
  return {
    ...current,
    input: usd(reference.input_usd_per_mtok) ?? current.input,
    output: usd(reference.output_usd_per_mtok) ?? current.output,
    cache_read: usd(reference.cache_read_usd_per_mtok) ?? current.cache_read,
  };
}

// The exchange counts in nano-USD, so nine decimals keep the published value
// and drop the float error of the JSON number.
function usd(value: number | undefined): number | undefined {
  return value === undefined ? undefined : Math.round(value * 1e9) / 1e9;
}
