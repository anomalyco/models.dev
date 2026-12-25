import { readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";

import type { ExistingModel, SyncedModel, SyncProvider } from "../index.js";

const API_ENDPOINT = "https://api.palepale.tech/v1/models";

// USD per 1M tokens as a decimal string. An empty or non-numeric string must
// fail the run, not be written as a free model.
const Price = z
  .string()
  .regex(/^\d+(?:\.\d+)?$/, "Palepale price is not a decimal string")
  .transform(Number);

export const PalepaleModel = z
  .object({
    id: z.string().min(1),
    context_window: z.number().int().positive(),
    max_output_tokens: z.number().int().positive(),
    pricing: z
      .object({
        input_per_1m_usd: Price,
        cached_input_per_1m_usd: Price,
        output_per_1m_usd: Price,
        cache_write_per_1m_usd: Price.optional(),
      })
      .passthrough(),
  })
  .passthrough();

export const PalepaleResponse = z
  .object({
    object: z.literal("list"),
    data: z.array(PalepaleModel).min(1),
  })
  .passthrough();

export type PalepaleModel = z.infer<typeof PalepaleModel>;

/** The fields read from a `models/<lab>/<model>.toml` file. */
export interface LabModel {
  open_weights: boolean;
  limit: { context: number; input?: number; output: number };
}

/** Listed IDs the catalog leaves out on purpose: Palepale's own model and its VIP member models. */
const LEFT_OUT = new Set([
  "palepale",
  "deepseek-v4.1-flash-1214-uncensored",
  "deepseek-v4.1-flash-1214-vip",
]);

/**
 * Palepale's public `/v1/models` states each model's prices in USD per 1M
 * tokens, its context window and its output limit. The sync owns those fields in
 * the existing TOMLs (`skipCreates`). Names, tools, reasoning levels and headers
 * stay hand-authored: the list doesn't always use the lab's reasoning levels.
 * The endpoint lists only models on sale at that moment, so a model missing from
 * one response is reported, not removed (`deleteMissing: false`).
 */
export const palepale = {
  id: "palepale",
  name: "Palepale",
  modelsDir: "providers/palepale/models",
  skipCreates: true,
  trackMissingModels: false,
  deleteMissing: false,
  sourceID(model) {
    return LEFT_OUT.has(model.id) ? undefined : model.id;
  },
  skippedNotice(ids) {
    return ids.map((id) => `Palepale lists \`${id}\`, which has no local \`base_model\` file; author it by hand.`);
  },
  missingNotice(paths) {
    return paths.map(
      (file) => `Palepale /v1/models does not list ${file} right now; review for manual deprecation or removal.`,
    );
  },
  async fetchModels() {
    const response = await fetch(API_ENDPOINT, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) {
      throw new Error(`Palepale models request failed: ${response.status} ${response.statusText}`);
    }
    return response.json();
  },
  parseModels(raw) {
    return PalepaleResponse.parse(raw).data;
  },
  translateModel(model, context) {
    const authored = context.authored(model.id);
    if (authored?.base_model === undefined) return undefined;
    const file = path.join(context.catalogRoot ?? ".", "models", `${authored.base_model}.toml`);
    const lab = Bun.TOML.parse(readFileSync(file, "utf8")) as unknown as LabModel;
    return {
      id: model.id,
      model: buildPalepaleModel(model, authored, lab),
    };
  },
} satisfies SyncProvider<PalepaleModel>;

export function buildPalepaleModel(model: PalepaleModel, authored: ExistingModel, lab: LabModel): SyncedModel {
  // The list can round up past a closed model's cap (131,072 where the lab
  // allows 128,000). Open weights can be served with more than the lab's API gives.
  const hostLimit = (listed: number, cap: number) => (lab.open_weights ? listed : Math.min(listed, cap));
  const context = hostLimit(model.context_window, lab.limit.context);
  const output = hostLimit(model.max_output_tokens, lab.limit.output);

  // A limit equal to the lab's is inherited, not written.
  const limit: Partial<NonNullable<ExistingModel["limit"]>> = { ...authored.limit, context, output };
  if (context === lab.limit.context) delete limit.context;
  if (output === lab.limit.output) delete limit.output;

  // The lab's separate input cap can't be larger than this host's window.
  const omit = (authored.base_model_omit ?? []).filter((key) => key !== "limit.input");
  if (lab.limit.input !== undefined && lab.limit.input > context) omit.push("limit.input");

  const { limit: _limit, ...preserved } = authored;
  return {
    ...preserved,
    base_model_omit: omit,
    ...(Object.keys(limit).length > 0 && { limit }),
    cost: {
      ...authored.cost,
      input: model.pricing.input_per_1m_usd,
      output: model.pricing.output_per_1m_usd,
      cache_read: model.pricing.cached_input_per_1m_usd,
      cache_write: model.pricing.cache_write_per_1m_usd,
    },
  } as SyncedModel;
}
