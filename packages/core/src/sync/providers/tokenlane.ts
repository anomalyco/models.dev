import { z } from "zod";

import type { SyncProvider } from "../index.js";

const endpoint = "https://api.tokenlane.de/v1/models";
const decimal = z.string().regex(/^\d+(?:\.\d+)?$/).refine((value) => Number.isFinite(Number(value)));
const quote = z.object({ per_eur: decimal, as_of: z.string().datetime() });
const prices = z.object({ prompt: decimal, completion: decimal, input_cache_read: decimal.optional() });
const original = prices.extend({ currency: z.literal("USD"), exchange_rate: quote });
const catalog = z.object({
  data: z.array(z.object({ id: z.string().min(1) }).passthrough()).nonempty(),
  total_count: z.number().int(),
  links: z.object({ next: z.null() }),
});
const chat = z.object({
  canonical_slug: z.string(),
  context_length: z.number().int().positive(),
  top_provider: z.object({ max_completion_tokens: z.number().int().positive().nullable() }),
  pricing: prices.extend({ currency: z.literal("EUR"), original: original.optional() }),
});

export function parseTokenlane(raw: unknown) {
  const { data, total_count } = catalog.parse(raw);
  if (data.length !== total_count || new Set(data.map((row) => row.id)).size !== total_count)
    throw new Error("Incomplete or duplicate Tokenlane catalog");
  // EUR-only rows share the ECB quote published alongside original USD prices.
  const rates = new Map<string, z.infer<typeof quote>>();
  for (const row of data) {
    const result = z.object({ pricing: z.object({ original: z.object({ exchange_rate: quote }) }) }).safeParse(row);
    if (!result.success) continue;
    const rate = result.data.pricing.original.exchange_rate;
    rates.set(rate.as_of + "/" + rate.per_eur, rate);
  }
  if (rates.size !== 1) throw new Error("Missing or inconsistent Tokenlane exchange rate");
  const [rate] = rates.values();
  if (!rate || !(Number(rate.per_eur) > 0)) throw new Error("Invalid Tokenlane exchange rate");
  return data.map((row) => ({ row, rate }));
}

export const tokenlane = {
  id: "tokenlane",
  name: "Tokenlane",
  modelsDir: "providers/tokenlane/models",
  // The endpoint mixes chat models, pools and media services. Only refresh reviewed mappings.
  skipCreates: true,
  trackMissingModels: false,
  deleteMissing: false,
  authoritativeHeaders: true,
  async fetchModels() {
    const res = await fetch(endpoint);
    if (!res.ok) throw new Error(`Tokenlane catalog request failed: ${res.status}`);
    return res.json();
  },
  parseModels: parseTokenlane,
  translateModel({ row, rate }, context) {
    const id = row.id;
    const file = context.v2?.(id);
    if (!file) return undefined;
    const model = chat.parse(row);
    const { pricing, canonical_slug, context_length, top_provider } = model;
    // Aliases can move to a new lab revision. Never inherit capabilities from a stale parent.
    if (canonical_slug !== id && file.base_model !== canonical_slug)
      throw new Error(`Review Tokenlane alias ${id} -> ${canonical_slug}`);
    const cost = pricing.original ?? pricing;
    const factor = pricing.original ? 1 : Number(rate.per_eur);
    const perMillion = (value: string) => Number((Number(value) * factor * 1e6).toFixed(10));
    const input = {
      price: perMillion(cost.prompt),
      ...(cost.input_cache_read !== undefined && { cache: { read: perMillion(cost.input_cache_read) } }),
    };
    const output = { price: perMillion(cost.completion) };
    const limit = { ...(file.limit as Record<string, number>) };
    if (context.existing(id)?.limit?.context !== context_length || limit.context !== undefined) limit.context = context_length;
    if (top_provider.max_completion_tokens !== null) limit.output = top_provider.max_completion_tokens;
    const header = (context.header?.(id) ?? "").replace(
      /^# (?:Prices use pricing.original|EUR prices ×).*$/m,
      pricing.original
        ? "# Prices use pricing.original in USD per million tokens."
        : `# EUR prices × ${rate.per_eur} USD/EUR (catalog ECB rate, ${rate.as_of.slice(0, 10)}), per million tokens.`,
    );
    return { id, header, v2: { ...file, limit, cost: { text: { input, output } } } };
  },
} satisfies SyncProvider<ReturnType<typeof parseTokenlane>[number]>;
