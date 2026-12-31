import { z } from "zod";

import { AuthoredModelShape } from "../../schema.js";
import type { SyncProvider } from "../index.js";
import { MissingReasoningOptionsError } from "../missing-reasoning-options.js";
import { resolveHuggingFaceBaseModel } from "./huggingface.js";
import { exactInput } from "./keln.js";
import { factorBaseModel, modelMetadata, rawLabModel } from "./openrouter.js";

// Public, no key needed; each row carries the model's prices, in USD per token.
// https://io.net/docs/reference/ai-models/get-models-list
const API_ENDPOINT = "https://api.intelligence.io.solutions/api/v1/models";

// Windows below the one the catalog lists.
const CONTEXT_CAPS: Record<string, number> = {
  // A live check on 2026-10-13 had POST /chat/completions reject requests above 131,072 tokens on both.
  "Qwen/Qwen3-Next-80B-A3B-Instruct": 131_072,
  "meta-llama/Llama-4-Maverick-17B-128E-Instruct-FP8": 131_072,
};

// Rows that carry another model's name and limits, by the name they carry (accessed 2026-12-29). Their
// limits are not used: the file keeps its own or the lab's until io.net corrects the row's name.
const MISLABELED_ROWS: Record<string, string> = {
  "MiniMaxAI/MiniMax-M2.7": "DeepSeek: DeepSeek V4 Flash 0731",
};

// The API reference describes prices as USD-per-million strings and the list as paginated; the endpoint
// serves per-token numbers and every model in one response. Either change fails here rather than writing
// prices a million times off or reading one page as a mass retirement.
const PerTokenPrice = z.number().finite().nonnegative().max(0.001, "IO.NET price is not per token");

export const IoNetModel = z.object({
  id: z.string().min(1),
  name: z.string().nullish(),
  context_window: z.number().int().positive(),
  // Null on many models; the output limit is then kept as authored or inherited from the lab.
  max_tokens: z.number().int().positive().nullish(),
  supports_reasoning: z.boolean(),
  supports_tools: z.boolean(),
  supports_prompt_cache: z.boolean(),
  input_modalities: z.array(z.string()).min(1),
  output_modalities: z.array(z.string()).min(1),
  input_token_price: PerTokenPrice,
  output_token_price: PerTokenPrice,
  cache_read_token_price: PerTokenPrice.nullish(),
}).passthrough();

export const IoNetResponse = z.object({
  data: z.array(IoNetModel).min(20, "IO.NET returned a truncated catalog"),
  pagination: z.object({ has_next: z.boolean() }).passthrough().nullish(),
}).passthrough().refine(
  (response) => response.pagination?.has_next !== true,
  "IO.NET returned one page of a paginated catalog",
).refine(
  (response) => new Set(response.data.map((model) => model.id)).size === response.data.length,
  "IO.NET returned duplicate model IDs",
);

export type IoNetModel = z.infer<typeof IoNetModel>;

const InputKind = AuthoredModelShape.shape.modalities.shape.input.element;

// IO.NET names models by their Hugging Face repo, so they resolve the way the Hugging Face
// router's do: org prefixes, lab directories, then the lab files' `[[weights]]` URLs.
export function ioNetBaseModel(id: string) {
  return resolveHuggingFaceBaseModel(id);
}

/** A chat model: text in, text out only. */
export function isChatModel(model: IoNetModel) {
  const output = model.output_modalities;
  return output.length === 1 && output[0] === "text" && model.input_modalities.includes("text");
}

// Per-token floats carry noise (3.99e-7 × 1e6 = 0.39899999999999997); prices keep 6 decimals.
export function perMillion(value: number) {
  return Number((value * 1_000_000).toFixed(6));
}

export async function fetchIoNetModels(fetcher: typeof fetch = fetch) {
  const response = await fetcher(API_ENDPOINT, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) {
    throw new Error(`IO.NET models request failed: ${response.status} ${response.statusText}`);
  }
  return response.json() as Promise<unknown>;
}

