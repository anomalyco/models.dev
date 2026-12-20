import { z } from "zod";

import { batchV2Set } from "../batch.js";
import type { ExistingModel, SyncProvider, SyncedFullModel, SyncedModel } from "../index.js";
import { exactInputTypes } from "../mime.js";
import { weightsIndex, weightsMatch } from "../weights.js";
import { factorBaseModel, rawLabModel, resolveCanonicalBaseModel, resolveModelMetadataBaseModel } from "./openrouter.js";

// EmpirioLabs exposes a public, unauthenticated OpenAI-compatible model
// catalog, so no API key is needed or used for this sync.
const API_ENDPOINT = "https://api.empiriolabs.ai/v1/models";

// Keep this for slugs that cannot be derived from a lab filename.
// Family prefixes, version-dot slugs, unique filenames, and dated/version
// suffixes are resolved automatically by resolveEmpiriolabsBaseModel.
const CANONICAL_BASE_MODELS: Record<string, string> = {
  // Same base as providers/zhipuai/models/glm-4.6v-flashx.toml.
  "glm-4-6v-flashx": "zhipuai/glm-4.6v-flash",
  "mistral-medium-3": "mistral/mistral-medium-2505",
  "mistral-small-3-1": "mistral/mistral-small-3.1-24b-instruct",
  "mistral-small-4": "mistral/mistral-small-2603",
  "nova-lite-1-0": "amazon/nova-lite-v1",
  "nova-micro-1-0": "amazon/nova-micro-v1",
  "nova-pro-1-0": "amazon/nova-pro-v1",
  "nova-lite-2": "amazon/nova-2-lite-v1",
};

const EmpiriolabsParameter = z
  .object({
    name: z.string(),
    type: z.string().optional(),
    options: z.array(z.string()).optional(),
    min: z.number().optional(),
    max: z.number().optional(),
  })
  .passthrough();

const EmpiriolabsPricingTier = z
  .object({
    request: z.string().optional(),
    prompt: z.string().optional(),
    completion: z.string().optional(),
    input_cache_read: z.string().optional(),
    min_context: z.number().nullable().optional(),
  })
  .passthrough();

// Pricing is returned either as a single tier object or as an array of tier
// objects (tiered/context-priced models). Accept both shapes.
const EmpiriolabsPricing = z.union([
  z.array(EmpiriolabsPricingTier),
  EmpiriolabsPricingTier,
]);

const EmpiriolabsModel = z
  .object({
    id: z.string(),
    hugging_face_id: z.string().nullish(),
    display_name: z.string().optional(),
    name: z.string().optional(),
    description: z.string().optional(),
    category: z.string().optional(),
    context_length: z.number().nullable().optional(),
    context_window: z.number().nullable().optional(),
    max_output_tokens: z.number().nullable().optional(),
    model_released_at: z.string().nullable().optional(),
    deprecated: z.boolean().nullable().optional(),
    pricing: EmpiriolabsPricing.optional(),
    pricing_rows: z.array(z.object({ label: z.string().optional() }).passthrough()).nullish(),
    batch_supported: z.string().nullish(),
    batch_discount_pct: z.number().nullish(),
    capabilities: z.record(z.unknown()).optional(),
    features: z.array(z.string()).optional(),
    structured_output: z.string().nullable().optional(),
    input_modalities: z.array(z.string()).optional(),
    output_modalities: z.array(z.string()).optional(),
    supported_parameters: z.array(EmpiriolabsParameter).optional(),
  })
  .passthrough();

const EmpiriolabsResponse = z
  .object({
    data: z.array(EmpiriolabsModel),
  })
  .passthrough();

export type EmpiriolabsModel = z.infer<typeof EmpiriolabsModel>;

// CostV2 has no per-request unit. Keep these out of both the catalog
// and missing-model reports, without hiding genuinely free token models.
function requestOnly(model: EmpiriolabsModel) {
  if (!model.pricing) return false;
  const tiers = Array.isArray(model.pricing) ? model.pricing : [model.pricing];
  return tiers.length > 0 && tiers.every((tier) =>
    tier.prompt === "0" && tier.completion === "0" && Number(tier.request) > 0
  );
}

