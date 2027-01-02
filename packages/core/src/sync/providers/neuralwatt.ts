import path from "node:path";
import { readFileSync } from "node:fs";
import { z } from "zod";

import type {
  ExistingModel,
  SyncProvider,
  SyncedFullModel,
  SyncedModel,
} from "../index.js";
import { MissingReasoningOptionsError } from "../missing-reasoning-options.js";
import { factorBaseModel, modelMetadata, resolveModelMetadataBaseModel } from "./openrouter.js";
import { toV1Modality } from "../../translate.js";

const API_ENDPOINT = "https://api.neuralwatt.com/v1/models";

// Serving tiers Neuralwatt layers onto a base checkpoint.
const TIER_SUFFIX = /-(fast|flex|short|speed)$/;

// Quantization suffixes on Hugging Face repo names. A checkpoint date is not
// one: a new date needs its own lab file.
const REPO_SUFFIX = /-(nvfp4|fp8|awq|int4)$/;

// Models that return reasoning in `reasoning_content` instead of `reasoning`.
// https://docs.neuralwatt.com/api/chat-completions
const REASONING_CONTENT_MODELS = new Set(["moonshotai/kimi-k3.1-pro"]);

// A canonical ID may carry an MoE active-parameter suffix the served ID drops.
const MOE_SUFFIX = /^-a\d+b$/;

// Matches resolveModelMetadataBaseModel/modelMetadata in openrouter.ts, which
// read this checkout's models/ directory directly rather than taking a root.
const MODELS_DIR = path.join(import.meta.dirname, "..", "..", "..", "..", "..", "models");

// Catalog effort levels, from lowest to highest.
const EFFORT_VALUES = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

type Modality = "text" | "audio" | "image" | "video" | "pdf";

const Metadata = z.object({
  display_name: z.string(),
  huggingface_id: z.string().nullish(),
  pricing: z.object({
    input_per_million: z.number().nullish(),
    output_per_million: z.number().nullish(),
    cached_input_per_million: z.number().nullish(),
    pricing_tbd: z.boolean().optional(),
    currency: z.literal("USD"),
  }).passthrough(),
  capabilities: z.object({
    tools: z.boolean(),
    json_mode: z.boolean(),
    reasoning: z.boolean(),
  }).passthrough(),
  // Nullish: `capabilities.reasoning` is the authoritative flag, and a model
  // with no reasoning at all has no reason to carry an effort ladder.
  reasoning: z.object({
    supported_efforts: z.array(z.string()),
  }).passthrough().nullish(),
  limits: z.object({
    max_context_length: z.number().nullish(),
    max_output_tokens: z.number().nullish(),
  }).passthrough(),
  deprecated: z.boolean().optional(),
}).passthrough();

export const NeuralwattModel = z.object({
  id: z.string(),
  max_model_len: z.number().optional(),
  metadata: Metadata,
  architecture: z.object({
    input_modalities: z.array(z.enum(["text", "image", "audio", "video"])),
  }).passthrough(),
}).passthrough();

// `task` is set only on models that don't generate text, such as decision and
// embedding models. Those are dropped before the chat schema applies.
const Row = z.object({
  metadata: z.object({ capabilities: z.object({ task: z.string().nullish() }).passthrough() }).passthrough(),
}).passthrough();

export const NeuralwattResponse = z.object({
  scope: z.literal("public"),
  data: z.array(Row)
    .transform((rows) => rows.filter((row) => row.metadata.capabilities.task == null))
    .pipe(z.array(NeuralwattModel)),
}).passthrough();

export type NeuralwattModel = z.infer<typeof NeuralwattModel>;

