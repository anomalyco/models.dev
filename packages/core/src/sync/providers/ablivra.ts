import { z } from "zod";

import type { SyncedModel, SyncProvider } from "../index.js";

// https://ablivra.com/api/v1/forum/assortment.txt confirms USD per million tokens.
// The public price list excludes subscription-only models such as deepseek-unlimited.
const endpoint = "https://ablivra.com/api/dashboard/prices";
const rate = z.string().regex(/^\d+(\.\d+)?$/).transform(Number).pipe(z.number().finite().nonnegative());
const row = z.object({
  id: z.string().min(1),
  tools: z.boolean(),
  pricing: z.object({ input: rate, cached: rate, output: rate }),
});

export const ablivra = {
  id: "ablivra",
  name: "Ablivra",
  modelsDir: "providers/ablivra/models",
  skipCreates: true,
  trackMissingModels: false,
  deleteMissing: false,
  sourceID(model) {
    return model.id;
  },
  async fetchModels() {
    const response = await fetch(endpoint, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`Ablivra catalog request failed: ${response.status}`);
    return response.json();
  },
  parseModels(raw) {
    const { data } = z.object({ data: z.array(row).min(1) }).parse(raw);
    if (new Set(data.map((model) => model.id)).size !== data.length) throw new Error("Duplicate Ablivra model ID");
    return data.filter((model) => model.tools && model.id !== "deepseek-unlimited");
  },
  translateModel({ id, pricing }, context) {
    const authored = context.authored(id);
    if (!authored) return undefined;
    const { id: _id, ...preserved } = authored;
    return {
      id,
      model: {
        ...preserved,
        cost: { ...authored.cost, input: pricing.input, cache_read: pricing.cached, output: pricing.output },
      } as SyncedModel,
    };
  },
} satisfies SyncProvider<z.infer<typeof row>>;
