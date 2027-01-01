import { isDeepStrictEqual } from "node:util";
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
const reasoning = z.object({
  supported_efforts: z.array(z.string()).nonempty().nullable(),
  default_effort: z.string(),
  default_enabled: z.boolean(),
  mandatory: z.boolean(),
});
const chat = z.object({
  reasoning,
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
  const retrieved = new Date().toISOString().slice(0, 10);
  return data.map((row) => ({ row, rate, retrieved }));
}

const authoredReasoning = z.object({
  capabilities: z.object({
    reasoning: z.object({
      effort: z.array(z.string()),
      default: z.object({ type: z.literal("effort"), value: z.string() }),
    }),
  }),
});

function checkReasoning(id: string, file: unknown, remote: z.infer<typeof reasoning>) {
  const local = authoredReasoning.parse(file).capabilities.reasoning;
  // ModelReasoning in https://api.tokenlane.de/openapi.json: null means at least
  // one route passes efforts through. Only the default and off switch are curated then.
  const levels = new Set(remote.supported_efforts ?? local.effort.filter((level) => level !== "none"));
  if (!remote.mandatory) levels.add("none");
  const expected = remote.default_enabled ? remote.default_effort : "none";
  if (local.default.value !== expected || !levels.has(expected) ||
      local.effort.length !== levels.size || [...levels].some((level) => !local.effort.includes(level)))
    throw new Error(`Review Tokenlane reasoning for ${id}: ${[...levels].join(", ")} (default ${expected})`);
}

const record = (value: unknown) => z.record(z.unknown()).parse(value ?? {});

export const tokenlane = {
  id: "tokenlane",
  name: "Tokenlane",
  modelsDir: "providers/tokenlane/models",
  // The endpoint mixes chat models, pools and media services. Only refresh reviewed mappings.
  skipCreates: true,
  trackMissingModels: false,
  deleteMissing: false,
  authoritativeHeaders: true,
  sourceID({ row }) {
    return row.id;
  },
  skippedNotice(ids) {
    return ids.length ? [`Unmapped Tokenlane IDs: ${ids.join(", ")}`] : [];
  },
  missingNotice(paths) {
    return paths.length ? [`Tokenlane files retained for review: ${paths.join(", ")}`] : [];
  },
  async fetchModels() {
    const res = await fetch(endpoint);
    if (!res.ok) throw new Error(`Tokenlane catalog request failed: ${res.status}`);
    return res.json();
  },
  parseModels: parseTokenlane,
  translateModel({ row, rate, retrieved }, context) {
    const id = row.id;
    const file = context.v2?.(id);
    if (!file) return undefined;
    const model = chat.parse(row);
    const { pricing, canonical_slug, context_length, top_provider } = model;
    // Aliases can move to a new lab revision. Never inherit capabilities from a stale parent.
    if (canonical_slug !== id && file.base_model !== canonical_slug)
      throw new Error(`Review Tokenlane alias ${id} -> ${canonical_slug}`);
    checkReasoning(id, file, model.reasoning);
    const cost = pricing.original ?? pricing;
    const factor = pricing.original ? 1 : Number(rate.per_eur);
    const perMillion = (value: string) => Number((Number(value) * factor * 1e6).toFixed(10));
    const previous = record(file.cost);
    const text = record(previous.text);
    const { cache, ...inputFields } = record(text.input);
    const cacheFields = record(cache);
    if (cost.input_cache_read === undefined) delete cacheFields.read;
    else cacheFields.read = perMillion(cost.input_cache_read);
    const input = {
      ...inputFields,
      price: perMillion(cost.prompt),
      ...(Object.keys(cacheFields).length > 0 && { cache: cacheFields }),
    };
    const output = { ...record(text.output), price: perMillion(cost.completion) };
    const limit = { ...(file.limit as Record<string, number>) };
    if (context.existing(id)?.limit?.context !== context_length || limit.context !== undefined) limit.context = context_length;
    if (top_provider.max_completion_tokens !== null) limit.output = top_provider.max_completion_tokens;
    const v2 = { ...file, limit, cost: { ...previous, text: { ...text, input, output } } };
    const previousHeader = context.header?.(id) ?? "";
    let header = previousHeader.replace(
      /^# (?:Prices use pricing.original|EUR prices ×).*$/m,
      pricing.original
        ? "# Prices use pricing.original in USD per million tokens."
        : `# EUR prices × ${rate.per_eur} USD/EUR (catalog ECB rate, ${rate.as_of.slice(0, 10)}), per million tokens.`,
    );
    // Keep the snapshot date stable when a scheduled sync finds no changes.
    const changed = header !== previousHeader || !isDeepStrictEqual(v2, file);
    if (changed && header.startsWith(`# ${endpoint} (`))
      header = header.replace(/\(\d{4}-\d{2}-\d{2}(?: UTC)?\)/, `(${retrieved} UTC)`);
    return { id, header, v2 };
  },
} satisfies SyncProvider<ReturnType<typeof parseTokenlane>[number]>;
