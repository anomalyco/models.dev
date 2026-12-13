import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { z } from "zod";

import type { SyncProvider, SyncedModel, SyncedV2Model } from "../index.js";
import { MissingReasoningOptionsError } from "../missing-reasoning-options.js";
import { factorBaseModel } from "./openrouter.js";

// Atlara is an OpenAI-compatible inference API (https://cloud.atlara.ai/docs). Its public catalogue
// (no key) carries the data synced here: hosted price (USD per 1M tokens), context window, which
// reasoning_effort levels Atlara forwards for the model, and a measured coding score per model.
// https://api.atlara.ai/v1/model-catalogue
// ATLARA_MODELS_URL overrides the endpoint for testing.
const API_ENDPOINT = process.env.ATLARA_MODELS_URL ?? "https://api.atlara.ai/v1/model-catalogue";

// Only models a coding agent can use are listed: chat with tools, priced, and measured as
// coding-capable. Atlara's `task_fit.coding` is its own eval score (0-1) for coding work.
const MIN_CODING_SCORE = 0.6;

const MODELS_DIR = path.join(import.meta.dirname, "..", "..", "..", "..", "..", "models");

function baseModelExists(modelID: string): boolean {
  return existsSync(path.join(MODELS_DIR, `${modelID}.toml`));
}

function labLimit(modelID: string): { context?: number; output?: number } {
  const file = path.join(MODELS_DIR, `${modelID}.toml`);
  if (!existsSync(file)) return {};
  const limit = (Bun.TOML.parse(readFileSync(file, "utf8")) as any)?.limit ?? {};
  return {
    context: typeof limit.context === "number" ? limit.context : undefined,
    output: typeof limit.output === "number" ? limit.output : undefined,
  };
}

// The lab model's documented context window. A relay cannot serve more than the model supports,
// so a larger figure in Atlara's catalogue is capped here rather than republished.
function labContext(modelID: string): number | undefined {
  return labLimit(modelID).context;
}

// Atlara's reasoning_effort ladder (OpenRouter's unified levels); its catalogue lists no other value.
const REASONING_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

// The public catalogue lists every enabled model (76 rows on 2026-12-13, local ones included), and
// absence deletes a file: a shorter list is treated as truncated, not as a mass retirement.
const MIN_CATALOGUE_ROWS = 20;
// Fewer listed models than this after filtering also points at a broken response, not a retirement.
const MIN_LISTED_MODELS = 5;

export const AtlaraModel = z
  .object({
    model_id: z.string(),
    /** models.dev lab model id, when Atlara's catalogue states it. */
    models_dev_id: z.string().nullish(),
    capabilities: z.array(z.string()).nullish(),
    context_window: z.number().nullish(),
    deprecated: z.boolean().nullish(),
    price_in_hosted: z.number().nullish(),
    price_out_hosted: z.number().nullish(),
    supported_reasoning_efforts: z.array(z.string()).nullish(),
    task_fit: z.object({ coding: z.number().nullish() }).passthrough().nullish(),
  })
  .passthrough();

export type AtlaraModel = z.infer<typeof AtlaraModel>;

export const AtlaraResponse = z
  .object({
    data: z.array(AtlaraModel).min(1, "Atlara returned an empty catalogue; refusing to remove local models"),
  })
  .passthrough()
  .refine(
    (response) => response.data.length >= MIN_CATALOGUE_ROWS,
    "Atlara returned a truncated catalogue; refusing to remove local models",
  )
  .refine(
    (response) => new Set(response.data.map((model) => model.model_id)).size === response.data.length,
    "Atlara returned duplicate model IDs",
  );

