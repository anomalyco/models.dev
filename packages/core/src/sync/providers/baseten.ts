import { readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";

import { describeModel } from "../../describe.js";
import type {
  ExistingModel,
  SyncProvider,
  SyncedBaseModel,
  SyncedFullModel,
  SyncedModel,
} from "../index.js";
import { exactInputTypes, mimeKind } from "../mime.js";
import { MissingReasoningOptionsError } from "../missing-reasoning-options.js";
import { factorBaseModel, resolveCanonicalBaseModel } from "./openrouter.js";

const API_ENDPOINT = "https://inference.baseten.co/v1/models";
const MODELS_DIR = path.join(import.meta.dirname, "..", "..", "..", "..", "..", "models");
const DECISION_PREFIX = "decision-models/";
const DECISION_HEADER = "# Decision model: POST /v1/systemone (https://docs.baseten.co/inference/model-apis/decision-models)\n"
  + "# Images go as image_url parts in a user message inside state.messages, which no media_input value describes (https://docs.baseten.co/reference/inference-api/system-one.md).\n";

const Price = z.union([z.string(), z.number()]);

export const BasetenModel = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  context_length: z.number().int().positive(),
  // Decision models generate no text, so they list no completion limit.
  max_completion_tokens: z.number().int().positive().optional(),
  input_modalities: z.array(z.string()),
  output_modalities: z.array(z.string()),
  pricing: z.object({
    prompt: Price,
    completion: Price,
    input_cache_read: Price.optional(),
  }).passthrough(),
  supported_features: z.array(z.string()),
  supported_sampling_parameters: z.array(z.string()),
}).passthrough();

export const BasetenResponse = z.object({
  data: z.array(BasetenModel),
}).passthrough();

export type BasetenModel = z.infer<typeof BasetenModel>;

export const baseten = {
  id: "baseten",
  name: "Baseten",
  modelsDir: "providers/baseten/models",
  deleteMissing: false,
  sourceID(model) {
    // Decision models without a lab file are reported by sourceNotices.
    return missingDecisionLab(model) === undefined ? model.id : undefined;
  },
  sourceNotices(models) {
    return models.flatMap((model) => {
      const lab = missingDecisionLab(model);
      return lab === undefined
        ? []
        : [`\`${model.id}\` was not created: decision models need a lab file at \`models/${lab}.toml\`.`];
    });
  },
  skippedNotice(ids) {
    if (ids.length === 0) return [];
    return [
      `${ids.length} Baseten models were not created because their slugs could not be mapped exactly to provider-agnostic metadata.`,
      `Skipped remote IDs: ${ids.map((id) => `\`${id}\``).join(", ")}`,
    ];
  },
  missingNotice(paths) {
    if (paths.length === 0) return [];
    return [
      `${paths.length} local Baseten models were absent from the catalog and were retained for manual lifecycle review.`,
      `Retained local paths: ${paths.map((item) => `\`${item}\``).join(", ")}`,
    ];
  },
  async fetchModels() {
    const key = process.env.BASETEN_API_KEY;
    if (key === undefined) throw new Error("Baseten sync requires BASETEN_API_KEY");
    return fetchBasetenModels(key);
  },
  parseModels(raw) {
    return BasetenResponse.parse(raw).data;
  },
  translateModel(model, context) {
    if (model.id.startsWith(DECISION_PREFIX)) {
      const v2 = buildBasetenDecisionModel(model, context.v2?.(model.id));
      if (v2 === undefined) return undefined;
      const documented = DOCUMENTED_LIMITS[model.id];
      const notices = documented !== undefined && documented.context !== model.context_length
        ? [`\`${model.id}\` keeps its documented context limit ${documented.context}; the catalog lists context_length ${model.context_length}.`]
        : undefined;
      return { id: model.id, v2, header: DECISION_HEADER, notices };
    }
    const existing = context.existing(model.id);
    const authored = context.authored(model.id);
    const baseModel = existing === undefined
      ? resolveBasetenBaseModel(model.id)
      : existing.base_model;
    if (existing === undefined && baseModel === undefined) return undefined;
    if (
      existing === undefined
      && (price(model.pricing.prompt) === undefined || price(model.pricing.completion) === undefined)
    ) return undefined;

    const built = buildBasetenModel(
      { ...model, input_modalities: withHandAddedKinds(model.input_modalities, context.v2?.(model.id)) },
      existing,
      baseModel,
      authored,
    );
    // The catalog states no reasoning controls, and without them a new file would say callers can't control
    // reasoning. Baseten's controls differ by model (https://docs.baseten.co/inference/model-apis/reasoning).
    if (existing === undefined && reasons(built, baseModel) && built.reasoning_options === undefined) {
      throw new MissingReasoningOptionsError(model.id, "Baseten's catalog lists no reasoning controls; author them from https://docs.baseten.co/inference/model-apis/reasoning before creating this model");
    }
    const pinned = authored?.limit?.output;
    const listed = model.max_completion_tokens;
    const documented = DOCUMENTED_LIMITS[model.id];
    const notices = [
      ...(pinned !== undefined && listed !== undefined && pinned !== listed
        ? [`\`${model.id}\` keeps its hand-set limit.output ${pinned}; the catalog lists max_completion_tokens ${listed}.`]
        : []),
      ...(documented !== undefined && (documented.context !== model.context_length || (pinned === undefined && documented.output !== undefined && documented.output !== listed))
        ? [`\`${model.id}\` keeps its documented limits (${documented.context} context, ${documented.output} output); the catalog lists context_length ${model.context_length} and max_completion_tokens ${listed}.`]
        : []),
    ];
    return {
      id: model.id,
      model: built,
      notices: notices.length > 0 ? notices : undefined,
      // Model APIs cache prompt prefixes automatically and bill cached input
      // at the catalog's input_cache_read price.
      v2Set: {
        ...basetenV2Set(built.cost?.cache_read, context.v2?.(model.id)),
        api: chatApis(model.id),
        "modalities.input": basetenInputTypes(baseModel),
      },
    };
  },
} satisfies SyncProvider<BasetenModel>;

