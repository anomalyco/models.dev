import { existsSync } from "node:fs";
import path from "node:path";

import { z } from "zod";

import type { ExistingModel, SyncProvider, SyncedModel } from "../index.js";
import { exactInputTypes } from "../mime.js";
import { factorBaseModel } from "./openrouter.js";

// Repo-level base-model metadata directory (mirrors openrouter.ts MODELS_DIR).
const MODELS_DIR = path.join(import.meta.dirname, "..", "..", "..", "..", "..", "models");

function baseModelExists(modelID: string): boolean {
  return existsSync(path.join(MODELS_DIR, `${modelID}.toml`));
}

// CrossModel is an OpenAI- and Anthropic-compatible multi-provider gateway. Its
// public catalog endpoint carries the volatile, gateway-specific data we sync:
// served price (USD micro / 1M tokens, threshold-tiered), modalities, context /
// output limits, and a `capabilities.reasoning` object describing the reasoning
// controls CrossModel itself exposes (the internal shape behind models.dev's
// reasoning_options). https://www.crossmodel.ai/api/models
// CROSSMODEL_MODELS_URL overrides the endpoint (e.g. a local backend) for testing.
const API_ENDPOINT = process.env.CROSSMODEL_MODELS_URL ?? "https://www.crossmodel.ai/api/models";

const REASONING_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "default"] as const;

const ReasoningCapability = z
  .object({
    supported: z.boolean().optional(),
    toggle: z.boolean().nullish().transform((value) => value ?? undefined),
    effort: z.array(z.enum(REASONING_EFFORTS)).nullish().transform((value) => value ?? undefined),
    default_effort: z.enum(REASONING_EFFORTS).nullish().transform((value) => value ?? undefined),
    budget_tokens: z
      .object({ min: z.number().optional(), max: z.number().optional() })
      .nullish()
      .transform((value) => value ?? undefined),
  })
  .passthrough();

const PriceTier = z
  .object({
    threshold: z.number().nullable().optional(),
    input_micro_per_1m: z.number().nullable().optional(),
    output_micro_per_1m: z.number().nullable().optional(),
    cache_read_micro_per_1m: z.number().nullable().optional(),
    cache_creation_micro_per_1m: z.number().nullable().optional(),
  })
  .passthrough();

type PriceTier = z.infer<typeof PriceTier>;

export const CrossModelModel = z
  .object({
    id: z.string(),
    vendor_code: z.string(),
    display_name: z.string().optional(),
    context_window_tokens: z.number().nullable().optional(),
    max_output_tokens: z.number().nullable().optional(),
    modalities: z
      .object({ input: z.array(z.string()), output: z.array(z.string()) })
      .optional(),
    capabilities: z
      .object({
        json: z.boolean().optional(),
        structured_output: z
          .object({ json_schema: z.boolean().nullish() })
          .passthrough()
          .nullish(),
        context: z.object({ caching: z.boolean().nullish() }).passthrough().nullish(),
        reasoning: ReasoningCapability.optional(),
      })
      .passthrough()
      .nullable()
      .optional(),
    status: z.string().optional(),
    identity: z.object({ release_stage: z.string().nullish() }).passthrough().nullish(),
    currency: z.string().nullable().optional(),
    pricing: z.object({ tiers: z.array(PriceTier).nullable() }).nullable().optional(),
  })
  .passthrough();

export const CrossModelResponse = z.object({ data: z.array(CrossModelModel) }).passthrough();

export type CrossModelModel = z.infer<typeof CrossModelModel>;

// vendor_code -> models.dev base_model author prefix. Used only for brand-new
// models without an existing factored TOML; existing rows reuse their base_model.
const AUTHOR_BY_VENDOR: Record<string, string> = {
  openai: "openai",
  anthropic: "anthropic",
  gemini: "google",
  moonshot: "moonshotai",
  deepseek: "deepseek",
  qwen: "alibaba",
  xiaomi: "xiaomi",
  minimax: "minimax",
  "z-ai": "zhipuai",
  "x-ai": "xai",
  tencent: "tencent",
};

