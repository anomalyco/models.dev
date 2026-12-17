import { z } from "zod";

import type { LimitV2 } from "../../schema-v2.js";
import type { SyncProvider } from "../index.js";
import { factorBaseModel } from "./openrouter.js";

const endpoint = "https://api.tokedy.ai/api/v1/models";

// https://api.tokedy.ai/openapi.json exposes these prices in USD per million tokens.
// The tier describes the offering. available_now can change during a capacity outage.
const price = z.number().finite().nonnegative();
const tokens = z.number().int().positive();
const Model = z.object({
  id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/),
  tier: z.string(),
  context_length: tokens,
  max_output_tokens: tokens,
  max_images: tokens.nullable(),
  prices: z.object({ input: price, output: price, cached_input: price }),
  currency: z.literal("USD"),
}).refine(m => m.max_output_tokens <= m.context_length, "Tokedy output exceeds context");

const Page = z.object({
  data: z.array(Model).min(1),
  total_count: z.number().int().positive(),
  links: z.object({ next: z.string().nullable() }),
});

export async function fetchTokedyModels(fetcher: typeof fetch = fetch) {
  const rows: z.infer<typeof Model>[] = [];
  const signal = AbortSignal.timeout(30_000);
  let total: number | undefined;
  // Always request the same host, even when the server supplies a next link.
  for (;;) {
    const response = await fetcher(`${endpoint}?limit=100&offset=${rows.length}`, { signal });
    if (!response.ok) throw new Error(`Tokedy catalog request failed: ${response.status}`);
    const page = Page.parse(await response.json());
    total ??= page.total_count;
    rows.push(...page.data);
    if (page.total_count !== total || rows.length > total || (page.links.next !== null) !== (rows.length < total)) {
      throw new Error("Incomplete or inconsistent Tokedy catalog");
    }
    if (page.links.next === null) return rows;
  }
}

export const tokedy = {
  id: "tokedy",
  name: "Tokedy",
  modelsDir: "providers/tokedy/models",
  // The catalog doesn't identify the lab file, API variants or accepted image formats.
  // Report new IDs for review, and never delete an entry on a missing listing.
  skipCreates: true,
  deleteMissing: false,
  sourceID(model) {
    return model.tier === "available_now" ? model.id : undefined;
  },
  missingNotice(paths) {
    return paths.map(file => `Tokedy no longer lists ${file} as generally available. Review it manually.`);
  },
  fetchModels: fetchTokedyModels,
  parseModels(raw) {
    const models = z.array(Model).min(1).parse(raw);
    if (new Set(models.map(m => m.id)).size !== models.length) throw new Error("Duplicate Tokedy model ID");
    return models;
  },
  translateModel(model, context) {
    if (model.tier !== "available_now") return undefined;
    const current = context.authored(model.id);
    if (!current?.base_model) return undefined;
    const { base_model, base_model_omit, limit: previous, ...fields } = current;
    // Factor only the limits. Factoring the v1 input kinds would erase restrictions
    // such as the exclusion of GIFs on DeepSeek.
    const limit = { ...previous, context: model.context_length, output: model.max_output_tokens };
    const overrides = factorBaseModel(base_model, { limit }, limit, base_model_omit);
    const { context: _context, input: _input, output: _output, ...extra } =
      (context.v2?.(model.id)?.limit ?? {}) as LimitV2;
    if (model.max_images !== null) extra.image = { ...extra.image, max_per_request: model.max_images };
    const { input, output, cached_input } = model.prices;
    return {
      id: model.id,
      model: { ...fields, ...overrides, cost: { ...fields.cost, input, output, cache_read: cached_input } },
      // Keep v2-only limits separate from the v1 token limits used for comparison.
      v2Set: Object.keys(extra).length ? { limit: { ...overrides.limit, ...extra } } : undefined,
    };
  },
} satisfies SyncProvider<z.infer<typeof Model>>;
