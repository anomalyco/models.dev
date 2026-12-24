import { z } from "zod";

import type { SyncProvider, SyncedModel } from "../index.js";
import { modelV2ToV1 } from "../../translate.js";

const API_ENDPOINT = "https://api.saygm.com/v1/models";
const NDOLLARS_PER_DOLLAR = 1_000_000_000;

const NanoDollars = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

// Every dimension is optional: media rows price per image or per video second
// and carry no token prices. Unknown dimensions pass through untouched.
const Dimensions = z.record(z.string(), NanoDollars);

// SayGM routes each request to one of several competing operators, so a call
// can settle anywhere between `floor` and `route_ceiling`. The catalog
// publishes `route_ceiling`, the highest eligible offer and so the most a
// request can cost; `pricing` is the optimistic cheapest offer and is not read.
const PriceRange = z.object({
  unit: z.string(),
  currency: z.literal("USD"),
  route_ceiling: z.object({
    basis: z.literal("highest_eligible_offer"),
    dimensions: Dimensions,
  }).passthrough().optional(),
}).passthrough();

export const SaygmModel = z.object({
  id: z.string().min(1),
  available: z.boolean(),
  api_shapes: z.array(z.string()),
  price_range: PriceRange.optional(),
}).passthrough();

export const SaygmResponse = z.object({ data: z.array(SaygmModel) }).passthrough();

export type SaygmModel = z.infer<typeof SaygmModel>;

export const saygm = {
  id: "saygm",
  name: "SayGM",
  modelsDir: "providers/saygm/models",
  // Reasoning controls, cache kinds, limits and API tables come from live
  // probes and the lab entries, not from this list, so a created file would be
  // a guess. New ids are reported for a human to author.
  skipCreates: true,
  trackMissingModels: true,
  // The list is unauthenticated and an empty `data` passes the schema; one
  // truncated 200 must not delete the reviewed files. A model that leaves the
  // list, or is listed as unavailable, is retained and reported.
  deleteMissing: false,
  sourceID(model) {
    return model.available ? model.id : undefined;
  },
  skippedNotice(ids) {
    if (ids.length === 0) return [];
    return [
      `${ids.length} SayGM models have no local catalog file and were not created; author them from the lab entry and a live probe: ${ids.map((id) => `\`${id}\``).join(", ")}`,
    ];
  },
  missingNotice(paths) {
    if (paths.length === 0) return [];
    return [
      `${paths.length} local SayGM models are missing from the list or listed as unavailable, and were retained; a human removes retired models: ${paths.map((item) => `\`${item}\``).join(", ")}`,
    ];
  },
  async fetchModels() {
    return fetchSaygmModels();
  },
  parseModels(raw) {
    return SaygmResponse.parse(raw).data;
  },
  translateModel(model, context) {
    if (!model.available) return undefined;
    const authored = context.authored(model.id);
    const doc = context.v2?.(model.id);
    if (authored === undefined || doc === undefined) return undefined;
    const notices: string[] = [];
    const cost = patchCost(model, doc.cost, notices);
    if (cost === undefined) return { id: model.id, model: authored as SyncedModel, notices };
    // The v1 view of the patched prices, so the runner's own check that the
    // written file reproduces the synced fields holds.
    const v1 = modelV2ToV1({ ...doc, cost, id: model.id }) as { cost?: unknown };
    return {
      id: model.id,
      model: { ...authored, cost: v1.cost } as SyncedModel,
      v2Set: { cost },
      notices,
    };
  },
} satisfies SyncProvider<SaygmModel>;

export async function fetchSaygmModels(fetcher: typeof fetch = fetch) {
  const response = await fetcher(API_ENDPOINT);
  if (!response.ok) {
    throw new Error(`SayGM models request failed: ${response.status} ${response.statusText}`);
  }
  return response.json();
}

type Table = Record<string, unknown>;

// Rewrites the prices the file already authors with the route ceiling and adds
// none: which dimensions a model is billed on (an audio price on an image
// model, a cache write on a host without explicit caching) is a reviewed
// choice. A dimension the list omits keeps its authored value. Returns
// undefined when the row carries no token route ceiling.
export function patchCost(model: SaygmModel, current: unknown, notices: string[] = []): Table | undefined {
  const range = model.price_range;
  const dims = range?.route_ceiling?.dimensions;
  if (range === undefined || dims === undefined || range.unit !== "ndollars_per_mtok") return undefined;
  if (current === null || typeof current !== "object") return undefined;
  const cost = structuredClone(current) as Table;
  const text = table(cost.text);
  const input = table(text?.input);
  const output = table(text?.output);

  set(input, "price", dims.input_per_mtok_ndollars);
  set(output, "price", dims.output_per_mtok_ndollars);
  patchCache(table(input?.cache), dims, "");

  const threshold = dims.long_context_threshold_tokens;
  const overrides = [input, output].flatMap((side) => contextOverrides(side));
  if (threshold !== undefined && overrides.length === 0) {
    notices.push(`${model.id}: SayGM prices context above ${threshold} tokens separately, but the file has no context override; add it by hand`);
  }
  for (const override of overrides) {
    const gt = table(table(override.when)?.context)?.gt;
    if (threshold === undefined || gt !== threshold) {
      notices.push(`${model.id}: the file's context override at ${gt} tokens does not match SayGM's ${threshold ?? "flat"} pricing; left as authored`);
    }
  }
  const atThreshold = (side: Table | undefined) =>
    contextOverrides(side).filter((item) => threshold !== undefined && table(table(item.when)?.context)?.gt === threshold);
  for (const override of atThreshold(input)) {
    set(override, "price", dims.long_context_input_per_mtok_ndollars);
    patchCache(table(override.cache), dims, "long_context_");
  }
  for (const override of atThreshold(output)) {
    set(override, "price", dims.long_context_output_per_mtok_ndollars);
  }

  set(table(table(cost.audio)?.input), "price", dims.audio_input_per_mtok_ndollars);
  set(table(table(cost.audio)?.output), "price", dims.audio_output_per_mtok_ndollars);
  set(table(table(cost.image)?.input), "price", dims.image_input_per_mtok_ndollars);
  set(table(table(cost.image)?.output), "price", dims.image_output_per_mtok_ndollars);
  return cost;
}

function patchCache(cache: Table | undefined, dims: Record<string, number>, prefix: string) {
  if (cache === undefined) return;
  set(cache, "read", dims[`${prefix}cache_read_per_mtok_ndollars`]);
  // One write price is the five-minute rate when SayGM quotes both TTLs.
  const fiveMinutes = dims[`${prefix}cache_write_5m_per_mtok_ndollars`] ?? dims[`${prefix}cache_write_per_mtok_ndollars`];
  const write = table(cache.write);
  if (write === undefined) {
    set(cache, "write", fiveMinutes);
    return;
  }
  set(write, "5m", fiveMinutes);
  set(write, "1h", dims[`${prefix}cache_write_1h_per_mtok_ndollars`]);
}

function contextOverrides(side: Table | undefined): Table[] {
  const overrides = side?.overrides;
  if (!Array.isArray(overrides)) return [];
  return overrides.filter((item): item is Table => table(table(table(item)?.when)?.context) !== undefined);
}

// Overwrites an authored number only; a key the file does not author stays absent.
function set(node: Table | undefined, key: string, ndollars: number | undefined) {
  if (node === undefined || ndollars === undefined || typeof node[key] !== "number") return;
  node[key] = ndollars / NDOLLARS_PER_DOLLAR;
}

function table(value: unknown): Table | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Table) : undefined;
}