// Model APIs also serve the Anthropic Messages API at POST /v1/messages and a
// stateless OpenAI Responses API at POST /v1/responses, for the same model slugs:
// https://docs.baseten.co/inference/model-apis/overview,
// https://docs.baseten.co/reference/inference-api/responses
const MESSAGES_API = {
  sdk: { aisdk: "@ai-sdk/anthropic", opencodeai: "@opencode/ai/providers/anthropic-compatible" },
};
const RESPONSES_API = {
  sdk: { aisdk: "@ai-sdk/openai", opencodeai: "@opencode/ai/providers/openai-compatible/responses" },
};

// Responses maps reasoning.effort to the same reasoning_effort values as Chat
// Completions on every chat model but GPT OSS 120B, whose Responses endpoint
// rejects effort "max" (accepts none..xhigh only) and returns no reasoning
// items (live, 2026-12-08). It lists Chat Completions and Messages only.
const NO_RESPONSES_API = new Set(["openai/gpt-oss-120b"]);

// A chat model's APIs: its own first table (what v1 reads; an empty table takes
// the provider's Chat Completions API), then Messages, then Responses. Messages
// and Responses keep their hand-authored per-API capabilities (tool search is
// tested per model and API: https://docs.baseten.co/inference/model-apis/deferred-tool-loading).
export function chatApis(id: string) {
  return (current: unknown): Record<string, unknown> => {
    const { messages, responses, ...own } = record(current) ?? {};
    return {
      ...(Object.keys(own).length > 0 ? own : { "chat-completions": {} }),
      messages: withOwnCapabilities(MESSAGES_API, messages),
      ...(NO_RESPONSES_API.has(id) ? {} : { responses: withOwnCapabilities(RESPONSES_API, responses) }),
    };
  };
}