// Atlara catalogue id -> models.dev lab model, for rows whose catalogue entry has no models_dev_id.
const BASE_MODEL: Record<string, string> = {
  "Claude-Opus-5.5": "anthropic/claude-opus-5-5",
  "sonnet-5.5": "anthropic/claude-sonnet-5-5",
  "claude-haiku-5.5": "anthropic/claude-haiku-5-5",
  "gpt-6-astra": "openai/gpt-6-astra",
  "gpt-sol-6.2": "openai/gpt-6.2-sol",
  "gpt-6-1-terra": "openai/gpt-6.1-terra",
  "gpt-6-luna": "openai/gpt-6-luna",
  "gemini-4-argon": "google/gemini-4-argon",
  "gemini-3.8-flash": "google/gemini-3.8-flash",
  "gemini-3.1-pro-preview": "google/gemini-3.1-pro-preview",
  "gemma4:26b": "google/gemma-4-26b-a4b-it",
  "grok-4.6": "xai/grok-4.6",
  "GLM-5.3": "zhipuai/glm-5.3",
  "DeepSeek-V4.1-Flash": "deepseek/deepseek-v4.1-flash",
  "deepseek/deepseek-v4-flash": "deepseek/deepseek-v4-flash",
  "deepseek/deepseek-v4-pro": "deepseek/deepseek-v4-pro",
  "qwen/qwen3.8-27b": "alibaba/qwen3.8-27b",
  "qwen3.5:122b": "alibaba/qwen3.5-122b-a10b",
  "qwen3.6:35b": "alibaba/qwen3.6-35b-a3b",
  "qwen3-coder:30b": "alibaba/qwen3-coder-30b-a3b-instruct",
  "NVIDIA-Nemotron-3-Ultra-550B-A55B": "nvidia/nemotron-3-ultra-550b-a55b",
  "muse-glimmer": "meta/muse-glimmer-30b",
  "mistralai/Devstral-Small-2-24B-Instruct-2512": "mistral/devstral-small-2",
  "anthropic/claude-fable-5.2": "anthropic/claude-fable-5-2",
  "google/gemini-4-neon": "google/gemini-4-neon",
  "google/gemini-4-hydrogen": "google/gemini-4-hydrogen",
  "meta/muse-spark-1.3": "meta/muse-spark-1.3",
  "moonshotai/kimi-k3.1-pro": "moonshotai/kimi-k3.1-pro",
};

// Header for a new model file; an existing file keeps its own.
const MODEL_HEADER = [
  "# Synced from Atlara's public catalogue, https://api.atlara.ai/v1/model-catalogue:",
  "# hosted prices (price_in_hosted / price_out_hosted, USD per 1M tokens), context window, reasoning efforts.",
  "# Reasoning: Atlara accepts reasoning_effort and forwards only the levels listed for the model",
  "# (supported_reasoning_efforts); with none listed it drops the field, so the caller has no control.",
].join("\n");

// "auto" is Atlara's router, not a catalogue row: it is kept as a full file of its own.
const AUTO_ID = "auto";

function listed(model: AtlaraModel): boolean {
  const capabilities = model.capabilities ?? [];
  return (
    model.deprecated !== true &&
    capabilities.includes("chat") &&
    capabilities.includes("tool_use") &&
    (model.price_in_hosted ?? 0) > 0 &&
    (model.price_out_hosted ?? 0) > 0 &&
    (model.task_fit?.coding ?? 0) >= MIN_CODING_SCORE
  );
}

function baseModel(model: AtlaraModel): string | undefined {
  const id = model.models_dev_id ?? BASE_MODEL[model.model_id];
  return id !== undefined && baseModelExists(id) ? id : undefined;
}

// Atlara forwards reasoning_effort only at the levels it lists for the model and drops it
// otherwise, so a reasoning model with no listed levels has no caller control.
// Listed levels decide on their own: a model can have them without Atlara's coarse "reasoning" tag.
// A level outside the ladder is never dropped silently (that would publish "no caller control"):
// the model fails with MissingReasoningOptionsError, its file is kept and it is reported.
export function reasoningOptions(model: AtlaraModel): SyncedModel["reasoning_options"] {
  const listedEfforts = model.supported_reasoning_efforts ?? [];
  const unknown = listedEfforts.filter((effort) => !(REASONING_EFFORTS as readonly string[]).includes(effort));
  if (unknown.length > 0) {
    throw new MissingReasoningOptionsError(
      model.model_id,
      `Atlara's catalogue lists reasoning_effort levels models.dev doesn't know (${unknown.join(", ")}); review and author them`,
    );
  }
  const values = REASONING_EFFORTS.filter((effort) => listedEfforts.includes(effort));
  if (values.length > 0) return [{ type: "effort", values }];
  return (model.capabilities ?? []).includes("reasoning") ? [] : undefined;
}

// The context and output a listed model is served with: the catalogue's context capped at the lab's,
// and the lab's output capped at that context. Undefined when it has no lab model to resolve.
function servedLimit(model: AtlaraModel): { context: number; output: number } | undefined {
  const base = baseModel(model);
  if (base === undefined) return undefined;
  const lab = labLimit(base);
  if (lab.context === undefined) return undefined;
  const context = Math.min(model.context_window ?? lab.context, lab.context);
  return { context, output: Math.min(lab.output ?? context, context) };
}