export const crossmodel = {
  id: "crossmodel",
  name: "CrossModel",
  modelsDir: "providers/crossmodel/models",
  async fetchModels() {
    const headers = process.env.CROSSMODEL_API_KEY
      ? { Authorization: `Bearer ${process.env.CROSSMODEL_API_KEY}` }
      : undefined;
    const response = await fetch(API_ENDPOINT, { headers });
    if (!response.ok) {
      throw new Error(`CrossModel request failed: ${response.status} ${response.statusText}`);
    }
    return response.json();
  },
  parseModels(raw) {
    return CrossModelResponse.parse(raw).data.filter(
      (model) => model.status !== "hidden",
    );
  },
  translateModel(model, context) {
    const existing = context.existing(model.id);
    const built = buildCrossModel(model, existing);
    if (built === undefined) return undefined;
    const baseModel = "base_model" in built ? built.base_model : undefined;
    const v2Set: Record<string, unknown> = {};
    // The catalog lists generic modality kinds (image, audio, video) rather than
    // MIME types. Resolve generic kinds to the lab's exact MIME types on new files
    // or when input kinds change, leaving untouched existing files alone.
    const inputChanged =
      existing === undefined
      || built.modalities?.input?.join(",") !== existing.modalities?.input?.join(",");
    if (inputChanged && built.modalities?.input !== undefined && baseModel !== undefined) {
      v2Set["modalities.input"] = exactInputTypes(baseModel);
    }
    // Sync default_effort into capabilities.reasoning.default on new files and on
    // existing files that already carry a default, avoiding churn on older files.
    const defaultReasoning = reasoningDefault(model, built.reasoning_options);
    const currentV2 = context.v2?.(model.id) as { capabilities?: { reasoning?: { default?: unknown } } } | undefined;
    if (defaultReasoning !== undefined && (existing === undefined || currentV2?.capabilities?.reasoning?.default !== undefined)) {
      v2Set["capabilities.reasoning.default"] = defaultReasoning;
    }
    // The catalog says whether a model caches prompts but not how (implicit or
    // explicit, TTLs), so a file's cache kinds are kept and otherwise assumed implicit.
    if (model.capabilities?.context?.caching === true) {
      v2Set["capabilities.cache"] = (current: unknown) =>
        current !== null && typeof current === "object" ? current : { implicit: true };
    }
    return {
      id: model.id,
      model: built,
      header: crossModelHeader(model, built),
      ...(Object.keys(v2Set).length > 0 ? { v2Set } : {}),
    };
  },
} satisfies SyncProvider<CrossModelModel>;

/** Integer USD micro / 1M tokens -> USD / 1M tokens; undefined when absent. */
function price(micro: number | null | undefined): number | undefined {
  if (micro === undefined || micro === null) return undefined;
  return Math.round(micro) / 1_000_000;
}

function nonZeroPrice(micro: number | null | undefined): number | undefined {
  const value = price(micro);
  return value !== undefined && value > 0 ? value : undefined;
}

type TierCost = { input: number; output: number; cache_read?: number; cache_write?: number };

// Convert one CrossModel price tier into a models.dev cost block. Cache fields
// are emitted only when cache_read is a genuine discount (< input); a cache_read
// at or above input means the model offers no caching benefit (e.g. OpenAI
// "pro" tiers, which every other provider ships without cache pricing), so both
// cache fields are dropped. Returns undefined when the tier lacks input/output.
function tierCost(tier: PriceTier | undefined): TierCost | undefined {
  const input = price(tier?.input_micro_per_1m);
  const output = price(tier?.output_micro_per_1m);
  if (input === undefined || output === undefined) return undefined;
  const cost: TierCost = { input, output };
  const cacheRead = nonZeroPrice(tier?.cache_read_micro_per_1m);
  if (cacheRead !== undefined && cacheRead < input) {
    cost.cache_read = cacheRead;
    const cacheWrite = nonZeroPrice(tier?.cache_creation_micro_per_1m);
    if (cacheWrite !== undefined) cost.cache_write = cacheWrite;
  }
  return cost;
}

