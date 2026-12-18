import { z } from "zod";

import type { ExistingModel, SyncProvider, SyncedModel } from "../index.js";

// Public, unscoped LLM catalog. Do not add credentials or use the media run API.
const ENDPOINT = "https://llm.protoface.com/v1/models";

const ProtofaceModel = z.object({
  id: z.string().min(1),
  pricing: z.object({
    unit: z.literal("USD per 1M tokens"),
    input: z.number().nonnegative(),
    cached_input: z.number().nonnegative(),
    output: z.number().nonnegative(),
  }).passthrough(),
}).passthrough();

export const ProtofaceResponse = z.object({
  object: z.literal("list"),
  data: z.array(ProtofaceModel).min(1, "Protoface returned an empty catalog; refusing to touch local models"),
}).passthrough().superRefine(({ data }, ctx) => {
  if (new Set(data.map(({ id }) => id)).size !== data.length) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Protoface returned duplicate model IDs" });
  }
});

export type ProtofaceModel = z.infer<typeof ProtofaceModel>;

// Sync only the three prices the public endpoint states. Keep capabilities,
// limits, APIs and lab identity hand-authored; missing/new IDs require review.
export const protoface = {
  id: "protoface",
  name: "Protoface",
  modelsDir: "providers/protoface/models",
  skipCreates: true,
  trackMissingModels: false,
  deleteMissing: false,
  sourceID(model) {
    return model.id;
  },
  skippedNotice(ids) {
    return ids.length ? [`Protoface LLMs not in the catalog yet: ${ids.join(", ")}`] : [];
  },
  missingNotice(paths) {
    return paths.map((file) => `Protoface no longer lists ${file}; retained for manual review.`);
  },
  async fetchModels() {
    const response = await fetch(ENDPOINT, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`Protoface catalog request failed: ${response.status} ${response.statusText}`);
    return response.json();
  },
  parseModels(raw) {
    return ProtofaceResponse.parse(raw).data;
  },
  translateModel(model, context) {
    const authored = context.authored(model.id);
    if (!authored) return undefined;
    return { id: model.id, model: buildProtofaceModel(model, authored) };
  },
} satisfies SyncProvider<ProtofaceModel>;

export function buildProtofaceModel(source: ProtofaceModel, authored: ExistingModel): SyncedModel {
  const { id: _id, ...preserved } = authored;
  return {
    ...preserved,
    cost: {
      ...authored.cost,
      input: source.pricing.input,
      cache_read: source.pricing.cached_input,
      output: source.pricing.output,
    },
  } as SyncedModel;
}
