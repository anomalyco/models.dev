import { z } from "zod";

import { roundPrice } from "../../translate.js";
import type { SyncProvider } from "../index.js";

// Only tokensPerMillion includes image and audio. https://silentapi.com/docs/billing: 100 credits = $1.
const Price = z.number().finite().nonnegative().transform(credits => roundPrice(credits / 100));

const Rates = z.object({
  input: Price,
  output: Price,
  cacheRead: Price,
  cacheWrite: Price.optional(),
  cacheWrite1h: Price.optional(),
});

const Tokens = Rates.extend({
  imageInput: Price.optional(),
  audioInput: Price.optional(),
  tiers: z.array(Rates.extend({ threshold: z.number().int().positive() })).optional(),
});
const Row = z.object({ id: z.string().min(1), category: z.string() }).passthrough();
const Chat = Row.extend({
  pricing: z.object({ credits: z.object({ tokensPerMillion: Tokens }) }),
});

function input(rates: z.infer<typeof Rates>) {
  const { input: price, cacheRead: read, cacheWrite: write, cacheWrite1h: hour } = rates;
  if (hour !== undefined) {
    if (write === undefined) throw new Error("Missing 5m cache write rate");
    return { price, cache: { read, write: { "5m": write, "1h": hour } } };
  }
  return { price, cache: write === undefined ? { read } : { read, write } };
}

export const silentapi = {
  id: "silentapi",
  name: "SilentAPI",
  modelsDir: "providers/silentapi/models",
  skipCreates: true,
  trackMissingModels: false,
  deleteMissing: false,
  sourceID(model) {
    return model.id;
  },
  skippedNotice(ids) {
    return ids.length ? [`SilentAPI chat models to review: ${ids.join(", ")}`] : [];
  },
  missingNotice(paths) {
    return paths.map(file => `SilentAPI no longer lists ${file} in its chat catalog; review it by hand.`);
  },
  async fetchModels() {
    const response = await fetch("https://api.silentapi.com/public/catalog", { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`SilentAPI catalog request failed: ${response.status} ${response.statusText}`);
    return response.json();
  },
  parseModels(raw) {
    const { data } = z.object({ data: z.array(Row) }).parse(raw);
    const chat = data.filter(row => row.category === "text" || row.category === "multimodal");
    return z.array(Chat).min(1, "SilentAPI returned no chat models").parse(chat);
  },
  translateModel(model, context) {
    const current = context.v2?.(model.id);
    if (!current) return undefined;
    const rates = model.pricing.credits.tokensPerMillion;
    const tiers = rates.tiers ?? [];
    const cost = {
      text: {
        input: {
          ...input(rates),
          ...(tiers.length && { overrides: tiers.map(t => ({ when: { context: { gt: t.threshold } }, ...input(t) })) }),
        },
        output: {
          price: rates.output,
          ...(tiers.length && { overrides: tiers.map(t => ({ when: { context: { gt: t.threshold } }, price: t.output })) }),
        },
      },
      ...(rates.imageInput !== undefined && { image: { input: { price: rates.imageInput } } }),
      ...(rates.audioInput !== undefined && { audio: { input: { price: rates.audioInput } } }),
    };
    return { id: model.id, v2: { ...current, cost } };
  },
} satisfies SyncProvider<z.infer<typeof Chat>>;