type Modality = "text" | "audio" | "image" | "video" | "pdf";

function modalities(values: string[] | undefined, fallback: Modality[]): Modality[] {
  const allowed = new Set<Modality>(["text", "audio", "image", "video", "pdf"]);
  const result = (values ?? [])
    .map((value) => value.toLowerCase())
    .map((value) => (value === "file" ? "pdf" : value))
    .filter((value): value is Modality => allowed.has(value as Modality));
  return [...new Set(result.length > 0 ? result : fallback)];
}

// Project CrossModel's capabilities.reasoning onto models.dev reasoning_options.
//   reasoning absent  -> undefined (non-reasoning model; option omitted)
//   reasoning === {}  -> [] (model reasons, no verified user-selectable control)
//   otherwise         -> toggle / effort / budget_tokens entries
function reasoningOptions(model: CrossModelModel): SyncedModel["reasoning_options"] {
  const reasoning = model.capabilities?.reasoning;
  if (reasoning === undefined || reasoning.supported === false) return undefined;
  const options: NonNullable<SyncedModel["reasoning_options"]> = [];
  if (reasoning.toggle === true) options.push({ type: "toggle" });
  if (reasoning.effort !== undefined && reasoning.effort.length > 0) {
    const values = [...reasoning.effort].sort(
      (a, b) => REASONING_EFFORTS.indexOf(a) - REASONING_EFFORTS.indexOf(b),
    );
    options.push({ type: "effort", values });
  }
  if (reasoning.budget_tokens !== undefined) {
    const budget: { type: "budget_tokens"; min?: number; max?: number } = { type: "budget_tokens" };
    if (reasoning.budget_tokens.min !== undefined) budget.min = reasoning.budget_tokens.min;
    if (reasoning.budget_tokens.max !== undefined) budget.max = reasoning.budget_tokens.max;
    options.push(budget);
  }
  if (options.some((option) => option.type === "effort" && option.values.includes("none"))) {
    return options.filter((option) => option.type !== "toggle");
  }
  return options;
}

function reasoningDefault(
  model: CrossModelModel,
  options: SyncedModel["reasoning_options"],
): { type: "effort"; value: Exclude<(typeof REASONING_EFFORTS)[number], "default"> } | undefined {
  const value = model.capabilities?.reasoning?.default_effort;
  if (value === undefined || value === "default") return undefined;
  const efforts = options?.find((option) => option.type === "effort");
  if (efforts === undefined || efforts.type !== "effort" || !efforts.values.includes(value)) return undefined;
  return { type: "effort", value };
}

function crossModelHeader(model: CrossModelModel, built: SyncedModel): string {
  const lines = [
    `# Synced from CrossModel's catalog (https://www.crossmodel.ai/api/models) and model guide (https://www.crossmodel.ai/models/${model.id}).`,
  ];
  if (built.reasoning_options?.some((option) => option.type === "toggle")) {
    lines.push("# Toggle: thinking.type = enabled|disabled on /v1/messages (https://www.crossmodel.ai/docs/api-reference/messages.md).");
  }
  if (built.reasoning_options?.some((option) => option.type === "effort")) {
    lines.push("# Effort: reasoning_effort (/v1/chat/completions), reasoning.effort (/v1/responses) (https://www.crossmodel.ai/docs/api-reference/chat.md, responses.md).");
  }
  if (built.reasoning_options?.some((option) => option.type === "budget_tokens")) {
    lines.push("# Budget: thinking.budget_tokens on /v1/messages (https://www.crossmodel.ai/docs/api-reference/messages.md).");
  }
  if (built.modalities?.input !== undefined) {
    lines.push("# MIME: the lab's types for the media kinds CrossModel lists; CrossModel documents no format list.");
  }
  if (model.capabilities?.context?.caching === true) {
    lines.push("# Cache: catalog context.caching = true; CrossModel documents no mechanism (implicit/explicit, TTL).");
  }
  lines.push("# Mid-conversation flags unset: CrossModel documents none and nothing was tested live.");
  return `${lines.join("\n")}\n`;
}

