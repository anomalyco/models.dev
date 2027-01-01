import { readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";

import type { ExistingModel, SyncedFullModel, SyncedModel, SyncProvider } from "../index.js";
import { factorBaseModel, rawLabModel } from "./openrouter.js";

const API_ENDPOINT = "https://api.aesoteric.ai/models";
const TOKENS_PER_PRICING_UNIT = 1_000_000;

const EFFORT_ORDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
type EffortLevel = (typeof EFFORT_ORDER)[number];

const TokenPrice = z.string().trim().min(1).refine(
  (value) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed >= 0;
  },
  "Expected a finite nonnegative token price",
);

const AesotericPricing = z.object({
  prompt: TokenPrice,
  completion: TokenPrice,
  input_cache_read: TokenPrice.optional(),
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
  data: z.array(AesotericModel)
    .min(1, "Aesoteric returned an empty catalog; refusing to touch local models")
    .refine(
      (models) => new Set(models.map((model) => model.id.toLowerCase())).size === models.length,
      "Aesoteric returned duplicate model IDs",
    ),
}).passthrough();

export type AesotericModel = z.infer<typeof AesotericModel>;

/**
 * Syncs existing Aesoteric models against the public catalog at
 * https://api.aesoteric.ai/models (pricing, limits, supported_parameters
 * capabilities, reasoning effort/default, and standalone descriptions). New
 * models are not auto-created because the public catalog omits release dates,
 * model families, open-weights status, and image MIME types; skipCreates opens
 * deduped missing-model issues for them instead. Local models missing from the
 * catalog are retained and reported (deleteMissing: false) so a single-model
 * rotation never empties providers/aesoteric/models/ before the replacement is
 * authored.
 */
export const aesoteric = {
  id: "aesoteric",
  name: "Aesoteric",
  modelsDir: "providers/aesoteric/models",
  skipCreates: true,
  deleteMissing: false,
  sourceID(model) {
    return model.id;
  },
  skippedNotice(ids) {
    if (ids.length === 0) return [];
    return [
      `${ids.length} Aesoteric models were not created because the public catalog omits release dates, model families, open-weights status, and image MIME types.`,
      `Skipped remote IDs: ${ids.map((id) => `\`${id}\``).join(", ")}`,
    ];
  },
  missingNotice(paths) {
    if (paths.length === 0) return [];
    return [
      `${paths.length} local Aesoteric models are missing from the public catalog and were retained; a human removes retired models: ${paths.map((item) => `\`${item}\``).join(", ")}`,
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
    const authored = context.authored(model.id);
    const v2 = context.v2?.(model.id);
    const synced = buildAesotericModel(model, existing, authored, v2, context.catalogRoot);
    const v2Set = aesotericV2Set(model, existing, v2, context.catalogRoot);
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
  const trimmed = value.trim();
  if (trimmed === "") return undefined;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0) return undefined;
  return roundPrice(parsed * TOKENS_PER_PRICING_UNIT);
}

function sortedEfforts(raw: string[] | undefined): EffortLevel[] {
  if (raw === undefined || raw.length === 0) return [];
  const allowed = new Set(raw);
  return EFFORT_ORDER.filter((level) => allowed.has(level));
}

function labTopP(baseModel: string | undefined, catalogRoot?: string): boolean | undefined {
  if (baseModel === undefined) return undefined;
  let doc: Record<string, unknown> | undefined;
  if (catalogRoot !== undefined) {
    try {
      doc = Bun.TOML.parse(
        readFileSync(path.join(catalogRoot, "models", `${baseModel}.toml`), "utf8"),
      ) as Record<string, unknown>;
    } catch {
      doc = undefined;
    }
  }
  doc ??= rawLabModel(baseModel);
  const capabilities = doc?.capabilities;
  if (capabilities === null || typeof capabilities !== "object") return undefined;
  const topP = (capabilities as Record<string, unknown>).top_p;
  return typeof topP === "boolean" ? topP : undefined;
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

function aesotericV2Set(
  model: AesotericModel,
  existing: ExistingModel,
  v2?: Record<string, unknown>,
  catalogRoot?: string,
): Record<string, unknown> | undefined {
  const v2Set: Record<string, unknown> = {};

  // The v1 view collapses MIME types to generic kinds, which can factor a
  // hand-authored format list away against the lab file; preserve it verbatim.
  if (v2?.modalities !== undefined) {
    v2Set.modalities = v2.modalities;
  }

  const efforts = sortedEfforts(model.reasoning?.supported_efforts);
  const reasoningSupported = efforts.length > 0 || model.reasoning?.mandatory === true
    ? true
    : existing.reasoning;
  if (reasoningSupported && model.reasoning !== undefined) {
    const defaultEffort = model.reasoning.default_effort;
    if (
      typeof defaultEffort === "string"
      && (efforts as readonly string[]).includes(defaultEffort)
    ) {
      v2Set["capabilities.reasoning.default"] = { type: "effort", value: defaultEffort };
    } else if (efforts.length > 0 || defaultEffort === null) {
      v2Set["capabilities.reasoning.default"] = (current: unknown) =>
        current !== null
          && typeof current === "object"
          && (current as { type?: unknown }).type === "effort"
          ? undefined
          : current;
    }
  }

  if (model.supported_parameters !== undefined) {
    const params = new Set(model.supported_parameters);
    const hasTopP = params.has("top_p");
    const baseModel = existing.base_model;
    if (baseModel === undefined) {
      v2Set["capabilities.top_p"] = hasTopP;
    } else {
      const inheritedTopP = labTopP(baseModel, catalogRoot);
      v2Set["capabilities.top_p"] = inheritedTopP !== undefined && hasTopP === inheritedTopP
        ? () => undefined
        : hasTopP;
    }
    v2Set["capabilities.stream_usage"] = params.has("stream_options") ? true : () => undefined;
  }

  return Object.keys(v2Set).length === 0 ? undefined : v2Set;
}

export function buildAesotericModel(
  model: AesotericModel,
  existing: ExistingModel,
  authored?: ExistingModel,
  v2?: Record<string, unknown>,
  catalogRoot?: string,
): SyncedModel {
  const input = perMillion(model.pricing.prompt);
  const output = perMillion(model.pricing.completion);
  if (input === undefined || output === undefined) {
    throw new Error(`Aesoteric model ${model.id} has invalid prompt/completion pricing`);
  }
  const hasCacheRead = model.pricing.input_cache_read !== undefined;
  const cacheRead = hasCacheRead ? perMillion(model.pricing.input_cache_read) : undefined;
  if (hasCacheRead && cacheRead === undefined) {
    throw new Error(`Aesoteric model ${model.id} has invalid input_cache_read pricing`);
  }

  const { base_model: baseModel, base_model_omit: baseModelOmit, ...current } = existing;
  const { cache_read: _staleCacheRead, ...existingCost } = existing.cost ?? {};
  const cost = {
    ...existingCost,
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

  if (baseModel === undefined) return values;

  const modelsDir = catalogRoot === undefined ? undefined : path.join(catalogRoot, "models");
  const factored = factorBaseModel(baseModel, values, limit, baseModelOmit, modelsDir);
  // Keep authored v1 modalities alongside v2Set.modalities so a base_model file
  // with custom MIME formats (e.g. image/avif) stays consistent with v1 round-trip.
  if (factored.modalities === undefined && authored?.modalities !== undefined && v2?.modalities !== undefined) {
    return { ...factored, modalities: authored.modalities };
  }
  return factored;
}