function syncID(model: EmpiriolabsModel) {
  return requestOnly(model) ? undefined : model.id;
}

// input_cache_read alone can just repeat the input price. A dedicated
// pricing row also covers free cache reads without a feature tag.
function supportsCache(model: EmpiriolabsModel) {
  return model.features?.includes("cache") || model.features?.includes("prompt_cache")
    || model.pricing_rows?.some(({ label }) => /^(implicit cache read|cached input)$/i.test(label ?? "")) === true;
}

export const empiriolabs = {
  id: "empiriolabs",
  name: "EmpirioLabs AI",
  modelsDir: "providers/empiriolabs/models",
  sourceID: syncID,
  missingModelID: syncID,
  sourceNotices(models) {
    return models.filter(requestOnly).map(({ id }) =>
      "`" + id + "` uses per-request billing, which CostV2 cannot represent. "
        + "The sync excludes this ID and removes any previous listing to avoid stale token prices."
    );
  },
  skippedNotice(ids) {
    if (ids.length === 0) return [];
    return [
      `${ids.length} EmpirioLabs AI models returned by the API were not created because they lacked a lab match or a context limit. `
        + "Existing models and canonical matches are still updated from API-authoritative fields.",
      `Skipped remote IDs: ${ids.map((id) => `\`${id}\``).join(", ")}`,
    ];
  },
  async fetchModels() {
    const response = await fetch(API_ENDPOINT);
    if (!response.ok) {
      throw new Error(`EmpirioLabs request failed: ${response.status} ${response.statusText}`);
    }
    return response.json();
  },
  parseModels(raw) {
    // Text chat models only. Skip non-text categories (image, video, audio,
    // 3D, research, tools) and regional/capability variant lanes (id has ":").
    return EmpiriolabsResponse.parse(raw).data.filter(
      (model) => (model.category ?? "").toLowerCase() === "text" && !model.id.includes(":"),
    );
  },
  translateModel(model, context) {
    if (requestOnly(model)) return undefined;
    const existing = context.existing(model.id);
    const baseModel = existing?.base_model ?? resolveEmpiriolabsBaseModel(model.id, model.hugging_face_id);
    if (existing === undefined && baseModel === undefined) return undefined;
    const built = buildEmpiriolabsModel(model, existing, baseModel);
    // A model with no resolvable context window cannot produce a valid TOML
    // (limit.context is required), so skip it rather than fail the whole sync.
    if (built === undefined) return undefined;
    // The catalog flags prompt caching per model but not the mechanism
    // (implicit or explicit, TTLs), so a file's cache kinds are kept and
    // otherwise assumed implicit.
    const v2Set: Record<string, unknown> = {};
    const unsupported: string[] = [];
    // A new kind (e.g. PDF) must not collapse the lab formats for the other inputs.
    if (model.input_modalities && baseModel) v2Set["modalities.input"] = exactInputTypes(baseModel);
    if (supportsCache(model)) {
      v2Set["capabilities.cache"] = (current: unknown) =>
        current !== null && typeof current === "object" ? current : { implicit: true };
    } else if (model.features !== undefined) {
      unsupported.push("capabilities.cache");
    }

    if (model.supported_parameters !== undefined && baseModel !== undefined) {
      const lab = rawLabModel(baseModel)?.capabilities as Record<string, unknown> | undefined;
      for (const key of ["top_p", "top_k"]) {
        const supported = model.supported_parameters.some((parameter) => parameter.name === key);
        v2Set[`capabilities.${key}`] = lab?.[key] === supported ? undefined : supported;
      }
    }

    if (model.batch_supported === null) {
      Object.assign(v2Set, batchV2Set(undefined));
      unsupported.push("capabilities.batch");
    } else if (model.batch_supported === "batch") {
      const pct = model.batch_discount_pct;
      if (pct != null && pct >= 0 && pct <= 100) {
        Object.assign(v2Set, batchV2Set(pct === 0 ? undefined : { text: (100 - pct) / 100 }));
      }
      v2Set["capabilities.batch"] = true;
    }

    return {
      id: model.id,
      unsupported,
      model: built,
      header: reasoningHeader(built.reasoning_options),
      v2Set: Object.keys(v2Set).length > 0 ? v2Set : undefined,
    };
  },
} satisfies SyncProvider<EmpiriolabsModel>;

type Modality = "text" | "audio" | "image" | "video" | "pdf";
type EffortValue =
  | "none"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max"
  | "default";

const EFFORT_VALUES: EffortValue[] = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "default",
];

function price(value: string | undefined) {
  if (value === undefined) return undefined;
  const number = Number(value);
  // Per-token string converted to a per-1M-token number.
  return Number.isFinite(number) && number >= 0
    ? Math.round(number * 1_000_000_000_000) / 1_000_000
    : undefined;
}

function nonZeroPrice(value: string | undefined) {
  const result = price(value);
  return result !== undefined && result > 0 ? result : undefined;
}

type TierCost = { input: number; output: number; cache_read?: number };

function tierCost(tier: z.infer<typeof EmpiriolabsPricingTier> | undefined, cache: boolean): TierCost | undefined {
  const input = price(tier?.prompt);
  const output = price(tier?.completion);
  if (input === undefined || output === undefined) return undefined;
  const cacheRead = cache ? nonZeroPrice(tier?.input_cache_read) : undefined;
  return { input, output, cache_read: cacheRead };
}

function modalities(values: string[] | undefined, fallback: Modality[]): Modality[] {
  const allowed = new Set<Modality>(["text", "audio", "image", "video", "pdf"]);
  const result = (values ?? [])
    .map((value) => value.toLowerCase())
    .map((value) => (value === "file" || value === "document" ? "pdf" : value))
    .filter((value): value is Modality => allowed.has(value as Modality));
  return [...new Set(result.length > 0 ? result : fallback)];
}

function reasoningOptions(model: EmpiriolabsModel): SyncedModel["reasoning_options"] {
  const params = model.supported_parameters ?? [];
  const options: NonNullable<SyncedModel["reasoning_options"]> = [];
  if (params.some((parameter) => parameter.name === "enable_thinking")) {
    options.push({ type: "toggle" });
  }

  const effort = params.find((parameter) => parameter.name === "reasoning_effort");
  if (effort?.options?.length) {
    const values = effort.options
      .filter((value): value is EffortValue => (EFFORT_VALUES as string[]).includes(value))
      .sort((a, b) => EFFORT_VALUES.indexOf(a) - EFFORT_VALUES.indexOf(b));
    if (values.length > 0) options.push({ type: "effort", values });
  }

  const budget = params.find((parameter) => parameter.name === "thinking_budget");
  if (budget !== undefined) {
    const option: { type: "budget_tokens"; min?: number; max?: number } = { type: "budget_tokens" };
    if (budget.min !== undefined) option.min = budget.min;
    if (budget.max !== undefined) option.max = budget.max;
    options.push(option);
  }
  if (options.some((option) => option.type === "effort" && option.values.includes("none"))) {
    return options.filter((option) => option.type !== "toggle");
  }
  return options;
}

function reasoningHeader(options: SyncedModel["reasoning_options"]) {
  if (!options?.length) return undefined;
  return options.map((option) => {
    if (option.type === "toggle") return "# Toggle: enable_thinking = true|false\n";
    if (option.type === "effort") return `# Effort: reasoning_effort = ${option.values.join("|")}\n`;
    return "# Budget: thinking_budget (integer reasoning tokens)\n";
  }).join("");
}

