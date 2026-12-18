import { z } from "zod";

import type { ExistingModel, SyncedFullModel, SyncedModel, SyncProvider } from "../index.js";
import { factorBaseModel } from "./openrouter.js";

const API_ENDPOINT = "https://commentllm.com/api/models";

// Prices are integer micro-dollars per 1M tokens (1_250_000 = $1.25).
const MicroUsd = z.number().int().nonnegative();

export const CommentLLMModel = z.object({
  id: z.string().min(1),
  context_window: z.number().int().positive(),
  max_output: z.number().int().positive(),
  input_micro_per_mtok: MicroUsd,
  cached_micro_per_mtok: MicroUsd,
  output_micro_per_mtok: MicroUsd,
}).passthrough();

// An empty list is a bad response, not a host that serves nothing.
export const CommentLLMResponse = z.array(CommentLLMModel).min(1);

export type CommentLLMModel = z.infer<typeof CommentLLMModel>;

export const commentllm = {
  id: "commentllm",
  name: "CommentLLM",
  modelsDir: "providers/commentllm/models",
  // The catalog has no base model or reasoning controls, so new IDs open an issue for a hand-authored file.
  skipCreates: true,
  sourceID(model) {
    return model.id;
  },
  skippedNotice(ids) {
    if (ids.length === 0) return [];
    return [
      `${ids.length} CommentLLM models were not created because the catalog lists no base model or reasoning controls: ${ids.map((id) => `\`${id}\``).join(", ")}`,
    ];
  },
  async fetchModels() {
    return fetchCommentLLMModels();
  },
  parseModels(raw) {
    return CommentLLMResponse.parse(raw);
  },
  translateModel(model, context) {
    const existing = context.existing(model.id);
    if (existing === undefined) return undefined;
    return { id: model.id, model: buildCommentLLMModel(model, existing) };
  },
} satisfies SyncProvider<CommentLLMModel>;

export async function fetchCommentLLMModels(fetcher: typeof fetch = fetch) {
  const response = await fetcher(API_ENDPOINT);
  if (!response.ok) {
    throw new Error(`CommentLLM models request failed: ${response.status} ${response.statusText}`);
  }
  return response.json();
}

// The catalog states prices and limits; everything else in the file is hand-authored and kept.
export function buildCommentLLMModel(model: CommentLLMModel, existing: ExistingModel): SyncedModel {
  const { base_model: baseModel, base_model_omit: baseModelOmit, ...current } = existing;
  const limit = { ...existing.limit, context: model.context_window, output: model.max_output };
  const values = {
    ...current,
    cost: {
      ...existing.cost,
      input: model.input_micro_per_mtok / 1e6,
      output: model.output_micro_per_mtok / 1e6,
      cache_read: model.cached_micro_per_mtok / 1e6,
    },
    limit,
  } as SyncedFullModel;
  return baseModel === undefined ? values : factorBaseModel(baseModel, values, limit, baseModelOmit);
}
