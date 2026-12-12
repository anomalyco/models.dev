import { z } from "zod";

import type { SyncProvider } from "../index.js";

// X-APIKEY: GET https://x-apikey.com/api/pricing (no authentication). The feed is authoritative for the
// active model roster, the USD prices (the gateway bills USD natively: /api/status reports
// display_currency = USD and usd_exchange_rate = 1, so no conversion is applied) and the routes each
// model serves. Everything else - base_model, capabilities, reasoning controls, modalities - is authored
// by hand and preserved.
const PRICING_ENDPOINT = "https://x-apikey.com/api/pricing";

/** Route type -> catalog `[api.<name>]` table, for the routes this host can serve. */
const API_TABLES: Record<string, string> = {
  openai: "chat-completions",
  anthropic: "messages",
  "openai-response": "responses",
  embeddings: "embeddings",
  "image-generation": "images",
  systemone: "systemone",
};

const SDK_BY_TABLE: Record<string, Record<string, string>> = {
  messages: { aisdk: "@ai-sdk/anthropic", opencodeai: "@opencode/ai/providers/anthropic-compatible" },
  responses: { aisdk: "@ai-sdk/openai", opencodeai: "@opencode/ai/providers/openai-compatible/responses" },
  embeddings: { opencodeai: "@opencode/ai/providers/openai-compatible/embeddings" },
  images: { opencodeai: "@opencode/ai/providers/openai-compatible/images" },
  systemone: { aisdk: "@ai-sdk/typesafe-ai", opencodeai: "@opencode/ai/providers/typesafe-ai/decisions" },
};

const XApiKeyModel = z
  .object({
    model_name: z.string().min(1),
    supported_endpoint_types: z.array(z.string()).optional(),
    input_usd_per_million: z.number().nullable().optional(),
    output_usd_per_million: z.number().nullable().optional(),
    cache_read_usd_per_million: z.number().nullable().optional(),
    image_usd_per_call: z.number().nullable().optional(),
    context_length: z.number().int().positive().nullable().optional(),
  })
  .passthrough();

const XApiKeyPricing = z
  .object({
    success: z.boolean().optional(),
    data: z.array(z.unknown()).nonempty(),
  })
  .passthrough();

export type XApiKeyEntry = z.infer<typeof XApiKeyModel>;

/** One `[api.<name>]` block per route the host advertises for this model, in a stable order. */
function apiTables(model: XApiKeyEntry): Record<string, Record<string, unknown>> {
  const tables = new Set<string>();
  for (const type of model.supported_endpoint_types ?? []) {
    const table = API_TABLES[type];
    if (table !== undefined) tables.add(table);
  }
  return Object.fromEntries([...tables].sort().map((table) => [table, {}]));
}

/**
 * Token prices, or a per-image price. An output price of 0 means the host does not bill output tokens
 * (embeddings, decisions), so it is omitted rather than published as a free tier.
 */
function cost(model: XApiKeyEntry): Record<string, unknown> | undefined {
  if (model.image_usd_per_call != null) {
    return { image: { output: { unit: "image", price: model.image_usd_per_call } } };
  }
  const input = model.input_usd_per_million;
  if (input == null) return undefined;
  const text: Record<string, unknown> = { input: { price: input } };
  if (model.cache_read_usd_per_million != null && model.cache_read_usd_per_million > 0) {
    text.input = { price: input, cache: { read: model.cache_read_usd_per_million } };
  }
  if (model.output_usd_per_million != null && model.output_usd_per_million > 0) {
    text.output = { price: model.output_usd_per_million };
  }
  return { text };
}

export const xapikey = {
  id: "x-apikey",
  name: "X-APIKEY",
  modelsDir: "providers/x-apikey/models",
  // A new model needs a hand-picked lab `base_model`, so a remote-only ID is reported, never created.
  skipCreates: true,
  deleteMissing: true,
  sourceID(model) {
    return model.id;
  },
  skippedNotice(ids) {
    if (ids.length === 0) return [];
    return [`${ids.length} X-APIKEY models have no local file: ${ids.map((id) => `\`${id}\``).join(", ")}`];
  },
  missingNotice(paths) {
    if (paths.length === 0) return [];
    return [`${paths.length} X-APIKEY models left the live catalog and were removed: ${paths.map((path) => `\`${path}\``).join(", ")}`];
  },
  async fetchModels() {
    const response = await fetch(PRICING_ENDPOINT, { headers: { Accept: "application/json" } });
    if (!response.ok) {
      throw new Error(`X-APIKEY pricing request failed: ${response.status} ${response.statusText}`);
    }
    return await response.json();
  },
  parseModels(raw) {
    const rows = XApiKeyPricing.parse(raw).data;
    // A malformed row must not take the whole feed down; skip it and let the notice report the count.
    return rows.flatMap((row) => {
      const parsed = XApiKeyModel.safeParse(row);
      return parsed.success ? [{ ...parsed.data, id: parsed.data.model_name }] : [];
    });
  },
  translateModel(model, context) {
    const previous = (context.v2?.(model.id) ?? {}) as Record<string, unknown>;
    const baseModel = previous.base_model;
    // Without an authored base_model we cannot know which lab entry to inherit metadata from.
    if (typeof baseModel !== "string") return undefined;
    const v2: Record<string, unknown> = {
      ...previous,
      schema: 2,
      base_model: baseModel,
    };
    const prices = cost(model);
    if (prices !== undefined) v2.cost = prices;
    // The context window stays inherited from the lab `base_model`: the host restates the lab value,
    // so writing it here would only duplicate it.
    delete v2.limit;
    const tables = apiTables(model);
    if (Object.keys(tables).length > 0) {
      const authored = (previous.api as Record<string, Record<string, unknown>>) ?? {};
      // Keep authored compatibility quirks and freeform capabilities; only the SDK pointer is ours.
      v2.api = Object.fromEntries(
        Object.entries(tables).map(([table]) => {
          const sdk = SDK_BY_TABLE[table];
          return [table, { ...authored[table], ...(sdk === undefined ? {} : { sdk }) }];
        }),
      );
    }
    return {
      id: model.id,
      v2,
      header:
        `# Pricing: ${PRICING_ENDPOINT} (synced ${new Date().toISOString().slice(0, 10)})\n` +
        "# Prices are quoted in USD by the gateway (https://x-apikey.com/api/status: display_currency = USD, usd_exchange_rate = 1), so the published numbers are used verbatim with no conversion.",
    };
  },
} satisfies SyncProvider<XApiKeyEntry & { id: string }>;