function parameterOutputLimit(model: EmpiriolabsModel) {
  const parameter = (model.supported_parameters ?? []).find(
    (item) => item.name === "max_tokens" || item.name === "max_completion_tokens",
  );
  return parameter?.max !== undefined && parameter.max > 0 ? parameter.max : undefined;
}

function applyVersionDots(id: string) {
  return id
    .replace(/^(qwen\d+)-(\d+)/, "$1.$2")
    .replace(/^(seed-\d+)-(\d+)/, "$1.$2")
    .replace(/^(muse-[a-z]+)-(\d+)-(\d+)$/, "$1-$2.$3")
    .replace(/^(glm-\d+)-(\d+)/, "$1.$2")
    .replace(/^(kimi-k\d+)-(\d+)/, "$1.$2")
    .replace(/^(minimax-m\d+)-(\d+)/, "$1.$2")
    .replace(/^(mimo-v\d+)-(\d+)/, "$1.$2")
    .replace(/^(deepseek-v\d+)-(\d+)/, "$1.$2")
    .replace(/^(stepaudio-\d+)-(\d+)/, "$1.$2")
    .replace(/^(qwen-audio-\d+)-(\d+)/, "$1.$2")
    .replace(/^(ernie(?:-light-dt)?-\d+)-(\d+)/, "$1.$2")
    .replace(/^(step-\d+)-(\d+)/, "$1.$2");
}