// "auto" only routes a request to a model whose context window fits the prompt plus max_tokens
// (https://cloud.atlara.ai/docs, Model advice: "a context window large enough for it"), so it takes
// the largest context among the listed models. It doesn't filter on max_tokens, so its output limit
// is the smallest among them: it holds whichever listed model is picked.
export function autoLimit(models: AtlaraModel[]): { context: number; output: number } {
  const limits = models.map(servedLimit).filter((limit) => limit !== undefined);
  if (limits.length === 0) throw new Error("Atlara: no listed model resolves to a lab model; cannot size auto");
  return {
    context: Math.max(...limits.map((limit) => limit.context)),
    output: Math.min(...limits.map((limit) => limit.output)),
  };
}

export const AUTO_HEADER = [
  '# Atlara\'s router: "auto" picks a model per request from the workspace\'s enabled models, so tools and',
  "# images depend on the model it picks. Billed at the picked model's hosted price; no price of its own.",
  "# Sources (accessed 2026-12-13): https://cloud.atlara.ai/docs (model, reasoning_effort, Model advice),",
  "# https://api.atlara.ai/v1/model-catalogue (public, no key).",
  "# Reasoning: no caller control. The docs say reasoning_effort is \"ignored or clamped for models that",
  "# do not declare support\": the router clamps it to the levels of whichever model it picks and drops",
  "# it for a model with none, so auto has no fixed levels of its own.",
  "# Limit (synced): auto only picks a model whose context window fits the prompt plus max_tokens, so",
  "# context is the largest served context among the listed Atlara models; max_tokens is not used to",
  "# pick, so output is the smallest output limit among them and holds whichever model is picked.",
  "# release_date: the day Atlara's router started accepting model \"auto\" (Atlara's release record; no",
  "# public changelog states it).",
].join("\n");

export function autoModel(limit: { context: number; output: number }): SyncedV2Model {
  return {
    id: AUTO_ID,
    header: AUTO_HEADER,
    v2: {
      schema: 2,
      name: "Atlara Auto",
      description: "Router that picks an Atlara model for each request",
      family: "auto",
      open_weights: false,
      release_date: "2026-06-19",
      modalities: { input: ["text", "image/png", "image/jpeg", "image/webp"], output: ["text"] },
      capabilities: { tools: { supported: true }, reasoning: { supported: false }, temperature: true },
      limit,
    },
  };
}

type Source = AtlaraModel | { model_id: typeof AUTO_ID; auto: true; limit: { context: number; output: number } };

/** The public catalogue; no key is sent. */
export async function fetchAtlaraModels(fetcher: typeof fetch = fetch) {
  const response = await fetcher(API_ENDPOINT);
  if (!response.ok) {
    throw new Error(`Atlara request failed: ${response.status} ${response.statusText}`);
  }
  return response.json();
}

export const atlaraCloud = {
  id: "atlara-cloud",
  name: "Atlara Cloud",
  modelsDir: "providers/atlara-cloud/models",
  deleteMissing: true,
  fetchModels: () => fetchAtlaraModels(),
  parseModels(raw) {
    const models = AtlaraResponse.parse(raw).data.filter(listed);
    if (models.length < MIN_LISTED_MODELS) {
      throw new Error(
        `Atlara's catalogue lists only ${models.length} coding models; refusing to remove local models from a truncated response`,
      );
    }
    return [{ model_id: AUTO_ID, auto: true, limit: autoLimit(models) }, ...models] as Source[];
  },
  sourceID(model) {
    return model.model_id;
  },
  // A listed model whose lab model models.dev lacks gets a missing-model issue.
  missingModelID(model) {
    return "auto" in model ? undefined : model.model_id;
  },
  translateModel(model, context) {
    if ("auto" in model) return autoModel((model as Extract<Source, { auto: true }>).limit);
    const base = context.existing(model.model_id)?.base_model ?? baseModel(model);
    if (base === undefined) return undefined;
    const existing = context.existing(model.model_id);
    const listed = model.context_window ?? existing?.limit?.context;
    const lab = labContext(base);
    const context_window = listed !== undefined && lab !== undefined ? Math.min(listed, lab) : listed;
    // Atlara states no output limit: the lab model's applies, and the runner caps it at a smaller context.
    const limit = context_window === undefined
      ? undefined
      : { context: context_window, input: existing?.limit?.input };
    return {
      id: model.model_id,
      header: MODEL_HEADER,
      model: factorBaseModel(
        base,
        {
          reasoning_options: reasoningOptions(model),
          limit,
          cost: { input: model.price_in_hosted!, output: model.price_out_hosted! },
        },
        limit,
        existing?.base_model_omit,
      ),
    };
  },
} satisfies SyncProvider<Source>;