export function buildCrossModel(
  model: CrossModelModel,
  existing: ExistingModel | undefined,
): SyncedModel | undefined {
  // CrossModel serves threshold-tiered pricing. The lowest-threshold tier is the
  // headline [cost]; every higher tier maps to a [[cost.tiers]] context band
  // (threshold -> tier size), so tier pricing stays fresh on each sync instead of
  // being frozen at hand-authored values. When the API reports usable pricing,
  // its tier list is authoritative; fall back to the existing cost only when the
  // source pricing is absent or unusable.
  const tiers = [...(model.pricing?.tiers ?? [])].sort(
    (a, b) => (a.threshold ?? 0) - (b.threshold ?? 0),
  );
  const base = tierCost(tiers[0]);
  const contextTiers = tiers
    .slice(1)
    .map((tier) => {
      const c = tierCost(tier);
      return c === undefined
        ? undefined
        : { tier: { type: "context" as const, size: tier.threshold ?? 0 }, ...c };
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== undefined);
  const cost =
    base !== undefined
      ? { ...base, tiers: contextTiers.length > 0 ? contextTiers : undefined }
      : existing?.cost;

  // Every served model reports a context window; without one (and no existing
  // value to fall back on) there's no valid limit to emit, so skip the model
  // rather than fabricate a context. The guard also narrows `context` to number.
  const context = model.context_window_tokens ?? existing?.limit?.context;
  if (context === undefined) return undefined;
  const limit = {
    context,
    input: existing?.limit?.input,
    output: model.max_output_tokens ?? existing?.limit?.output ?? context,
  };

  const modality = {
    input: modalities(model.modalities?.input, existing?.modalities?.input ?? ["text"]),
    output: modalities(model.modalities?.output, existing?.modalities?.output ?? ["text"]),
  };

  const reasoning_options = reasoningOptions(model);

  // Resolve the base_model: prefer the existing factored entry; otherwise derive
  // from vendor_code. Skip models we can't map or whose base isn't in models.dev
  // yet — those need their author metadata hand-added first.
  const baseModel = existing?.base_model ?? deriveBaseModel(model);
  if (baseModel === undefined || !baseModelExists(baseModel)) return undefined;

  // Curated capability fields stay inherited from the base model (undefined here);
  // we only drive the volatile cost/limit/modalities plus the gateway-specific
  // reasoning_options, structured output and lifecycle. Model facts (knowledge,
  // dates, family) always come from the base model.
  return factorBaseModel(
    baseModel,
    {
      attachment: existing?.attachment,
      reasoning: existing?.reasoning,
      temperature: existing?.temperature,
      tool_call: existing?.tool_call,
      structured_output:
        model.capabilities?.json
        ?? model.capabilities?.structured_output?.json_schema
        ?? existing?.structured_output,
      status: model.identity?.release_stage === "deprecated" ? "deprecated" : existing?.status,
      modalities: modality,
      reasoning_options,
      limit,
      cost,
    },
    limit,
    existing?.base_model_omit,
  );
}

function deriveBaseModel(model: CrossModelModel): string | undefined {
  const author = AUTHOR_BY_VENDOR[model.vendor_code];
  if (author === undefined) return undefined;
  const short = model.id.includes("/") ? model.id.split("/").slice(1).join("/") : model.id;
  // MiniMax base ids are TitleCased incl. the model letter (e.g. minimax/MiniMax-M3).
  if (author === "minimax") {
    return `minimax/${short.replace(/^minimax-m/i, "MiniMax-M")}`;
  }
  return `${author}/${short}`;
}