function stripProductSuffixes(id: string) {
  const out: string[] = [];
  if (/-v\d+(-\d+)?$/.test(id)) {
    const dropPatch = id.replace(/-\d+$/, "");
    if (dropPatch !== id) out.push(dropPatch);
    out.push(id.replace(/-v\d+(-\d+)?$/, ""));
  }
  if (/-\d{4}$/.test(id)) out.push(id.replace(/-\d{4}$/, ""));
  return out;
}

function idVariants(id: string) {
  const variants = [id];
  const dotted = applyVersionDots(id);
  if (dotted !== id) variants.push(dotted);
  for (const stripped of stripProductSuffixes(id)) {
    if (!variants.includes(stripped)) variants.push(stripped);
    const strippedDotted = applyVersionDots(stripped);
    if (!variants.includes(strippedDotted)) variants.push(strippedDotted);
  }
  return variants;
}

function prefixesFor(id: string) {
  if (id.startsWith("deepseek-")) return ["deepseek"];
  if (id.startsWith("glm-")) return ["z-ai"];
  if (id.startsWith("kimi-")) return ["moonshotai"];
  if (id.startsWith("minimax-")) return ["minimax"];
  if (id.startsWith("mimo-")) return ["xiaomi"];
  if (id.startsWith("qwen")) return ["qwen"];
  if (id.startsWith("muse-")) return ["meta"];
  if (id.startsWith("seed-")) return ["bytedance-seed"];
  if (id.startsWith("fugu-")) return ["sakana"];
  if (id.startsWith("gemma-")) return ["google"];
  if (id.startsWith("step")) return ["stepfun"];
  if (id.startsWith("mistral-")) return ["mistralai"];
  return [];
}

export function resolveEmpiriolabsBaseModel(id: string, weights?: string | null) {
  const explicit = CANONICAL_BASE_MODELS[id];
  if (explicit !== undefined) return explicit;

  // Prefer the lab's exact weights link over guessing which size or
  // version suffix is safe to strip (e.g. Muse Glimmer 1.5 30B).
  if (weights) {
    const match = weightsMatch(weights, weightsIndex());
    if (match !== undefined) return match;
  }

  for (const variant of idVariants(id)) {
    for (const prefix of prefixesFor(variant)) {
      const resolved = resolveCanonicalBaseModel(`${prefix}/${variant}`);
      if (resolved !== undefined) return resolved;
      if (prefix === "google" && !variant.endsWith("-it")) {
        const instruct = resolveCanonicalBaseModel(`${prefix}/${variant}-it`);
        if (instruct !== undefined) return instruct;
      }
    }
    const unique = resolveModelMetadataBaseModel(variant);
    if (unique !== undefined) return unique;
  }
  return undefined;
}

