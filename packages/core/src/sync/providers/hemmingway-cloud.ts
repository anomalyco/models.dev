import { z } from "zod";

import type { ExistingModel, SyncProvider, SyncedModel } from "../index.js";
import { factorBaseModel } from "./openrouter.js";

const API_ENDPOINT = "https://cloud.hemmingway.io/v1/models";

const DecimalString = z.string().regex(/^\d+(?:\.\d+)?(?:e[-+]?\d+)?$/i);

const HemmingwayCloudPricing = z
  .object({
    prompt: DecimalString.nullable().optional(),
    cached_prompt: DecimalString.nullable().optional(),
    completion: DecimalString.nullable().optional(),
    input_per_million_usd: z.number().nonnegative().nullable().optional(),
    cached_input_per_million_usd: z.number().nonnegative().nullable().optional(),
    output_per_million_usd: z.number().nonnegative().nullable().optional(),
  })
  .passthrough();

export const HemmingwayCloudModel = z
  .object({
    id: z.string().min(1),
    object: z.literal("model").optional(),
    owned_by: z.string().optional(),
    name: z.string().min(1),
    description: z.string().optional(),
    coming_soon: z.boolean().default(false),
    context_length: z.number().int().positive().nullable().optional(),
    max_output_tokens: z.number().int().positive().nullable().optional(),
    modalities: z.array(z.string()).default(["text"]),
    pricing: HemmingwayCloudPricing.nullable().optional(),
  })
  .passthrough();

export const HemmingwayCloudResponse = z
  .object({
    object: z.literal("list"),
    data: z.array(HemmingwayCloudModel),
  })
  .passthrough()
  .refine(
    (response) => new Set(response.data.map((model) => model.id)).size === response.data.length,
    "Hemmingway Cloud returned duplicate model IDs",
  );

export type HemmingwayCloudModel = z.infer<typeof HemmingwayCloudModel>;

type Modality = "text" | "audio" | "image" | "video" | "pdf";
const ALLOWED_MODALITIES = new Set<Modality>(["text", "audio", "image", "video", "pdf"]);
const MODALITY_ORDER: Modality[] = ["text", "image", "audio", "video", "pdf"];

/**
 * Hemmingway Cloud's `/v1/models` is authoritative for live availability,
 * display names, context/output limits, modalities, and USD/MTok pricing,
 * while hand-authored TOMLs supply `base_model`, reasoning controls, `cache`,
 * `release_date`, `knowledge`, lab image MIME types, and `[api.*]` tables.
 * Unseen priced models open missing-model notices/issues (`skipCreates`),
 * `coming_soon` and unpriced rows are excluded, and retired models are removed.
 */
export const hemmingwayCloud = {
  id: "hemmingway-cloud",
  name: "Hemmingway Cloud",
  modelsDir: "providers/hemmingway-cloud/models",
  skipCreates: true,
  deleteMissing: true,
  sourceID(model) {
    return isSyncableModel(model) ? model.id : undefined;
  },
  skippedNotice(ids) {
    if (ids.length === 0) return [];
    return [
      `${ids.length} Hemmingway Cloud models have no local catalog file and require hand-authored metadata/controls: ${ids.map((id) => `\`${id}\``).join(", ")}`,
    ];
  },
  async fetchModels() {
    return fetchHemmingwayCloudModels();
  },
  parseModels(raw) {
    const available = HemmingwayCloudResponse.parse(raw).data.filter(isSyncableModel);
    if (available.length === 0) {
      throw new Error("Hemmingway Cloud returned no available priced models; refusing to sync an empty catalog");
    }
    return available;
  },
  translateModel(model, context) {
    if (!isSyncableModel(model)) return undefined;
    const existing = context.existing(model.id);
    const authored = context.authored(model.id);
    if (existing === undefined || authored === undefined) return undefined;
    return {
      id: model.id,
      model: buildHemmingwayCloudModel(model, existing, authored),
    };
  },
} satisfies SyncProvider<HemmingwayCloudModel>;

export async function fetchHemmingwayCloudModels(fetcher: typeof fetch = fetch) {
  const response = await fetcher(API_ENDPOINT);
  if (!response.ok) {
    throw new Error(`Hemmingway Cloud models request failed: ${response.status} ${response.statusText}`);
  }
  return response.json();
}

function perMillion(value: string | null | undefined): number | undefined {
  if (value === null || value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return undefined;
  return Math.round(parsed * 1_000_000 * 1e6) / 1e6;
}

function resolvePrices(pricing: HemmingwayCloudModel["pricing"]) {
  if (pricing == null) return undefined;
  const input = pricing.input_per_million_usd ?? perMillion(pricing.prompt);
  const output = pricing.output_per_million_usd ?? perMillion(pricing.completion);
  if (input == null || output == null) return undefined;
  const cacheRead = pricing.cached_input_per_million_usd ?? perMillion(pricing.cached_prompt);
  return {
    input,
    output,
    ...(cacheRead == null ? {} : { cacheRead }),
  };
}

function isSyncableModel(model: HemmingwayCloudModel) {
  return !model.coming_soon
    && model.context_length != null
    && resolvePrices(model.pricing) !== undefined;
}

function normalizeModalities(values: string[]): Modality[] {
  const mapped = values
    .map((value) => value.toLowerCase())
    .map((value) => (value === "file" ? "pdf" : value))
    .filter((value): value is Modality => ALLOWED_MODALITIES.has(value as Modality));
  const unique = [...new Set(mapped.length > 0 ? mapped : (["text"] as Modality[]))];
  if (!unique.includes("text")) unique.unshift("text");
  return unique.sort((a, b) => MODALITY_ORDER.indexOf(a) - MODALITY_ORDER.indexOf(b));
}

export function buildHemmingwayCloudModel(
  model: HemmingwayCloudModel,
  existing: ExistingModel,
  authored: ExistingModel,
): SyncedModel {
  const prices = resolvePrices(model.pricing);
  if (prices === undefined || model.context_length == null) {
    throw new Error(`Hemmingway Cloud model ${model.id} is missing required pricing or context_length`);
  }

  const input = normalizeModalities(model.modalities);
  const output = existing.modalities?.output ?? ["text"];
  const attachment = input.some((value) => value !== "text");
  const limit = {
    ...authored.limit,
    context: model.context_length,
    ...(model.max_output_tokens == null ? {} : { output: model.max_output_tokens }),
  };
  const cost = {
    ...authored.cost,
    input: prices.input,
    output: prices.output,
    cache_read: prices.cacheRead,
  };

  const { id: _id, base_model: baseModel, base_model_omit: baseModelOmit, ...preserved } = authored;
  const values = {
    ...preserved,
    name: model.name,
    attachment,
    modalities: { input, output },
    limit,
    cost,
  };

  if (baseModel !== undefined) {
    return factorBaseModel(baseModel, values, limit, baseModelOmit);
  }
  return values as SyncedModel;
}
