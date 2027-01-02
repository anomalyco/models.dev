import { z } from "zod";

import type { SyncProvider, SyncedModel } from "../index.js";

const endpoint = "https://llm.onerouter.pro/v1/models";
const listing = z.object({ id: z.string().min(1) }).passthrough();
const catalog = z.object({
  success: z.literal(true),
  data: z.array(listing).min(1).refine(
    (rows) => new Set(rows.map((row) => row.id)).size === rows.length,
    "Duplicate Infron model IDs",
  ),
});

// Infron lists several billing units and routes. Only use the per-million
// text prices of a single Azure Standard route, never a minimum across routes.
const price = z.number().finite().positive();
const priced = listing.extend({
  category_type: z.literal("LLM"),
  output_modalities: z.tuple([z.literal("text")]),
  supported_endpoint_types: z.array(z.string()).refine((types) => types.includes("openai")),
  deprecated: z.literal(false),
  is_display_only: z.literal(false),
  provider_count: z.literal(1),
  min_prompt_price: price,
  min_completion_price: price,
  providers: z.tuple([z.object({
    provider_slug: z.literal("azure"),
    service_tier: z.literal("standard"),
    endpoint_name: z.string().min(1),
    prompt_price: price,
    completion_price: price,
    cache_read_price: price,
  })]),
});

export const infronai = {
  id: "infronai",
  name: "Infron",
  modelsDir: "providers/infronai/models",
  skipCreates: true,
  trackMissingModels: false,
  deleteMissing: false,
  missingNotice(paths) {
    return paths.map((file) => `Infron: no unambiguous Azure Standard prices for ${file}. Check availability and rates manually.`);
  },
  async fetchModels() {
    const response = await fetch(endpoint, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`Infron catalog request failed: ${response.status}`);
    return response.json();
  },
  parseModels(raw) {
    return catalog.parse(raw).data;
  },
  translateModel(row, context) {
    const authored = context.authored(row.id);
    if (authored?.cost?.cache_read == null) return undefined;
    const result = priced.safeParse(row);
    if (!result.success) return undefined;
    const { min_prompt_price, min_completion_price, providers: [route] } = result.data;
    if (
      row.id !== `openai/${route.endpoint_name}`
      || route.prompt_price !== min_prompt_price
      || route.completion_price !== min_completion_price
      || route.cache_read_price > route.prompt_price
    ) return undefined;

    const { id: _id, cost, ...rest } = authored;
    return {
      id: row.id,
      model: {
        ...rest,
        cost: { ...cost, input: route.prompt_price, output: route.completion_price, cache_read: route.cache_read_price },
      } as SyncedModel,
    };
  },
} satisfies SyncProvider<z.infer<typeof listing>>;
