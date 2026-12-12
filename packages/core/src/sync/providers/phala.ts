import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { z } from "zod";

import { ReasoningOption } from "../../schema.js";
import type { ExistingModel, SyncedFullModel, SyncedModel, SyncedV2Model, SyncProvider } from "../index.js";
import { MissingReasoningOptionsError } from "../missing-reasoning-options.js";
import { perTokenToPerMillion } from "./inceptron.js";
import { factorBaseModel, resolveModelMetadataBaseModel } from "./openrouter.js";

const API_ENDPOINT = "https://inference.phala.com/v1/models";
const MODELS_DIR = path.join(import.meta.dirname, "..", "..", "..", "..", "..", "models");
// Absence removes a model, so a response this short is treated as truncated, not as a mass retirement.
const MIN_LIVE_MODELS = 20;
const EFFORT_ORDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];

const CHAT = "/v1/chat/completions";
const TRANSCRIPTIONS = "/v1/audio/transcriptions";
const IMAGES = "/v1/images/generations";
const SYSTEMONE = "/v1/systemone";

const TRANSCRIPTION_SDK = {
  aisdk: "@ai-sdk/openai",
  opencodeai: "@opencode/ai/providers/openai-compatible/transcriptions",
};
const IMAGES_SDK = { opencodeai: "@opencode/ai/providers/openai-compatible/images" };

// USD per token (or per second / per image for media prices) as decimal strings.
const Price = z.string().regex(/^(0|[1-9]\d*)(?:\.\d+)?$/);

export const PhalaModel = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  input_modalities: z.array(z.string()).min(1),
  output_modalities: z.array(z.string()).min(1),
  // Left out when the model's specs don't state them.
  context_length: z.number().int().positive().nullish(),
  max_output_length: z.number().int().positive().nullish(),
  pricing: z.object({
    prompt: Price,
    completion: Price,
    input_cache_read: Price.nullish(),
    image_generation: Price.nullish(),
    audio_transcription: Price.nullish(),
  }).passthrough(),
  supported_features: z.array(z.string()).default([]),
  supported_endpoints: z.array(z.string()).min(1),
  // `mandatory`: nothing turns thinking off. `supported_efforts`: the reasoning_effort levels the
  // route takes. `supports_max_tokens`: reasoning.max_tokens sets a thinking budget.
  reasoning: z.object({
    mandatory: z.boolean(),
    supported_efforts: z.array(z.string()).nullish(),
    default_effort: z.string().nullish(),
    default_enabled: z.boolean().nullish(),
    supports_max_tokens: z.boolean().nullish(),
  }).passthrough().nullish(),
}).passthrough();

export const PhalaResponse = z.object({
  object: z.literal("list").optional(),
  data: z.array(PhalaModel),
}).passthrough().refine(
  (response) => new Set(response.data.map((model) => model.id)).size === response.data.length,
  "Phala returned duplicate model IDs",
);

export type PhalaModel = z.infer<typeof PhalaModel>;

type Context = Parameters<SyncProvider<PhalaModel>["translateModel"]>[1];

export const phala = {
  id: "phala",
  name: "Phala",
  modelsDir: "providers/phala/models",
  fetchModels: fetchPhalaModels,
  parseModels(raw) {
    return PhalaResponse.parse(raw).data;
  },
  sourceID(model) {
    return model.id;
  },
  // Every skip is a served model that needs hand-authored metadata, so it keeps its file and opens an issue.
  missingModelID(model) {
    return model.id;
  },
  skippedNotice(ids) {
    return ids.length === 0 ? [] : [
      `Phala models that need hand-authored metadata (no lab file, a phala/ variant, or an unknown endpoint): ${ids.join(", ")}`,
    ];
  },
  translateModel(model, context) {
    const endpoints = model.supported_endpoints;
    if (endpoints.includes(CHAT) && model.output_modalities.includes("text")) return chatModel(model, context);
    if (endpoints.includes(TRANSCRIPTIONS)) return transcriptionModel(model, context);
    if (endpoints.includes(IMAGES)) return imageModel(model, context);
    if (endpoints.includes(SYSTEMONE)) return systemOneModel(model, context);
    return undefined;
  },
} satisfies SyncProvider<PhalaModel>;

export async function fetchPhalaModels(fetcher: typeof fetch = fetch) {
  const response = await fetcher(API_ENDPOINT, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) {
    throw new Error(`Phala models request failed: ${response.status} ${response.statusText}`);
  }
  const parsed = PhalaResponse.parse(await response.json());
  if (parsed.data.length < MIN_LIVE_MODELS) {
    throw new Error(
      `Phala returned ${parsed.data.length} models, below the ${MIN_LIVE_MODELS} needed to`
        + " tell a retirement from a truncated response",
    );
  }
  return parsed;
}

/**
 * The lab model a new file points at. `phala/` IDs are Phala's own variants (LoRA adapters and
 * other fine-tunes): the catalog doesn't name their base model, so they are authored by hand.
 */
export function phalaBaseModel(id: string) {
  if (id.startsWith("phala/")) return undefined;
  return resolveModelMetadataBaseModel(id);
}

