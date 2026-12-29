import { z } from "zod";

import type { SyncProvider, SyncedModel } from "../index.js";

const API_ENDPOINT = "https://router.inference.ai.exchange/v1/exchange/models";

// USD per 1M tokens, with the exchange fee.
const Rate = z.number().nonnegative().finite();

// The price of the exchange's cheapest offer. The openrouter and huggingface
// entries list their cheapest provider too. Every hour the exchange picks the offer
// that charges least for a typical job; lowest_price is the median of those
// picks over the last 24 hours, and its three rates come from one offer. The
// samples are kept in memory: the field is absent for about two hours after an
// exchange release, and `since`, the oldest sample, restarts.
const LowestPrice = z
  .object({
    input_usd_per_mtok: Rate,
    cache_read_usd_per_mtok: Rate,
    output_usd_per_mtok: Rate,
    since: z.string().datetime({ offset: true }),
  })
  .passthrough();

// One row for each model and kind of job. A chat row has no `kind`.
export const LiquidModel = z
  .object({
    model: z.string().min(1),
    kind: z.string().nullish(),
    lowest_price: LowestPrice.nullish(),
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
    if (model.kind != null) return undefined;
    const authored = context.authored(model.model);
    if (authored === undefined) return undefined;
    return {
      id: model.model,
      model: { ...authored, cost: lowestCost(model, authored.cost) } as SyncedModel,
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

// A price from fewer hours than this follows the market of those hours only.
const MIN_WINDOW_MS = 20 * 60 * 60 * 1000;

// A smaller move than this is not worth a pull request.
const DEADBAND = 0.02;

// Rewrites the input, cache read and output prices of a file that has a cost.
// The three rates come from one offer, so they change together or not at all.
export function lowestCost(model: LiquidModel, current: Cost, now = Date.now()): Cost {
  const lowest = model.lowest_price;
  if (lowest == null || current === undefined) return current;
  if (now - Date.parse(lowest.since) < MIN_WINDOW_MS) return current;
  const next = {
    input: usd(lowest.input_usd_per_mtok),
    output: usd(lowest.output_usd_per_mtok),
    cache_read: usd(lowest.cache_read_usd_per_mtok),
  };
  // A free offer is the lowest price only when a model has no paid offer.
  if (next.input === 0 || next.output === 0) return current;
  const moved = (["input", "output", "cache_read"] as const).some((kind) => {
    const before = current[kind];
    return before === undefined || Math.abs(next[kind] - before) > before * DEADBAND;
  });
  return moved ? { ...current, ...next } : current;
}

// The exchange counts in nano-USD, so nine decimals keep the published value
// and drop the float error of the JSON number.
function usd(value: number): number {
  return Math.round(value * 1e9) / 1e9;
}
