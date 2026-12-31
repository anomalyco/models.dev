import { z } from "zod";

import { CostV2 } from "../../schema-v2.js";
import type { ExistingModel, SyncedFullModel, SyncedModel, SyncProvider } from "../index.js";
import { factorBaseModel, modelMetadata } from "./openrouter.js";

// The catalog is public; no key is needed. Format: https://docs.naga.ac/get-started/models
const API_ENDPOINT = "https://api.naga.ac/v1/models";

// The full catalog lists about 350 chat models among about 770 of every kind.
// A read with fewer chat models than this is treated as truncated.
const MIN_CHAT_MODELS = 200;

// Only the shape this module reads is checked strictly; image, speech and other
// price rows pass through untouched, so one of them can't fail the chat sync.
const PriceRow = z.object({
  meter: z.string(),
  unit: z.string(),
  price: z.string(),
  conditions: z.record(z.string(), z.unknown()).nullish(),
}).passthrough();

const Operation = z.object({
  operation: z.string(),
  limits: z.object({ context_window: z.number().int().positive().nullish() }).passthrough().nullish(),
}).passthrough();

export const NagaModel = z.object({
  id: z.string().min(1),
  operations: z.array(Operation),
  pricing: z.array(z.unknown()),
}).passthrough();

export const NagaResponse = z.object({
  object: z.literal("list"),
  data: z.array(NagaModel),
}).passthrough();

export type NagaModel = z.infer<typeof NagaModel>;
type NagaPriceRow = z.infer<typeof PriceRow>;

export const nagaai = {
  id: "nagaai",
  name: "NagaAI",
  modelsDir: "providers/nagaai/models",
  // The catalog lists every model kind, but reasoning controls, cache TTLs,
  // modalities and the API tables are hand-authored per file, so new IDs are
  // not created. A file whose model the catalog no longer lists is removed:
  // the catalog keeps every model NagaAI serves, out of stock included.
  skipCreates: true,
  trackMissingModels: false,
  deleteMissing: true,
  async fetchModels() {
    return fetchNagaModels();
  },
  parseModels(raw) {
    const models = NagaResponse.parse(raw).data;
    // Fail closed on a short read: with deleteMissing on, it would otherwise remove curated files.
    const chat = models.filter((model) => chatOperation(model) !== undefined).length;
    if (chat < MIN_CHAT_MODELS) {
      throw new Error(`NagaAI catalog looks truncated: only ${chat} chat models`);
    }
    return models;
  },
  sourceID(model) {
    return chatOperation(model) === undefined ? undefined : model.id;
  },
  translateModel(model, context) {
    const existing = context.existing(model.id);
    if (existing === undefined) return undefined;
    // A listed model with a file must sync or fail: skipping it would delete the file.
    if (chatOperation(model)?.limits?.context_window == null) {
      throw new Error(`NagaAI model ${model.id} is listed without a chat context window`);
    }
    const write = cacheWrite(model, context.v2?.(model.id));
    return {
      id: model.id,
      model: buildNagaModel(model, existing),
      v2Set: write === undefined ? undefined : { "cost.text.input.cache.write": write },
    };
  },
} satisfies SyncProvider<NagaModel>;

export async function fetchNagaModels(fetcher: typeof fetch = fetch) {
  const response = await fetcher(API_ENDPOINT);
  if (!response.ok) {
    throw new Error(`NagaAI models request failed: ${response.status} ${response.statusText}`);
  }
  return response.json();
}

// The list states per-token prices and the context window; reasoning controls,
// capabilities, modalities and the API tables are hand-authored and kept.
export function buildNagaModel(model: NagaModel, existing: ExistingModel): SyncedModel {
  const input = price(model, "input_token");
  const output = price(model, "output_token");
  if (input === undefined || output === undefined) {
    throw new Error(`NagaAI model ${model.id} is missing a token price in the list`);
  }
  const listed = chatOperation(model)?.limits?.context_window;
  if (listed == null) throw new Error(`NagaAI model ${model.id} is listed without a chat context window`);

  const { base_model: baseModel, base_model_omit: baseModelOmit, ...current } = existing;
  const cost = {
    ...existing.cost,
    input,
    output,
    // A cache price the list stops stating is kept until the file is edited by hand.
    cache_read: price(model, "cached_input_token") ?? existing.cost?.cache_read,
    cache_write: price(model, "cache_write_input_token") ?? existing.cost?.cache_write,
  };
  const context = hostContext(listed, baseModel);
  const outputLimit = existing.limit?.output;
  const limit = {
    ...existing.limit,
    context,
    // A host window smaller than the output cap also caps the output.
    ...(outputLimit !== undefined && outputLimit > context ? { output: context } : {}),
  };
  const values = { ...current, cost, limit } as SyncedFullModel;

  return baseModel === undefined
    ? values
    : factorBaseModel(baseModel, values, limit, baseModelOmit);
}

// A host window overrides the lab's only when it is smaller (README, provider
// limits); a larger figure in the list keeps the lab's own.
export function hostContext(listed: number, baseModel: string | undefined) {
  if (baseModel === undefined) return listed;
  const lab = (modelMetadata(baseModel) as { limit?: { context?: number } }).limit?.context;
  return lab !== undefined && listed >= lab ? lab : listed;
}

function chatOperation(model: NagaModel) {
  return model.operations.find((operation) => operation.operation === "chat");
}

// The 5m write is `cache_write_input_token`, the 1h write `cache_write_1h_input_token`
// (https://docs.naga.ac/build/billing). A file that declares TTL prices keeps its
// TTL keys: each one the list prices is updated, the others are kept.
export function cacheWrite(model: NagaModel, file: Record<string, unknown> | undefined) {
  const short = price(model, "cache_write_input_token");
  if (short === undefined) return undefined;
  const long = price(model, "cache_write_1h_input_token");
  const current = CostV2.safeParse(file?.cost).data?.text?.input?.cache?.write;
  if (current === undefined || typeof current !== "object") return short;
  return Object.fromEntries(
    Object.entries(current).map(([ttl, value]) => [ttl, ttl === "1h" ? (long ?? value) : short]),
  );
}

// The published price of a meter is its `price`: the route NagaAI tries first
// and the whole price of a `service_tier: "flex"` request. A row may also carry
// `max_price`, the most a default request pays when a dearer route answers
// (https://docs.naga.ac/build/billing); it is not written.
// A row with conditions (a price for one operation, a context tier) needs an
// override the file doesn't have, so such a model fails until it is mapped.
export function price(model: NagaModel, meter: string) {
  const rows = model.pricing
    .map((row) => PriceRow.safeParse(row).data)
    .filter((row): row is NagaPriceRow => row !== undefined && row.meter === meter && row.unit === "token");
  if (rows.some((row) => Object.keys(row.conditions ?? {}).length > 0)) {
    throw new Error(`NagaAI model ${model.id} has a conditional ${meter} price; map it to an override first`);
  }
  const row = rows[0];
  return row === undefined ? undefined : Math.round(Number(row.price) * 1e15) / 1e9;
}