/**
 * Reasoning controls, only when the catalog lists the effort levels the route takes. Without
 * `supported_efforts` the object doesn't say which levels work, so a file's authored controls
 * are kept and a new reasoning model is left for hand-authoring.
 */
export function phalaReasoningControls(reasoning: PhalaModel["reasoning"]) {
  const listed = reasoning?.supported_efforts ?? [];
  if (reasoning == null || listed.length === 0) return undefined;
  const efforts = [...listed].sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b));
  const effort = ReasoningOption.safeParse({ type: "effort", values: efforts });
  if (!effort.success || efforts.some((value) => !EFFORT_ORDER.includes(value))) return undefined;
  const options: z.infer<typeof ReasoningOption>[] = [];
  let header = "";
  // Switchable with no "none" level: reasoning.enabled = false is the off switch.
  if (!reasoning.mandatory && !efforts.includes("none")) {
    options.push({ type: "toggle" });
    header += "# Toggle: reasoning.enabled = true|false (catalog reasoning.mandatory = false)\n";
  }
  options.push(effort.data);
  header += `# Effort: reasoning_effort = ${efforts.join("|")} (catalog reasoning.supported_efforts)\n`;
  if (reasoning.supports_max_tokens === true) {
    options.push({ type: "budget_tokens" });
    header += "# Budget: reasoning.max_tokens (catalog reasoning.supports_max_tokens)\n";
  }
  const defaultEffort = reasoning.default_effort != null && efforts.includes(reasoning.default_effort)
    ? { type: "effort", value: reasoning.default_effort }
    : undefined;
  return { options, default: defaultEffort, header };
}

function chatModel(model: PhalaModel, context: Context) {
  const authored = context.authored(model.id);
  const baseModel = authored?.base_model ?? phalaBaseModel(model.id);
  if (baseModel === undefined) return undefined;
  const lab = labFile(baseModel);
  if (lab === undefined) return undefined;

  const reasoning = model.supported_features.includes("reasoning");
  const controls = reasoning ? phalaReasoningControls(model.reasoning) : undefined;
  if (reasoning && controls === undefined && authored === undefined) {
    throw new MissingReasoningOptionsError(
      model.id,
      `reasoning model (base ${baseModel}) whose catalog entry lists no supported_efforts; author its controls by hand`,
    );
  }

  // The catalog lists kinds (text, image, video). Each kind takes the lab's MIME types; a kind the
  // lab has no type for is left out and reported, since nothing documents its formats.
  const labKinds = new Set(lab.input.map(kindOf));
  const kinds = model.input_modalities.filter((kind) => kind === "text" || labKinds.has(kind));
  const dropped = model.input_modalities.filter((kind) => !kinds.includes(kind));
  const input = ["text", ...kinds.filter((kind) => kind !== "text")];

  const cacheRead = model.pricing.input_cache_read;
  const values = {
    ...withoutBase(authored),
    // Only Phala's own models take the catalog's name ("Phala: " dropped). Other names carry a
    // "Lab: " prefix; they keep the lab's spelling.
    ...(model.id.startsWith("phala/") ? { name: model.name.replace(/^Phala: /, "") } : {}),
    attachment: input.length > 1,
    tool_call: model.supported_features.includes("tools"),
    structured_output: model.supported_features.includes("structured_outputs"),
    reasoning,
    reasoning_options: controls?.options,
    ...(authored === undefined && reasoning ? { interleaved: { field: "reasoning_content" as const } } : {}),
    cost: {
      ...authored?.cost,
      input: perTokenToPerMillion(model.pricing.prompt),
      output: perTokenToPerMillion(model.pricing.completion),
      cache_read: cacheRead == null ? undefined : perTokenToPerMillion(cacheRead),
    },
    limit: phalaLimit(model, authored),
    modalities: { input: input as SyncedFullModel["modalities"]["input"], output: ["text"] as SyncedFullModel["modalities"]["output"] },
  };
  const translated = factorBaseModel(baseModel, values, values.limit, authored?.base_model_omit);

  const v2Set: Record<string, unknown> = {};
  if (translated.modalities?.input !== undefined) {
    v2Set["modalities.input"] = input.flatMap((kind) => kind === "text" ? ["text"] : lab.input.filter((item) => kindOf(item) === kind));
  }
  // A billed cache read means the host caches prompts; it states no mechanism, so a file without
  // cache kinds gets `implicit`, and authored details stay.
  if (cacheRead != null) v2Set["capabilities.cache"] = (current: unknown) => current ?? { implicit: true };
  if (controls !== undefined) v2Set["capabilities.reasoning.default"] = controls.default;

  return {
    id: model.id,
    model: translated,
    header: "# Generated by bun models:sync phala from https://inference.phala.com/v1/models.\n"
      + "# Prices are USD per million tokens (catalog pricing is USD per token); a cache-read price sets implicit caching.\n"
      + (controls?.header ?? ""),
    v2Set,
    notices: dropped.length === 0 ? [] : [
      `Phala ${model.id}: catalog input ${dropped.join(", ")} left out; the lab ${baseModel} lists no ${dropped.join(" or ")} formats`,
    ],
  };
}

