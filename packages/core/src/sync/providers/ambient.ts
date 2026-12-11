import { z } from "zod";

import type { ExistingModel, SyncProvider, SyncedModel } from "../index.js";
import { MissingReasoningOptionsError } from "../missing-reasoning-options.js";
import { inheritedOutput } from "./cortecs.js";
import { buildOpenRouterModel, modelMetadata, resolveCanonicalBaseModel, type OpenRouterModel } from "./openrouter.js";

const API_ENDPOINT = "https://api.ambient.xyz/v1/models";

export const AmbientModel = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  created: z.number(),
  hugging_face_id: z.string().nullable().optional(),
  context_length: z.number(),
  max_output_length: z.number(),
  input_modalities: z.array(z.string()),
  output_modalities: z.array(z.string()),
  pricing: z.object({
    prompt: z.string(),
    completion: z.string(),
    input_cache_read: z.string().optional(),
    input_cache_write: z.string().optional(),
  }).passthrough(),
  supported_features: z.array(z.string()).default([]),
  supported_sampling_parameters: z.array(z.string()).default([]),
  openrouter: z.object({ slug: z.string() }).nullable().optional(),
  is_ready: z.boolean().default(false),
}).passthrough();

export const AmbientResponse = z.object({
  object: z.literal("list"),
  data: z.array(AmbientModel),
}).passthrough();

export type AmbientModel = z.infer<typeof AmbientModel>;

function toOpenRouterShape(model: AmbientModel): OpenRouterModel {
  return {
    id: model.openrouter?.slug ?? model.id,
    name: model.name,
    created: model.created,
    hugging_face_id: model.hugging_face_id ?? null,
    knowledge_cutoff: null,
    context_length: model.context_length,
    architecture: {
      input_modalities: model.input_modalities,
      output_modalities: model.output_modalities,
    },
    pricing: {
      prompt: model.pricing.prompt,
      completion: model.pricing.completion,
      input_cache_read: model.pricing.input_cache_read,
      input_cache_write: model.pricing.input_cache_write,
    },
    top_provider: {
      context_length: model.context_length,
      max_completion_tokens: model.max_output_length,
    },
    supported_parameters: [...model.supported_features, ...model.supported_sampling_parameters],
  };
}

export const ambient = {
  id: "ambient",
  name: "Ambient",
  modelsDir: "providers/ambient/models",
  deleteMissing: false,
  // The runner would otherwise re-inject an authored description that equals the lab's.
  preserveDescriptions: false,
  sourceID(model) {
    return model.id;
  },
  skippedNotice(ids) {
    if (ids.length === 0) return [];
    return [
      `${ids.length} Ambient models were skipped because the catalog reports them as not ready (is_ready=false).`,
      `Skipped remote IDs: ${ids.map((id) => `\`${id}\``).join(", ")}`,
    ];
  },
  missingNotice(paths) {
    if (paths.length === 0) return [];
    return [
      `${paths.length} local Ambient models were absent from the catalog and were retained for manual lifecycle review.`,
      `Retained local paths: ${paths.map((item) => `\`${item}\``).join(", ")}`,
    ];
  },
  async fetchModels() {
    const response = await fetch(API_ENDPOINT);
    if (!response.ok) {
      throw new Error(`Ambient request failed: ${response.status} ${response.statusText}`);
    }
    return response.json();
  },
  parseModels(raw) {
    return AmbientResponse.parse(raw).data;
  },
  translateModel(model, context) {
    if (!model.is_ready) return undefined;
    const existing = context.existing(model.id);
    // The catalog lists no reasoning_effort levels, so a new reasoning model
    // needs them researched before it's created.
    // A row can omit the flag for a model whose lab reasons, so the lab is checked too (as cortecs/deepinfra do).
    const built0 = existing === undefined ? buildOpenRouterModel(toOpenRouterShape(model), existing) : undefined;
    const labReasons = built0 !== undefined && "base_model" in built0 && built0.base_model !== undefined
      && modelMetadata(built0.base_model).reasoning === true;
    if (existing === undefined && (model.supported_features.includes("reasoning") || labReasons)) {
      throw new MissingReasoningOptionsError(model.id, "Ambient lists no reasoning controls; author them before creating this model");
    }
    // An ambient/* alias can move to another model while a file keeps the old base_model,
    // whose controls and limits no longer apply. It's reported for re-authoring, never patched.
    const served = model.openrouter?.slug === undefined ? undefined : resolveCanonicalBaseModel(model.openrouter.slug);
    if (existing?.base_model !== undefined && served !== undefined && served !== existing.base_model) {
      throw new Error(`${model.id}: Ambient now serves ${model.openrouter?.slug} (${served}) but the file's base_model is ${existing.base_model}; re-author it for the new model`);
    }
    const built = buildAmbientModel(model, existing, context.authored(model.id));
    const aliasName = ambientAliasName(model.id);
    return {
      id: model.id,
      model: aliasName === undefined ? built : { ...built, name: aliasName },
    };
  },
} satisfies SyncProvider<AmbientModel>;

export function buildAmbientModel(
  model: AmbientModel,
  existing: ExistingModel | undefined,
  authored: ExistingModel | undefined,
): SyncedModel {
  const built = buildOpenRouterModel(toOpenRouterShape(model), existing);
  const reasoning = model.supported_features.includes("reasoning");
  const withOptions = reasoning
    ? { ...built, reasoning_options: existing?.reasoning_options ?? [] }
    : built;
  if (!("base_model" in withOptions) || withOptions.base_model === undefined) return withOptions;
  // A max_output_length at or above the context window is the window repeated,
  // not a per-request cap. Keep an authored output limit; a linked file otherwise
  // inherits the lab's, unless that exceeds the context this route serves.
  const output = model.max_output_length < model.context_length
    ? model.max_output_length
    : authored?.limit?.output ?? inheritedOutput(withOptions.base_model, model.context_length);
  // The generated description is boilerplate that never equals the lab's, so a
  // linked file keeps only an authored one that differs from the lab's.
  const labDescription = modelMetadata(withOptions.base_model).description;
  const { description: _generated, ...linked } = withOptions as SyncedModel & { description?: string };
  // Only real deltas: an output equal to the lab's is inherited, and an empty limit is left out.
  const { output: _built, ...limitRest } = (withOptions.limit ?? {}) as Record<string, number | undefined>;
  const limit = {
    ...limitRest,
    ...(output === undefined || output === (modelMetadata(withOptions.base_model).limit as { output?: number } | undefined)?.output ? {} : { output }),
  };
  const { limit: _limit, ...rest } = linked as SyncedModel & { limit?: unknown };
  return {
    ...rest,
    ...(authored?.description === undefined || authored.description === labDescription ? {} : { description: authored.description }),
    ...(Object.keys(limit).length === 0 ? {} : { limit }),
  } as SyncedModel;
}

function ambientAliasName(id: string): string | undefined {
  if (!id.startsWith("ambient/")) return undefined;
  const label = id.slice("ambient/".length)
    .split(/[/-]/)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
  return `Ambient ${label}`;
}
