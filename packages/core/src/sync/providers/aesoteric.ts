import { z } from "zod";

import type { ExistingModel, SyncedFullModel, SyncedModel, SyncProvider } from "../index.js";
import { factorBaseModel } from "./openrouter.js";

const API_ENDPOINT = "https://api.aesoteric.ai/models";
const TOKENS_PER_PRICING_UNIT = 1_000_000;

const EFFORT_ORDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
type EffortLevel = (typeof EFFORT_ORDER)[number];

const AesotericPricing = z.object({
  prompt: z.string().min(1),
  completion: z.string().min(1),
  input_cache_read: z.string().optional(),
}).passthrough();

const AesotericArchitecture = z.object({
  input_modalities: z.array(z.string()).optional(),
  output_modalities: z.array(z.string()).optional(),
}).passthrough();

const AesotericReasoning = z.object({
  supported_efforts: z.array(z.string()).optional(),
  default_effort: z.string().nullable().optional(),
  mandatory: z.boolean().optional(),
}).passthrough();

export const AesotericModel = z.object({
  id: z.string().min(1),
  object: z.literal("model"),
  description: z.string().min(1).optional(),
  pricing: AesotericPricing,
  supported_parameters: z.array(z.string()).optional(),
  context_length: z.number().int().positive(),
  max_completion_tokens: z.number().int().positive(),
  architecture: AesotericArchitecture.optional(),
  reasoning: AesotericReasoning.optional(),
}).passthrough();

export const AesotericResponse = z.object({
  object: z.literal("list"),
  data: z.array(AesotericModel).min(1, "Aesoteric returned an empty catalog; refusing to touch local models"),
}).passthrough();

export type AesotericModel = z.infer<typeof AesotericModel>;

/**
 * Syncs existing Aesoteric models against the public catalog at
 * https://api.aesoteric.ai/models (pricing, limits, supported_parameters
 * capabilities, and reasoning effort/default) and removes models no longer
 * listed. New models are not auto-created because the public catalog omits
 * release dates, model families, open-weights status, and image MIME types;
 * skipCreates opens deduped missing-model issues for them instead.
 */
export const aesoteric = {
  id: "aesoteric",
  name: "Aesoteric",
  modelsDir: "providers/aesoteric/models",
  skipCreates: true,
  sourceID(model) {
    return model.id;
  },
  skippedNotice(ids) {
    if (ids.length === 0) return [];
    return [
      `${ids.length} Aesoteric models were not created because the public catalog omits release dates, model families, and image MIME types.`,
      `Skipped remote IDs: ${ids.map((id) => `\`${id}\``).join(", ")}`,
    ];
  },
  async fetchModels() {
    return fetchAesotericModels();
  },
  parseModels(raw) {
    return AesotericResponse.parse(raw).data;
  },
  translateModel(model, context) {
    const existing = context.existing(model.id);
    if (existing === undefined) return undefined;
    const synced = buildAesotericModel(model, existing);
    const v2Set = aesotericV2Set(model);
    return {
      id: model.id,
      model: synced,
      ...(v2Set === undefined ? {} : { v2Set }),
    };
  },
} satisfies SyncProvider<AesotericModel>;

export async function fetchAesotericModels(fetcher: typeof fetch = fetch) {
  const response = await fetcher(API_ENDPOINT, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) {
    throw new Error(`Aesoteric models request failed: ${response.status} ${response.statusText}`);
  }
  return AesotericResponse.parse(await response.json());
}

function roundPrice(value: number): number {
  return Number(value.toFixed(6));
}

function perMillion(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return undefined;
  return roundPrice(parsed * TOKENS_PER_PRICING_UNIT);
}

function sortedEfforts(raw: string[] | undefined): EffortLevel[] {
  if (raw === undefined || raw.length === 0) return [];
  const allowed = new Set(raw);
  return EFFORT_ORDER.filter((level) => allowed.has(level));
}

function aesotericReasoningOptions(model: AesotericModel, existing: ExistingModel) {
  const efforts = sortedEfforts(model.reasoning?.supported_efforts);
  if (efforts.length === 0) return existing.reasoning_options;
  const hasNone = efforts.includes("none");
  const preserved = (existing.reasoning_options ?? []).filter((option) => {
    if (option.type === "effort") return false;
    if (hasNone && option.type === "toggle") return false;
    return true;
  });
  return [{ type: "effort" as const, values: efforts }, ...preserved];
}

function aesotericV2Set(model: AesotericModel): Record<string, unknown> | undefined {
  const v2Set: Record<string, unknown> = {};
  const efforts = sortedEfforts(model.reasoning?.supported_efforts);
  const defaultEffort = model.reasoning?.default_effort;
  if (
    typeof defaultEffort === "string"
    && (efforts as readonly string[]).includes(defaultEffort)
  ) {
    v2Set["capabilities.reasoning.default"] = { type: "effort", value: defaultEffort };
  }
  if (model.supported_parameters !== undefined) {
    const params = new Set(model.supported_parameters);
    if (params.has("top_p")) v2Set["capabilities.top_p"] = true;
    if (params.has("stream_options")) v2Set["capabilities.stream_usage"] = true;
  }
  return Object.keys(v2Set).length === 0 ? undefined : v2Set;
}

export function buildAesotericModel(
  model: AesotericModel,
  existing: ExistingModel,
): SyncedModel {
  const input = perMillion(model.pricing.prompt);
  const output = perMillion(model.pricing.completion);
  if (input === undefined || output === undefined) {
    throw new Error(`Aesoteric model ${model.id} has invalid prompt/completion pricing`);
  }
  const cacheRead = perMillion(model.pricing.input_cache_read);

  const { base_model: baseModel, base_model_omit: baseModelOmit, ...current } = existing;
  const cost = {
    ...existing.cost,
    input,
    output,
    ...(cacheRead === undefined ? {} : { cache_read: cacheRead }),
  };
  const context = model.context_length;
  const maxOutput = Math.min(model.max_completion_tokens, context);
  const limit = {
    ...existing.limit,
    context,
    output: maxOutput,
  };

  const efforts = sortedEfforts(model.reasoning?.supported_efforts);
  const reasoning = efforts.length > 0 || model.reasoning?.mandatory === true
    ? true
    : existing.reasoning;
  const reasoningOptions = reasoning ? aesotericReasoningOptions(model, existing) : undefined;

  const params = model.supported_parameters === undefined
    ? undefined
    : new Set(model.supported_parameters);

  const values = {
    ...current,
    ...(baseModel === undefined && model.description !== undefined ? { description: model.description } : {}),
    reasoning,
    ...(reasoningOptions === undefined ? {} : { reasoning_options: reasoningOptions }),
    ...(params === undefined
      ? {}
      : {
          tool_call: params.has("tools"),
          structured_output: params.has("structured_outputs"),
          temperature: params.has("temperature"),
        }),
    cost,
    limit,
  } as SyncedFullModel;

  return baseModel === undefined
    ? values
    : factorBaseModel(baseModel, values, limit, baseModelOmit);
}