function withOwnCapabilities(api: Record<string, unknown>, current: unknown) {
  const capabilities = record(current)?.capabilities;
  return capabilities === undefined
    ? structuredClone(api)
    : { ...structuredClone(api), capabilities: structuredClone(capabilities) };
}

function record(value: unknown) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

// Model APIs cache prompt prefixes automatically ("Caching is automatic and
// requires no request flags") and bill cached input at input_cache_read.
export function basetenV2Set(cacheRead: number | undefined, current: Record<string, unknown> | undefined) {
  const capabilities = current?.capabilities as Record<string, unknown> | undefined;
  if (cacheRead === undefined && capabilities?.cache === undefined) return undefined;
  return {
    "capabilities.cache": cacheRead === undefined ? undefined : { implicit: true },
  };
}

// Both packages post to `${baseURL}/systemone`. OpenCode's baseten/decisions entry, not
// the generic system-one protocol (which sends images as `assets`), puts images
// where Baseten reads them: parts of a user message in state.messages.
const SYSTEMONE_SDK = { aisdk: "@ai-sdk/typesafe-ai", opencodeai: "@opencode/ai/providers/baseten/decisions" };

// Decision models are served on POST /v1/systemone, not chat completions, so
// they are v2-only. The catalog's `name` is the Base Labs lab model ID.
export function buildBasetenDecisionModel(
  model: BasetenModel,
  current: Record<string, unknown> | undefined,
) {
  const base = typeof current?.base_model === "string" ? current.base_model : `baseten/${model.name}`;
  const lab = labModel(base);
  const input = price(model.pricing.prompt);
  const output = price(model.pricing.completion);
  if (lab === undefined || input === undefined || output === undefined) return undefined;

  const doc: Record<string, unknown> = { schema: 2, v2_only: true, base_model: base };
  if (current?.status !== undefined) doc.status = current.status;
  const context = DOCUMENTED_LIMITS[model.id]?.context ?? model.context_length;
  if (context !== (lab.limit as { context?: number } | undefined)?.context) {
    doc.limit = { context };
  }
  const api = lab.type === "decision" ? { systemone: { sdk: SYSTEMONE_SDK } } : current?.api;
  if (api !== undefined) doc.api = api;
  doc.cost = { text: { input: { price: input }, output: { price: output } } };
  return doc;
}

// The lab model a decision model's catalog name points at, when that lab file is missing.
function missingDecisionLab(model: BasetenModel) {
  if (!model.id.startsWith(DECISION_PREFIX)) return undefined;
  const lab = `baseten/${model.name}`;
  return labModel(lab) === undefined ? lab : undefined;
}

// Baseten's image decoder rejects HEIC and HEIF ("image_decode_failed: Image decode: The image format could not be
// determined", 400; live on GLM-5.3 2026-10-21 and Kimi K3.1 Pro 2026-12-02), even where the lab lists them.
const UNDECODABLE = new Set(["image/heic", "image/heif"]);

// Baseten documents no per-model formats, so generic kinds take the lab's exact types, less those it can't decode.
export function basetenInputTypes(baseModel: string | undefined) {
  const exact = exactInputTypes(baseModel);
  return (values: string[] | undefined) => exact(values)?.filter((value) => !UNDECODABLE.has(value));
}

// The catalog under-lists some inputs (GLM-5.4 lists text and image, while Baseten's vision docs and a live MP4
// request show video works), so a kind a file adds by hand is kept. The catalog's kinds are always written.
export function withHandAddedKinds(listed: string[], current: Record<string, unknown> | undefined) {
  const input = (current?.modalities as { input?: unknown } | undefined)?.input;
  if (!Array.isArray(input)) return listed;
  const kinds = new Set(listed.map((value) => value.toLowerCase()));
  const added = input
    .filter((value): value is string => typeof value === "string")
    .map(mimeKind)
    .filter((kind) => !kinds.has(kind));
  return [...listed, ...new Set(added)];
}