export const neuralwatt = {
  id: "neuralwatt",
  name: "Neuralwatt",
  modelsDir: "providers/neuralwatt/models",
  // A missing public listing does not prove retirement.
  deleteMissing: false,
  // translateModel keeps authored descriptions, except when an alias moves.
  preserveDescriptions: false,
  sourceID(model) {
    return model.id;
  },
  missingModelID(model) {
    return baseModelFor(model, undefined) === undefined ? model.id : undefined;
  },
  skippedNotice(ids) {
    if (ids.length === 0) return [];
    return [
      `${ids.length} Neuralwatt models were skipped because no canonical \`models/\` entry resolved for them, or because the API published no usable price.`,
      `Skipped remote IDs: ${ids.map((id) => `\`${id}\``).join(", ")}`,
      "Add a `models/<lab>/<model>.toml` entry to include them in the next sync.",
    ];
  },
  missingNotice(allPaths, models) {
    const listed = new Set(models.map((model) => `${model.id}.toml`));
    const paths = allPaths.filter((item) => !listed.has(path.basename(item)));
    if (paths.length === 0) return [];
    return [
      `${paths.length} local Neuralwatt models were absent from the public API and were retained; absence from the public catalog does not prove retirement, because a retired ID can keep working as an alias of its successor.`,
      `Retained local paths: ${paths.map((item) => `\`${item}\``).join(", ")}`,
    ];
  },
  async fetchModels() {
    const response = await fetch(API_ENDPOINT);
    if (!response.ok) {
      throw new Error(`Neuralwatt request failed: ${response.status} ${response.statusText}`);
    }
    return response.json();
  },
  parseModels(raw) {
    return NeuralwattResponse.parse(raw).data;
  },
  translateModel(model, context) {
    const local = context.authored(model.id);
    const base = baseModelFor(model, local);
    // A tracking alias such as nw-small can move to another lab model. Values
    // written for the old model are dropped; only the display name is kept.
    const movedFrom = local?.base_model !== undefined && local.base_model !== base
      ? local.base_model
      : undefined;
    const authored = movedFrom === undefined ? local : { name: local?.name };
    const existing = movedFrom === undefined ? context.existing(model.id) : { name: local?.name };

    // The endpoint supplies no description, dates or knowledge cutoff, so a
    // new or moved ID needs canonical metadata to inherit and a real price.
    // Only a file that is already standalone is updated without a base.
    const standalone = local !== undefined && local.base_model === undefined;
    if (base === undefined && !standalone) return undefined;
    if ((local === undefined || movedFrom !== undefined) && buildCost(model, undefined) === undefined) {
      return undefined;
    }
    if (
      model.metadata.capabilities.reasoning
      && model.metadata.reasoning == null
      && authored?.reasoning_options === undefined
    ) {
      throw new MissingReasoningOptionsError(model.id, "the API lists no effort levels; author reasoning_options first");
    }

    const translated = buildNeuralwattModel(model, existing, authored);
    const input = translated.modalities?.input;
    const v2Set: Record<string, unknown> = {};
    if (base !== undefined && input !== undefined && authored?.modalities?.input === undefined) {
      const lab = labModalities(base);
      const kinds = [...new Set(lab.input.map(toV1Modality))];
      const output = translated.modalities?.output;
      if (
        input.length === kinds.length && input.every((kind) => kinds.includes(kind))
        && (output === undefined || output.length === lab.output.length
          && output.every((kind) => lab.output.map(toV1Modality).includes(kind)))
      ) {
        delete translated.modalities;
      } else {
        v2Set["modalities.input"] = inputFormats(lab.input, input);
      }
    }
    // Prompt caching is automatic wherever the API lists a cached input price.
    // https://docs.neuralwatt.com/guides/flex-tier#prompt-caching-and-model-names
    if (translated.cost?.cache_read !== undefined) {
      v2Set["capabilities.cache"] = (current: unknown) =>
        current !== null && typeof current === "object" ? current : { implicit: true };
    }
    return {
      id: model.id,
      model: translated,
      v2Set: Object.keys(v2Set).length > 0 ? v2Set : undefined,
      notices: movedFrom === undefined ? undefined : [
        `\`${model.id}\` moved from \`${movedFrom}\` to \`${base}\`. Check its header comments and budget control.`,
      ],
    };
  },
} satisfies SyncProvider<NeuralwattModel>;

function labModalities(base: string) {
  const lab = Bun.TOML.parse(readFileSync(path.join(MODELS_DIR, `${base}.toml`), "utf8")) as {
    modalities: { input: string[]; output: string[] };
  };
  return lab.modalities;
}

function inputFormats(lab: string[], input: string[]) {
  return input.flatMap((modality) => {
    const formats = lab.filter((format) => toV1Modality(format) === modality);
    return formats.length > 0 ? formats : [modality];
  });
}

export function buildNeuralwattModel(
  model: NeuralwattModel,
  existing: ExistingModel | undefined,
  authored: ExistingModel | undefined,
): SyncedModel {
  const { capabilities, limits } = model.metadata;
  const baseModel = baseModelFor(model, authored);
  const baseLimit = baseModel === undefined
    ? undefined
    : modelMetadata(baseModel).limit as { context?: number; output?: number } | undefined;

  const context = limits.max_context_length ?? model.max_model_len ?? existing?.limit?.context ?? baseLimit?.context;
  if (context === undefined || context <= 0) {
    throw new Error(`Neuralwatt model ${model.id} has no usable context limit`);
  }
  const limit = {
    context,
    input: existing?.limit?.input,
    // Null means no separate cap: the prompt and output share the context.
    // Non-finite or <= 0 values count as missing and keep the fallback limit.
    output: Math.min(
      limits.max_output_tokens === null
        ? context
        : (limits.max_output_tokens !== undefined && Number.isFinite(limits.max_output_tokens) && limits.max_output_tokens > 0
          ? limits.max_output_tokens
          : existing?.limit?.output ?? baseLimit?.output ?? context),
      context,
    ),
  };

  const modalities: { input: Modality[]; output: Modality[] } = {
    input: model.architecture.input_modalities,
    output: ["text"],
  };

  const values: Partial<SyncedFullModel> = {
    name: existing?.name ?? model.metadata.display_name,
    description: existing?.description,
    family: existing?.family,
    release_date: existing?.release_date,
    last_updated: existing?.last_updated,
    attachment: modalities.input.length > 1,
    reasoning: capabilities.reasoning,
    reasoning_options: capabilities.reasoning ? reasoningOptions(model, authored) : undefined,
    temperature: existing?.temperature,
    tool_call: capabilities.tools,
    structured_output: capabilities.json_mode,
    knowledge: existing?.knowledge,
    // Factored models inherit the lab's flag. Standalone ones default to
    // true: Neuralwatt serves open models, and huggingface_id is often null.
    open_weights: baseModel === undefined ? existing?.open_weights ?? true : undefined,
    // A revived model clears the flag; hand-authored beta/alpha stays.
    status: model.metadata.deprecated === true
      ? "deprecated"
      : existing?.status === "deprecated"
        ? undefined
        : existing?.status,
    // The API doesn't state the reasoning field, so an authored one is kept.
    interleaved: !capabilities.reasoning
      ? undefined
      : authored?.interleaved ?? (baseModel !== undefined && REASONING_CONTENT_MODELS.has(baseModel)
        ? { field: "reasoning_content" }
        : true),
    cost: buildCost(model, existing),
    limit,
    modalities,
  };

  if (baseModel !== undefined) {
    return factorBaseModel(
      baseModel,
      values,
      limit,
      authored?.base_model_omit,
    );
  }

  // Only a model that already has a local TOML reaches this branch: creates
  // are skipped without canonical metadata, so nothing here is invented.
  const required = z.object({
    name: z.string(),
    description: z.string(),
    release_date: z.string(),
    last_updated: z.string(),
    cost: z.object({ input: z.number(), output: z.number() }),
  }).safeParse(values);
  if (!required.success) {
    throw new Error(`Neuralwatt model ${model.id} has incomplete local metadata required for sync`);
  }
  return values as SyncedFullModel;
}

