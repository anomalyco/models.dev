import { existsSync, readFileSync } from "node:fs";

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
    // The feed's route-type list ('openai' | 'anthropic' | 'openai-response' | 'embeddings' |
    // 'image-generation' | 'systemone'); `supported_endpoints` alongside it holds the paths. Key is
    // still required (missing/renamed fails closed), while explicit `null` on unrouted draft entries
    // parses safely.
    supported_endpoint_types: z.array(z.string()).nullable(),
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
 * Feed prices merged into the existing `[cost]` tree. The feed owns exactly four values - input,
 * output, cache read, and the per-image price - so those are written when stated and removed when it
 * stops stating them; leaving a dropped cache read behind would publish a phantom discount on every
 * 6-hourly run. Everything else (`[[cost.multipliers]]`, `[[cost.text.input.overrides]]`,
 * `cost.web_search`, cache-write TTLs, `cost.text.output.reasoning`) is hand-authored and survives.
 */
function mergeCost(model: XApiKeyEntry, previous: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  const next = { ...(previous ?? {}) } as Record<string, Record<string, unknown> | undefined>;

  if (model.image_usd_per_call != null) {
    // Per-call billing: the token tree is a different shape and cannot coexist with it.
    const image = { ...(next.image ?? {}) };
    image.output = { ...((image.output as Record<string, unknown>) ?? {}), unit: "image", price: model.image_usd_per_call };
    next.image = image;
    delete next.text;
    return next;
  }
  delete next.image;

  const text = { ...(next.text ?? {}) } as Record<string, Record<string, unknown> | undefined>;
  const input = { ...(text.input ?? {}) } as Record<string, unknown>;
  if (model.input_usd_per_million != null) input.price = model.input_usd_per_million;
  else delete input.price;

  if (model.cache_read_usd_per_million != null) {
    // A stated 0 is published like output 0; only an unstated (null/undefined) read is dropped.
    input.cache = { ...((input.cache as Record<string, unknown>) ?? {}), read: model.cache_read_usd_per_million };
  } else if (input.cache !== undefined) {
    // Keep a hand-authored cache write price; drop only the read the feed no longer states.
    const { read: _read, ...kept } = input.cache as Record<string, unknown>;
    if (Object.keys(kept).length === 0) delete input.cache;
    else input.cache = kept;
  }
  // `InputCostV2` requires `price`, so an input the feed stops stating drops the whole section
  // (a price-less cache read/write would fail schema validation and abort the run).
  if (input.price !== undefined) text.input = input;
  else delete text.input;

  if (model.output_usd_per_million != null) {
    // A stated 0 is published: peers for the same lab model do the same and v1 needs both prices.
    text.output = { ...(text.output ?? {}), price: model.output_usd_per_million };
  } else if (text.output !== undefined) {
    const { price: _price, reasoning, ...kept } = text.output as Record<string, unknown>;
    text.output = { ...kept, ...(reasoning === undefined ? {} : { reasoning }) };
    if (Object.keys(text.output).length === 0) delete text.output;
  }
  next.text = text;

  return Object.keys(next).length === 0 ? undefined : next;
}

/** The lab entry's limits, to tell an inherited value from a host delta. */
function labLimits(
  baseModel: string,
  root: string | undefined,
): { context?: number; input?: number; output?: number } {
  if (root === undefined) return {};
  const path = `${root}/models/${baseModel}.toml`;
  if (!existsSync(path)) return {};
  const lab = Bun.TOML.parse(readFileSync(path, "utf8")) as {
    limit?: { context?: number; input?: number; output?: number };
  };
  return lab.limit ?? {};
}

export const xapikey = {
  id: "x-apikey",
  name: "X-APIKEY",
  modelsDir: "providers/x-apikey/models",
  // A new model needs a hand-picked lab `base_model` and its reasoning/modality facts, so a remote-only
  // ID is reported as a missing-model issue instead of being written blind.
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
  parseModels(raw, existingCount) {
    const rows = XApiKeyPricing.parse(raw).data;
    // Under deleteMissing a row that never becomes a source model would look retired and lose its file,
    // so an unparseable row fails the run instead. A truncated feed must never delete anything: fail
    // before any deletion when the feed shrinks sharply relative to the curated files on disk.
    if (existingCount !== undefined && existingCount >= 2 && rows.length < Math.ceil(existingCount * 0.75)) {
      throw new Error(
        `X-APIKEY pricing feed returned ${rows.length} rows for ${existingCount} local models; refusing to treat a truncated feed as authoritative`,
      );
    }
    return rows.map((row, index) => {
      const parsed = XApiKeyModel.safeParse(row);
      if (!parsed.success) {
        throw new Error(`X-APIKEY pricing row ${index} does not match the feed schema: ${parsed.error.message}`);
      }
      return { ...parsed.data, id: parsed.data.model_name };
    });
  },
  translateModel(model, context) {
    const previous = (context.v2?.(model.id) ?? {}) as Record<string, unknown>;
    const baseModel = previous.base_model;
    // A host-unique model may be hand-authored as a standalone file with no `base_model`. Under
    // deleteMissing a bare `return undefined` would look like a retired model and delete that file on
    // the next scheduled run, so an existing file without a base_model is a hard error instead: the
    // runner keeps it and reports the failure.
    if (typeof baseModel !== "string") {
      if (context.existing(model.id) !== undefined) {
        throw new Error(
          `X-APIKEY model ${model.id} has an existing file with no base_model; add one or remove the file`,
        );
      }
      return undefined;
    }
    const v2: Record<string, unknown> = {
      ...previous,
      schema: 2,
      base_model: baseModel,
    };
    const prices = mergeCost(model, previous.cost as Record<string, unknown> | undefined);
    if (prices !== undefined) v2.cost = prices;
    // This host advertises a context window that differs from the lab's (1_048_576 vs GPT-6's
    // 1_050_000 and DeepSeek's 1_000_000), so the feed value is published. It is written when it
    // differs and removed when the feed stops stating a different value, while any authored output
    // cap or other limit key is kept.
    const lab = labLimits(baseModel, context.catalogRoot);
    const previousLimit = previous.limit as Record<string, unknown> | undefined;
    if (model.context_length != null && model.context_length !== lab.context) {
      const limit = { ...(previousLimit ?? {}), context: model.context_length };
      // Never let a resolved input or output cap exceed the host context: an authored value wins,
      // otherwise the inherited lab cap is clamped when the host window is smaller. `bun validate`
      // rejects any `limit.output`/`limit.input` larger than `limit.context`.
      for (const field of ["input", "output"] as const) {
        const value = typeof limit[field] === "number" ? (limit[field] as number) : lab[field];
        if (value !== undefined && value > model.context_length) {
          limit[field] = model.context_length;
        }
      }
      v2.limit = limit;
    } else if (previousLimit !== undefined) {
      const { context: _context, ...rest } = previousLimit;
      if (Object.keys(rest).length > 0) v2.limit = rest;
      else delete v2.limit;
    }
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
      // No run date: existing headers win (authoritativeHeaders is off so the hand-authored
      // `# Toggle:` / `# tools.freeform:` wire comments survive), so a date here would go stale on
      // exactly the files the automation updates.
      header:
        `# Pricing: ${PRICING_ENDPOINT} (USD, quoted natively by the gateway)\n` +
        "# Prices are quoted in USD by the gateway (https://x-apikey.com/api/status: display_currency = USD, usd_exchange_rate = 1), so the published numbers are used verbatim with no conversion.",
    };
  },
} satisfies SyncProvider<XApiKeyEntry & { id: string }>;
