import { z } from "zod";

import type { ExistingModel, SyncProvider, SyncedModel } from "../index.js";

const API_ENDPOINT = "https://nexroute.run/v1/models";

// `unit` names the billed unit; the price is USD per million of it, or per image
// (`per_image_usd`). A row priced another way (per character with another field name,
// per minute with a floor) is left to its hand-authored file.
const NexroutePricing = z
  .object({
    unit: z.string().nullish(),
    input_per_1m_usd: z.number().nonnegative().nullish(),
    output_per_1m_usd: z.number().nonnegative().nullish(),
    per_1k_chars_usd: z.number().nonnegative().nullish(),
    per_minute_usd: z.number().nonnegative().nullish(),
    per_image_usd: z.number().nonnegative().nullish(),
  })
  .passthrough();

export const NexrouteModel = z
  .object({
    id: z.string().min(1),
    object: z.literal("model"),
    pricing: NexroutePricing.nullish(),
  })
  .passthrough();

export const NexrouteResponse = z
  .object({
    object: z.literal("list"),
    data: z.array(NexrouteModel).min(1, "NexRoute returned an empty catalog; refusing to touch local models"),
  })
  .passthrough();

export type NexrouteModel = z.infer<typeof NexrouteModel>;

/** A row's token price in USD per million tokens. Output is absent on embedding rows, which bill input only. */
export function tokenPrices(model: NexrouteModel): { input: number; output?: number } | undefined {
  const pricing = model.pricing;
  if (pricing?.unit !== "per_1m_tokens") return undefined;
  const input = pricing.input_per_1m_usd;
  if (input == null || input <= 0) return undefined;
  const output = pricing.output_per_1m_usd;
  return output == null ? { input } : { input, output };
}

/** The image price of a row in USD per image; undefined for a row billed another way. */
export function imagePrice(model: NexrouteModel): number | undefined {
  const pricing = model.pricing;
  if (pricing?.per_image_usd == null || pricing.per_image_usd <= 0) return undefined;
  return pricing.per_image_usd;
}

/**
 * NexRoute's public `/v1/models` states its prices in USD per 1M tokens or per image.
 * The sync only reprices the hand-authored TOMLs (`skipCreates`): limits, reasoning
 * controls and capabilities come from live probes recorded in each file's header. The
 * endpoint lists only models that are serving right now, so a model missing from one
 * response is reported, not removed (`deleteMissing: false`).
 */
export const nexroute = {
  id: "nexroute",
  name: "NexRoute",
  modelsDir: "providers/nexroute/models",
  skipCreates: true,
  trackMissingModels: false,
  deleteMissing: false,
  missingNotice(paths) {
    return paths.map(
      (file) => `NexRoute /v1/models no longer lists ${file}; review for manual deprecation or removal.`,
    );
  },
  async fetchModels() {
    const response = await fetch(API_ENDPOINT, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) {
      throw new Error(`NexRoute models request failed: ${response.status} ${response.statusText}`);
    }
    return response.json();
  },
  parseModels(raw) {
    return NexrouteResponse.parse(raw).data;
  },
  translateModel(model, context) {
    const authored = context.authored(model.id);
    // An id with no file is a new model: reported through the notices, never created.
    if (authored === undefined) return undefined;
    const tokens = tokenPrices(model);
    const image = imagePrice(model);
    if (tokens === undefined && image === undefined) {
      // Listed, but priced another way (speech per character, transcription per minute): the
      // file stays hand-authored, and unchanged here, so it does not read as delisted.
      return { id: model.id, model: authored as SyncedModel };
    }
    const { id: _authoredID, ...preserved } = authored;
    if (tokens !== undefined) {
      // An embedding row states its input price only; the file's output price stays as authored.
      const cost = { ...authored.cost, input: tokens.input, output: tokens.output ?? authored.cost?.output };
      return { id: model.id, model: { ...preserved, cost } as SyncedModel };
    }
    // An image price is v2 data (`[cost.image.output]`, per image): set on the file, not
    // through the v1 shape.
    if (context.v2?.(model.id)?.cost !== undefined) {
      return { id: model.id, model: authored as SyncedModel, v2Set: { "cost.image.output": { unit: "image", price: image } } };
    }
    return { id: model.id, model: authored as SyncedModel };
  },
} satisfies SyncProvider<NexrouteModel>;
