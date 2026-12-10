import { z } from "zod";

import { CostV2 } from "../../schema-v2.js";
import type { SyncProvider } from "../index.js";

const catalogURL = "https://any-llm.online/api/v1/api/config";
// Any LLM's wallet billing basis on 2026-12-10. Stop on a change to the
// conversion or markup until the new basis has been verified with the host.
const rubPerUsd = 85;
const walletFactor = 1.055 * 1.55;

const row = z.object({ id: z.string().min(1), anyllm: z.unknown() });
const catalog = z.object({ enabled: z.literal(true), models: z.array(row).nonempty() });
const amount = z.string().regex(/^\d+(\.\d+)?$/).transform(Number).pipe(z.number().finite());
const rates = z.object({
  input_rub_per_million: amount,
  output_rub_per_million: amount,
  input_usd_per_million: amount,
  output_usd_per_million: amount,
  extra_token_rates_rub_per_million: z.object({ input_cache_read: amount.optional() }).strict(),
  pricing_is_ceiling: z.literal(false),
});

function walletPrice(rub: number, baseUsd: number) {
  const price = rub / rubPerUsd;
  if (Math.abs(price - baseUsd * walletFactor) > Math.max(1, price) * 1e-10) {
    throw new Error("Wallet conversion or markup changed. Check Any LLM's billing rate.");
  }
  return Number(price.toPrecision(12));
}

export const anyllm = {
  id: "anyllm",
  name: "Any LLM",
  modelsDir: "providers/anyllm/models",
  skipCreates: true,
  trackMissingModels: false,
  deleteMissing: false,
  async fetchModels() {
    const response = await fetch(catalogURL);
    if (!response.ok) throw new Error(`Any LLM catalog returned HTTP ${response.status}`);
    return response.json();
  },
  parseModels(raw) {
    const { models } = catalog.parse(raw);
    if (new Set(models.map(({ id }) => id)).size !== models.length) {
      throw new Error("Any LLM returned duplicate model IDs");
    }
    return models;
  },
  translateModel(model, context) {
    const entry = context.v2?.(model.id);
    if (!entry) return;
    const rate = rates.parse(model.anyllm);
    const cost = CostV2.parse(entry.cost);
    const input = cost.text?.input;
    const output = cost.text?.output;
    if (!input || !output) throw new Error("Expected token pricing for this model");
    const read = rate.extra_token_rates_rub_per_million.input_cache_read;
    const cache = { ...input.cache };
    if (read === undefined) delete cache.read;
    else cache.read = Number((read / rubPerUsd).toPrecision(12));
    const nextInput = { ...input, price: walletPrice(rate.input_rub_per_million, rate.input_usd_per_million) };
    if (Object.keys(cache).length) nextInput.cache = cache;
    else delete nextInput.cache;
    const nextOutput = { ...output, price: walletPrice(rate.output_rub_per_million, rate.output_usd_per_million) };
    return { id: model.id, v2: { ...entry, cost: { ...cost, text: { input: nextInput, output: nextOutput } } } };
  },
} satisfies SyncProvider<z.infer<typeof row>>;