export const ioNet = {
  id: "io-net",
  name: "IO.NET",
  modelsDir: "providers/io-net/models",
  fetchModels: () => fetchIoNetModels(),
  parseModels(raw) {
    return IoNetResponse.parse(raw).data.filter(isChatModel);
  },
  sourceID(model) {
    return model.id;
  },
  // Skips are rows with no lab file to base them on; each opens a deduped missing-model issue.
  missingModelID(model) {
    return model.id;
  },
  skippedNotice(ids) {
    return ids.length === 0 ? [] : [`IO.NET models with no lab file to base them on: ${ids.join(", ")}`];
  },
  translateModel(model, context) {
    const authored = context.authored(model.id);
    const baseModel = authored?.base_model ?? ioNetBaseModel(model.id);
    if (baseModel === undefined) return undefined;
    const lab = modelMetadata(baseModel) as { type?: string };
    if ((lab.type ?? "chat") !== "chat") return undefined;

    // The catalog's supports_reasoning says nothing about controls, and they differ per model here:
    // `reasoning.enabled` and the effort levels are honoured on some deployments and ignored on others.
    // A model that newly reasons waits for researched controls; existing files keep their authored ones.
    if (model.supports_reasoning && context.existing(model.id)?.reasoning !== true) {
      throw new MissingReasoningOptionsError(
        model.id,
        "IO.NET's catalog lists supports_reasoning but not which reasoning fields the model honours; probe it and author its controls",
      );
    }

    const input = model.input_modalities.flatMap((value) => {
      const parsed = InputKind.safeParse(value);
      return parsed.success ? [parsed.data] : [];
    });
    const { base_model: _base, base_model_omit: omit, ...current } = authored ?? {};
    const mislabeled = model.name != null && MISLABELED_ROWS[model.id] === model.name;
    const limit = mislabeled ? { ...current.limit } : {
      ...current.limit,
      context: Math.min(model.context_window, CONTEXT_CAPS[model.id] ?? Infinity),
      output: model.max_tokens ?? current.limit?.output,
    };
    const cacheRead = model.supports_prompt_cache && model.cache_read_token_price != null
      ? perMillion(model.cache_read_token_price)
      : undefined;
    const built = factorBaseModel(baseModel, {
      // Name, description, knowledge, reasoning controls and other hand-authored fields are kept.
      ...current,
      attachment: input.some((value) => value !== "text"),
      reasoning: model.supports_reasoning,
      interleaved: model.supports_reasoning ? current.interleaved : undefined,
      tool_call: model.supports_tools,
      modalities: { input, output: ["text"] },
      cost: {
        ...current.cost,
        input: perMillion(model.input_token_price),
        output: perMillion(model.output_token_price),
        // A deployment without prompt caching bills no cached tokens, whatever cache price the row lists.
        cache_read: cacheRead,
      },
      limit,
    } as Parameters<typeof factorBaseModel>[1], limit, omit);

    // The catalog says whether a deployment caches prompts but not how, so a file's cache kinds are
    // kept and otherwise taken as implicit (io.net caches prefixes with no request markers).
    const v2Set: Record<string, unknown> = {
      "capabilities.cache": model.supports_prompt_cache
        ? (cache: unknown) => (cache !== null && typeof cache === "object" ? cache : { implicit: true })
        : false,
    };
    // An input that differs from the lab's takes the lab's exact MIME types for each kind listed.
    const labInput = (rawLabModel(baseModel)?.modalities as { input?: unknown } | undefined)?.input;
    if (built.modalities?.input !== undefined && Array.isArray(labInput)) {
      v2Set["modalities.input"] = exactInput(input, labInput as string[]);
    }
    return {
      id: model.id,
      model: built,
      header: `# Generated by bun models:sync io-net from ${API_ENDPOINT}.\n`
        + "# Prices are USD per million tokens; lab facts are inherited via base_model.\n",
      v2Set,
    };
  },
} satisfies SyncProvider<IoNetModel>;