// The served checkpoint decides the base. If it has no lab file the result is
// undefined, so new prices are never written onto the previous model. Only a
// row that names no checkpoint keeps the authored pointer, or tries its ID.
// The Hugging Face org is no help: repacks are served under the quantizer's
// namespace, not the lab's.
function baseModelFor(model: NeuralwattModel, authored: ExistingModel | undefined): string | undefined {
  const repo = model.metadata.huggingface_id?.split("/")[1]?.toLowerCase();
  if (repo !== undefined) return resolveSlug(repo) ?? resolveSlug(strip(repo, REPO_SUFFIX));
  return authored?.base_model ?? resolveSlug(strip(model.id, TIER_SUFFIX));
}

function resolveSlug(slug: string): string | undefined {
  return resolveModelMetadataBaseModel(slug) ?? resolveMoeBaseModel(slug);
}

let canonicalIDs: string[] | undefined;

function resolveMoeBaseModel(slug: string): string | undefined {
  canonicalIDs ??= [...new Bun.Glob("**/*.toml").scanSync({ cwd: MODELS_DIR })]
    .map((file) => file.slice(0, -5).split(path.sep).join("/"));

  const matches = canonicalIDs.filter((id) => {
    const name = id.split("/").at(-1) ?? "";
    return name.startsWith(slug) && MOE_SUFFIX.test(name.slice(slug.length));
  });
  return matches.length === 1 ? matches[0] : undefined;
}

function strip(value: string, suffix: RegExp) {
  let result = value;
  while (suffix.test(result)) result = result.replace(suffix, "");
  return result;
}

// The API states the effort ladder but not whether a model accepts
// thinking_token_budget, which varies by serving build. An authored budget
// control is kept and never added here.
function reasoningOptions(
  model: NeuralwattModel,
  authored: ExistingModel | undefined,
): SyncedFullModel["reasoning_options"] {
  const authoredOptions = authored?.reasoning_options ?? [];
  const efforts = model.metadata.reasoning?.supported_efforts;
  // No reasoning block at all is silence, not "this model has no effort
  // levels", so the authored controls are kept.
  if (efforts === undefined) return authoredOptions;

  const values = EFFORT_VALUES.filter((effort) => efforts.includes(effort));
  // Fail closed when the ladder maps to no known values: keep authored controls
  // rather than silently publishing "no caller control", or throw on creates.
  if (values.length === 0) {
    if (authored?.reasoning_options !== undefined) return authoredOptions;
    throw new MissingReasoningOptionsError(model.id, "the API lists no recognized effort levels; author reasoning_options first");
  }
  const hasNone = values.includes("none");
  const kept = authoredOptions.filter((option) => option.type !== "effort" && !(hasNone && option.type === "toggle"));
  return [{ type: "effort", values }, ...kept];
}

// The API is authoritative for pricing, but a partial, zero or invalid price
// must never be published: keep the authored cost until real numbers come back.
function buildCost(
  model: NeuralwattModel,
  existing: ExistingModel | undefined,
): SyncedFullModel["cost"] | undefined {
  const { pricing } = model.metadata;
  const input = pricing.input_per_million;
  const output = pricing.output_per_million;
  const cacheRead = pricing.cached_input_per_million ?? undefined;

  if (
    pricing.pricing_tbd === true
    || input == null || !Number.isFinite(input) || input <= 0
    || output == null || !Number.isFinite(output) || output <= 0
    || (cacheRead !== undefined && (!Number.isFinite(cacheRead) || cacheRead < 0))
  ) {
    return existing?.cost;
  }
  return { input, output, cache_read: cacheRead };
}