/**
 * `context_length` and `max_output_length` as the catalog states them: input and output share
 * the context on Phala's deployments, so an output equal to the context is a real cap. A field
 * the catalog leaves out keeps the file's value (or the lab's).
 */
export function phalaLimit(model: PhalaModel, authored: ExistingModel | undefined) {
  return {
    ...authored?.limit,
    context: model.context_length ?? authored?.limit?.context,
    output: model.max_output_length ?? authored?.limit?.output,
  };
}

/** The limits the catalog states for a new media file. */
function statedLimit(model: PhalaModel) {
  const limit = {
    ...(model.context_length == null ? {} : { context: model.context_length }),
    ...(model.max_output_length == null ? {} : { output: model.max_output_length }),
  };
  return Object.keys(limit).length === 0 ? {} : { limit };
}

/** An existing media or System One file with its catalog limits and v1 cost applied. */
function patchedFile(authored: ExistingModel, model: PhalaModel, cost?: SyncedFullModel["cost"]): SyncedModel {
  const limit = phalaLimit(model, authored);
  const values = { ...withoutBase(authored), limit, ...(cost === undefined ? {} : { cost }) };
  return authored.base_model === undefined
    ? values as SyncedModel
    : factorBaseModel(authored.base_model, values, limit, authored.base_model_omit);
}

// Transcription rows are billed per second of audio.
function transcriptionModel(model: PhalaModel, context: Context) {
  const price = mediaPrice(model.pricing.audio_transcription);
  if (price === undefined) return undefined;
  const cost = { unit: "second", price };
  const authored = context.authored(model.id);
  if (authored !== undefined) return { id: model.id, model: patchedFile(authored, model), v2Set: { "cost.audio.input": cost } };
  const baseModel = phalaBaseModel(model.id);
  // A lab model of another type (a chat model with audio input) needs hand-authored overrides.
  if (baseModel === undefined || labFile(baseModel)?.type !== "transcription") return undefined;
  return {
    id: model.id,
    v2: {
      schema: 2,
      v2_only: true,
      base_model: baseModel,
      ...statedLimit(model),
      api: { transcriptions: { sdk: TRANSCRIPTION_SDK } },
      cost: { audio: { input: cost } },
    },
    header: "# Generated by bun models:sync phala from https://inference.phala.com/v1/models.\n"
      + "# Price: pricing.audio_transcription, USD per started second of input audio.\n",
  } satisfies SyncedV2Model;
}

// Image rows are billed per returned image; the catalog's per-token prices are 0.
function imageModel(model: PhalaModel, context: Context) {
  const price = mediaPrice(model.pricing.image_generation);
  if (price === undefined) return undefined;
  const cost = { unit: "image", price };
  const authored = context.authored(model.id);
  if (authored !== undefined) return { id: model.id, model: patchedFile(authored, model), v2Set: { "cost.image.output": cost } };
  const baseModel = phalaBaseModel(model.id);
  if (baseModel === undefined || labFile(baseModel)?.type !== "image") return undefined;
  return {
    id: model.id,
    v2: {
      schema: 2,
      v2_only: true,
      base_model: baseModel,
      ...statedLimit(model),
      api: { images: { sdk: IMAGES_SDK } },
      cost: { image: { output: cost } },
    },
    header: "# Generated by bun models:sync phala from https://inference.phala.com/v1/models.\n"
      + "# Price: pricing.image_generation, USD per returned image.\n",
  } satisfies SyncedV2Model;
}

// System One (decision) rows keep their hand-authored file; the catalog owns the token prices and limits.
function systemOneModel(model: PhalaModel, context: Context) {
  const authored = context.authored(model.id);
  if (authored === undefined) return undefined;
  const cost = {
    ...authored.cost,
    input: perTokenToPerMillion(model.pricing.prompt),
    output: perTokenToPerMillion(model.pricing.completion),
  } as SyncedFullModel["cost"];
  return { id: model.id, model: patchedFile(authored, model, cost) };
}

function mediaPrice(value: string | null | undefined) {
  if (value == null) return undefined;
  const price = Number(value);
  return Number.isFinite(price) && price > 0 ? price : undefined;
}

function withoutBase(authored: ExistingModel | undefined) {
  if (authored === undefined) return {};
  const { base_model: _base, base_model_omit: _omit, ...rest } = authored;
  return rest;
}

function kindOf(item: string) {
  return item === "application/pdf" ? "pdf" : item.split("/")[0]!;
}

/** The lab file's v2 type and input list (MIME types). */
function labFile(modelID: string): { type?: string; input: string[] } | undefined {
  const filePath = path.join(MODELS_DIR, `${modelID}.toml`);
  if (!existsSync(filePath)) return undefined;
  const lab = Bun.TOML.parse(readFileSync(filePath, "utf8")) as { type?: string; modalities?: { input?: string[] } };
  return { type: lab.type, input: lab.modalities?.input ?? ["text"] };
}
