import { z } from "zod";

import type { ExistingModel, SyncedModel, SyncProvider } from "../index.js";
import { rawLabModel } from "./openrouter.js";

const API_ENDPOINT = "https://gateway.voight.xyz/v1/models";

// USD per token, as a decimal string.
const Rate = z.string().regex(/^\d+(\.\d+)?$/);

export const VoightModel = z.object({
  id: z.string().min(1),
  context_length: z.number().int().positive(),
  max_output_tokens: z.number().int().positive(),
  pricing: z.object({ prompt: Rate, completion: Rate }).passthrough(),
  // Present only while Voight serves the model at $0 to verified accounts.
  free_offer: z.object({}).passthrough().nullable().optional(),
}).passthrough();

export const VoightResponse = z.object({
  object: z.literal("list").optional(),
  data: z.array(VoightModel),
}).passthrough();

export type VoightModel = z.infer<typeof VoightModel>;

export const voight = {
  id: "voight",
  name: "Voight",
  modelsDir: "providers/voight/models",
  // Reasoning controls, image formats, API tables and headers are reviewed by hand. A created file would guess them.
  skipCreates: true,
  trackMissingModels: true,
  // The catalog leaves out a model while no source serves it, so a missing row is not a retirement.
  deleteMissing: false,
  sourceID(model) {
    return model.id;
  },
  skippedNotice(ids) {
    if (ids.length === 0) return [];
    return [
      `${ids.length} Voight models have no local catalog file and were not created; author their capabilities and reasoning controls by hand: ${ids.map((id) => `\`${id}\``).join(", ")}`,
    ];
  },
  missingNotice(paths) {
    if (paths.length === 0) return [];
    return [
      `${paths.length} local Voight models are missing from the public catalog and were retained; a human removes retired models: ${paths.map((path) => `\`${path}\``).join(", ")}`,
    ];
  },
  async fetchModels() {
    return fetchVoightModels();
  },
  parseModels(raw) {
    return parseVoightModels(raw);
  },
  translateModel(model, context) {
    const authored = context.authored(model.id);
    if (authored === undefined) return undefined;
    return { id: model.id, model: buildVoightModel(model, authored) };
  },
} satisfies SyncProvider<VoightModel>;

// The catalog is public, so the request sends no key.
export async function fetchVoightModels(fetcher: typeof fetch = fetch) {
  const response = await fetcher(API_ENDPOINT);
  if (!response.ok) {
    throw new Error(`Voight models request failed: ${response.status} ${response.statusText}`);
  }
  return response.json();
}

export function parseVoightModels(raw: unknown): VoightModel[] {
  const rows = VoightResponse.parse(raw).data;
  if (rows.length === 0) throw new Error("Voight model list is empty");
  const seen = new Set<string>();
  for (const model of rows) {
    if (seen.has(model.id)) throw new Error(`Duplicate Voight model ID: ${model.id}`);
    seen.add(model.id);
    // A free model says so in `free_offer`. $0 without it is a bad row and must not replace a paid price.
    if (dollars(model.pricing.prompt) === 0 && dollars(model.pricing.completion) === 0 && !model.free_offer) {
      throw new Error(`Voight model ${model.id} is listed at $0 without a free offer`);
    }
  }
  return rows;
}

// `authored` is the file's own fields, which the result keeps.
export function buildVoightModel(model: VoightModel, authored: ExistingModel): SyncedModel {
  const { cost, limit: _limit, ...rest } = authored;
  const limit = buildLimit(model, authored);
  return {
    ...rest,
    cost: { ...(cost ?? {}), input: dollars(model.pricing.prompt), output: dollars(model.pricing.completion) },
    ...(limit === undefined ? {} : { limit }),
  } as SyncedModel;
}

// USD per 1M tokens, without the binary noise of the multiplication.
function dollars(perToken: string) {
  return Number((Number(perToken) * 1_000_000).toFixed(6));
}

type Limit = Partial<NonNullable<ExistingModel["limit"]>>;

function buildLimit(model: VoightModel, authored: ExistingModel): Limit | undefined {
  const limit: Limit = { ...(authored.limit ?? {}) };
  const lab = authored.base_model === undefined ? undefined : (rawLabModel(authored.base_model)?.limit as Limit | undefined);
  // The file holds only what differs from its lab model.
  for (const [key, value] of [["context", model.context_length], ["output", model.max_output_tokens]] as const) {
    if (value === lab?.[key]) delete limit[key];
    else limit[key] = value;
  }
  return Object.keys(limit).length === 0 ? undefined : limit;
}