export function buildEmpiriolabsModel(
  model: EmpiriolabsModel,
  existing: ExistingModel | undefined,
  baseModel = existing?.base_model ?? resolveEmpiriolabsBaseModel(model.id, model.hugging_face_id),
): SyncedModel | undefined {
  const features = new Set(model.features ?? []);
  const capabilities = (model.capabilities ?? {}) as Record<string, unknown>;
  const input = modalities(model.input_modalities, ["text"]);
  const output = modalities(model.output_modalities, ["text"]);
  const attachment = input.some((value) => value !== "text");
  const reasoning =
    capabilities.reasoning === true || features.has("reasoning") || existing?.reasoning === true;
  const toolCall =
    features.has("function_calling") || features.has("tools") || existing?.tool_call === true;
  const structuredOutput = features.has("structured_output") || existing?.structured_output === true;
  const temperature = model.supported_parameters === undefined
    ? existing?.temperature
    : model.supported_parameters.some((parameter) => parameter.name === "temperature");

  const pricingTiers = model.pricing === undefined
    ? []
    : Array.isArray(model.pricing)
    ? [...model.pricing].sort((a, b) => (a.min_context ?? 0) - (b.min_context ?? 0))
    : [model.pricing];
  const cache = supportsCache(model);
  const baseCost = tierCost(pricingTiers[0], cache);
  const contextTiers = pricingTiers
    .slice(1)
    .map((tier) => {
      const tierPricing = tierCost(tier, cache);
      return tierPricing === undefined || tier.min_context === undefined || tier.min_context === null
        ? undefined
        : { tier: { type: "context" as const, size: tier.min_context }, ...tierPricing };
    })
    .filter((tier): tier is NonNullable<typeof tier> => tier !== undefined);
  const cost = baseCost !== undefined
    ? {
        ...baseCost,
        reasoning: existing?.cost?.reasoning,
        cache_write: existing?.cost?.cache_write,
        tiers: contextTiers.length > 0 ? contextTiers : undefined,
      }
    : existing?.cost;

  const context =
    model.context_length ?? model.context_window ?? existing?.limit?.context;
  // No usable context window: cannot build a valid model TOML, so skip.
  if (context === undefined || context === null) return undefined;

  // Model facts (dates, family, knowledge, open weights) come from the lab
  // file when the model has one; only standalone files carry them.
  const standalone = baseModel === undefined;
  const releaseDate = standalone
    ? model.model_released_at ?? existing?.release_date
    : undefined;
  const lastUpdated = standalone
    ? model.model_released_at ?? existing?.last_updated ?? releaseDate
    : undefined;
  const outputTokens = model.max_output_tokens
    ?? parameterOutputLimit(model)
    ?? existing?.limit?.output
    ?? context;
  const limit = {
    context,
    input: existing?.limit?.input,
    output: outputTokens,
  };
  const values: Partial<SyncedFullModel> = {
    name: model.display_name ?? model.name ?? model.id,
    description: standalone ? existing?.description ?? model.description : existing?.description,
    family: standalone ? existing?.family : undefined,
    release_date: releaseDate,
    last_updated: lastUpdated,
    attachment,
    reasoning,
    reasoning_options: reasoning ? reasoningOptions(model) : undefined,
    temperature,
    tool_call: toolCall,
    // `structured_output` is "json_schema", "json_object" or "none"
    // (https://docs.empiriolabs.ai/compatibility.md#structured-outputs).
    structured_output: model.structured_output === "none"
      ? false
      : (model.structured_output !== undefined && model.structured_output !== null)
        || structuredOutput
        || undefined,
    knowledge: standalone ? existing?.knowledge : undefined,
    open_weights: standalone ? existing?.open_weights : undefined,
    status: model.deprecated === true
      ? "deprecated"
      : existing === undefined && model.id.endsWith("-preview") ? "beta" : existing?.status,
    interleaved: existing?.interleaved,
    cost,
    limit,
    modalities: { input, output },
  };

  if (baseModel !== undefined) {
    return factorBaseModel(baseModel, values, limit, existing?.base_model_omit);
  }

  if (existing === undefined) return undefined;
  const required = z.object({
    name: z.string(),
    description: z.string(),
    release_date: z.string(),
    last_updated: z.string(),
    open_weights: z.boolean(),
    cost: z.object({ input: z.number(), output: z.number() }),
  }).safeParse(values);
  if (!required.success) {
    throw new Error(`EmpirioLabs model ${model.id} has incomplete local metadata required for sync`);
  }

  return values as SyncedFullModel;
}