function reasons(model: SyncedModel, baseModel: string | undefined) {
  if (model.reasoning !== undefined) return model.reasoning;
  const lab = baseModel === undefined ? undefined : labModel(baseModel);
  return (lab?.capabilities as { reasoning?: { supported?: boolean } } | undefined)?.reasoning?.supported === true;
}

function labModel(modelID: string) {
  try {
    return Bun.TOML.parse(readFileSync(path.join(MODELS_DIR, `${modelID}.toml`), "utf8")) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

export async function fetchBasetenModels(
  key: string,
  fetcher: typeof fetch = fetch,
) {
  const response = await fetcher(API_ENDPOINT, {
    headers: { Authorization: `Api-Key ${key}` },
  });
  if (!response.ok) {
    throw new Error(`Baseten models request failed: ${response.status} ${response.statusText}`);
  }
  return BasetenResponse.parse(await response.json());
}

function price(value: string | number | undefined) {
  if (value === undefined || value === "") return undefined;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0
    ? Math.round(number * 1_000_000_000_000) / 1_000_000
    : undefined;
}

export function buildBasetenModel(
  model: BasetenModel,
  existing: ExistingModel | undefined,
  baseModel = existing === undefined ? resolveBasetenBaseModel(model.id) : existing.base_model,
  authored?: ExistingModel,
): SyncedModel {
  const features = new Set(model.supported_features);
  const samplingParameters = new Set(model.supported_sampling_parameters);
  const input = modalities(model.input_modalities, existing?.modalities?.input ?? ["text"]);
  const output = modalities(model.output_modalities, existing?.modalities?.output ?? ["text"]);
  const inputCost = price(model.pricing.prompt);
  const outputCost = price(model.pricing.completion);
  const cost = inputCost !== undefined && outputCost !== undefined
    ? {
        input: inputCost,
        output: outputCost,
        reasoning: existing?.cost?.reasoning,
        cache_read: price(model.pricing.input_cache_read) ?? existing?.cost?.cache_read,
        cache_write: existing?.cost?.cache_write,
        tiers: existing?.cost?.tiers,
      }
    : existing?.cost;
  // Explicit provider limits are serving overrides and sync pins. Baseten's
  // catalog has returned a model's context window as its completion limit.
  const documented = DOCUMENTED_LIMITS[model.id];
  const outputLimit = authored?.limit?.output ?? documented?.output ?? model.max_completion_tokens;
  if (outputLimit === undefined) {
    throw new Error(`Baseten model ${model.id} has incomplete token limits required for sync`);
  }
  const limit = {
    context: documented?.context ?? model.context_length,
    input: existing?.limit?.input,
    output: outputLimit,
  };
  // Model facts (family, dates, knowledge, open weights) belong to the lab file
  // that a base_model entry inherits; only standalone definitions carry them,
  // and only standalone definitions get a generated description.
  const facts = baseModel === undefined ? existing : undefined;
  const values: Partial<SyncedFullModel> = {
    name: model.name ?? existing?.name,
    description: existing?.description ?? (baseModel !== undefined ? undefined : describeModel({
      id: model.id,
      name: model.name ?? existing?.name,
      family: existing?.family,
      reasoning: features.has("reasoning") || existing?.reasoning,
      tool_call: features.has("tools") || existing?.tool_call,
      structured_output: features.has("structured_outputs") || existing?.structured_output,
      open_weights: existing?.open_weights,
      limit,
      modalities: { input, output },
    })),
    family: facts?.family,
    release_date: facts?.release_date,
    last_updated: facts?.last_updated,
    attachment: input.some((value) => value !== "text"),
    reasoning: features.has("reasoning") || existing?.reasoning,
    reasoning_options: existing?.reasoning_options,
    temperature: samplingParameters.has("temperature"),
    tool_call: features.has("tools") || existing?.tool_call,
    structured_output: features.has("structured_outputs") || existing?.structured_output,
    // A base_model file may keep its own knowledge cutoff (e.g. an unsourced
    // host value where the lab states none); the sync never adds one.
    knowledge: baseModel === undefined ? existing?.knowledge : authored?.knowledge,
    open_weights: facts?.open_weights,
    status: existing?.status,
    interleaved: existing?.interleaved,
    cost,
    limit,
    modalities: { input, output },
  };

  if (baseModel !== undefined) {
    if (limit.context === undefined || limit.output === undefined) {
      throw new Error(`Baseten model ${model.id} has incomplete token limits required for sync`);
    }
    const factored = factorBaseModel(
      baseModel,
      values,
      limit,
      existing?.base_model_omit,
    ) as SyncedBaseModel;
    // A file that lists its own inputs keeps them even when its kinds match the lab's: the lab's exact list can
    // name formats Baseten rejects (HEIC) or never tested, so dropping the table would widen the inputs.
    const kept = authored?.modalities !== undefined && factored.modalities === undefined
      ? { ...factored, modalities: { input, output } }
      : factored;
    if (authored?.limit?.output === undefined) return kept;

    return {
      ...kept,
      limit: {
        ...factored.limit,
        output: authored.limit.output,
      },
    };
  }

  const required = z.object({
    name: z.string(),
    release_date: z.string(),
    last_updated: z.string(),
    description: z.string(),
    open_weights: z.boolean(),
    cost: z.object({ input: z.number(), output: z.number() }),
  }).safeParse(values);
  if (!required.success) {
    throw new Error(`Baseten model ${model.id} has incomplete local metadata required for sync`);
  }
  return values as SyncedFullModel;
}

// Limits from the Model APIs and Decision models supported-models tables ("Use the limits in this table when configuring
// requests"; https://docs.baseten.co/inference/model-apis/overview, https://docs.baseten.co/inference/model-apis/decision-models)
// where GET /v1/models reports a different context window, so the file can inherit the documented values instead of the catalog's.
const DOCUMENTED_LIMITS: Record<string, { context: number; output?: number }> = {
  // Table: 131k / 131k; /v1/models: context_length and max_completion_tokens 128,072.
  "openai/gpt-oss-120b": { context: 131_072, output: 131_072 },
  // Decision-models table: 131,072 tokens; /v1/models reports 16,384, though POST /v1/systemone accepted 22,105 tokens (live 2026-12-19).
  "decision-models/baseten-groundhog-latest": { context: 131_072 },
};

// Slugs whose lab ID can't be derived from the slug, each mapped to one exact lab file.
const LAB_ALIASES: Record<string, string> = {
  "reflection/Beam-1.0": "reflection/beam-1.0-501b-a23b",
};

export function resolveBasetenBaseModel(id: string) {
  const alias = LAB_ALIASES[id];
  if (alias !== undefined) return labModel(alias) === undefined ? undefined : alias;
  const [prefix, ...parts] = id.split("/");
  if (prefix === undefined || parts.length === 0) return undefined;
  const canonicalPrefix = {
    "deepseek-ai": "deepseek",
    "meta-models": "meta",
    MiniMaxAI: "minimax",
    moonshotai: "moonshotai",
    nvidia: "nvidia",
    "zai-org": "zai",
  }[prefix];
  if (canonicalPrefix === undefined) return resolveCanonicalBaseModel(id);
  const model = parts.join("/").toLowerCase();
  const resolved = resolveCanonicalBaseModel(`${canonicalPrefix}/${model}`);
  // NVIDIA's slugs repeat the lab in the model name (nvidia/NVIDIA-Nemotron-…); its lab files don't.
  if (resolved !== undefined || prefix !== "nvidia" || !model.startsWith("nvidia-")) return resolved;
  return resolveCanonicalBaseModel(`nvidia/${model.slice("nvidia-".length)}`);
}

type Modality = "text" | "audio" | "image" | "video" | "pdf";

function modalities(values: string[], fallback: Modality[]): Modality[] {
  const allowed = new Set<Modality>(["text", "audio", "image", "video", "pdf"]);
  const result = values
    .map((value) => value.toLowerCase())
    .filter((value): value is Modality => allowed.has(value as Modality));
  return [...new Set(result.length > 0 ? result : fallback)];
}
