import { z } from "zod";

import type { ExistingModel, SyncProvider, SyncedModel } from "../index.js";

const API_ENDPOINT = "https://api.notholy.com/v1/models";
const MIN_MODELS = 4;

// Prices are decimal strings in USD per 1M tokens (`pricing.unit`).
const Price = z
  .string()
  .regex(/^\d+(\.\d+)?$/)
  .transform(Number);

export const NotHolyModel = z
  .object({
    id: z.string().min(1),
    object: z.literal("model"),
    created: z.number().int().positive(),
    status: z.enum(["active", "deprecated"]),
    context_length: z.number().int().positive(),
    max_output_tokens: z.number().int().positive(),
    capabilities: z
      .object({
        reasoning: z.boolean(),
        reasoning_efforts: z.array(z.string()).optional(),
        reasoning_default: z.string().optional(),
      })
      .passthrough(),
    pricing: z
      .object({
        currency: z.literal("USD"),
        unit: z.literal("1M tokens"),
        input: Price,
        cached_input: Price.optional(),
        output: Price,
      })
      .passthrough(),
  })
  .passthrough();

export const NotHolyResponse = z
  .object({
    object: z.literal("list"),
    // Absence deletes a file, so a truncated list that still parses must not
    // read as a mass retirement. The catalog has listed five or more IDs.
    data: z.array(NotHolyModel).min(MIN_MODELS, "Truncated NotHoly catalog"),
  })
  .passthrough()
  .refine((value) => new Set(value.data.map((model) => model.id)).size === value.data.length, {
    message: "Duplicate model IDs",
  });

export type NotHolyModel = z.infer<typeof NotHolyModel>;

/**
 * NotHoly's public `/v1/models` is the served catalog: every ID it lists is
 * callable and an ID it drops is gone, so files it no longer lists are
 * removed. A new ID needs hand-authored metadata (base model, image types,
 * API tables), so it is never created and opens no issue.
 */
export const notholy = {
  id: "notholy",
  name: "NotHoly",
  modelsDir: "providers/notholy/models",
  skipCreates: true,
  trackMissingModels: false,
  async fetchModels() {
    const response = await fetch(API_ENDPOINT);
    if (!response.ok) {
      throw new Error(`NotHoly models request failed: ${response.status} ${response.statusText}`);
    }
    return response.json();
  },
  parseModels(raw) {
    return NotHolyResponse.parse(raw).data;
  },
  translateModel(model, context) {
    const authored = context.authored(model.id);
    const existing = context.existing(model.id);
    if (authored === undefined || existing === undefined) return undefined;
    const multipliers = (context.v2?.(model.id)?.cost as { multipliers?: DateMultiplier[] } | undefined)?.multipliers;
    const built = buildNotHolyModel(model, authored, existing, multipliers);
    return {
      id: model.id,
      model: built.model,
      ...(built.reasoningDefault === undefined
        ? {}
        : { v2Set: { "capabilities.reasoning.default": { type: "effort", value: built.reasoningDefault } } }),
    };
  },
} satisfies SyncProvider<NotHolyModel>;

function dateFromTimestamp(seconds: number) {
  return new Date(seconds * 1000).toISOString().slice(0, 10);
}

// The API lists `reasoning_effort = "none"` as "off".
function effort(value: string) {
  return value === "off" ? "none" : value;
}

export type DateMultiplier = { when?: { date?: { lt?: string; gte?: string } }; factor?: unknown };

// While a date multiplier is in force the API reports the discounted price;
// the file keeps the list price and the multiplier.
function activeFactor(multipliers: DateMultiplier[], today: string) {
  for (const rule of multipliers) {
    const date = rule.when?.date;
    if (date === undefined || typeof rule.factor !== "number") continue;
    if ((date.lt === undefined || today < date.lt) && (date.gte === undefined || today >= date.gte)) return rule.factor;
  }
  return 1;
}

function listPrice(value: number, factor: number) {
  return Number((value / factor).toFixed(6));
}

export function buildNotHolyModel(
  model: NotHolyModel,
  authored: ExistingModel,
  existing: ExistingModel,
  multipliers: DateMultiplier[] = [],
  today = new Date().toISOString().slice(0, 10),
): { model: SyncedModel; reasoningDefault?: string } {
  const { id: _id, status: _status, release_date: _release, limit: _limit, ...preserved } = authored;
  const factor = activeFactor(multipliers, today);

  const cost = {
    ...authored.cost,
    input: listPrice(model.pricing.input, factor),
    output: listPrice(model.pricing.output, factor),
    cache_read: model.pricing.cached_input === undefined ? undefined : listPrice(model.pricing.cached_input, factor),
  };

  // A limit equal to the lab's stays inherited instead of being written.
  const own = <T,>(value: T, mine: T | undefined, inherited: T | undefined) =>
    mine === undefined && inherited === value ? undefined : value;
  const context = own(model.context_length, authored.limit?.context, existing.limit?.context);
  const output = own(model.max_output_tokens, authored.limit?.output, existing.limit?.output);
  const limit = {
    ...(context === undefined ? {} : { context }),
    ...(output === undefined ? {} : { output }),
  };
  // An ID re-pointed to a newer build keeps its old `created`, so a file that
  // inherits the lab's release date keeps inheriting it.
  const releaseDate = authored.release_date === undefined ? undefined : dateFromTimestamp(model.created);

  const reasoning = model.capabilities.reasoning;
  return {
    model: {
      ...preserved,
      cost,
      ...(Object.keys(limit).length === 0 ? {} : { limit }),
      reasoning,
      reasoning_options: reasoning
        ? [{ type: "effort", values: (model.capabilities.reasoning_efforts ?? []).map(effort) }]
        : undefined,
      ...(releaseDate === undefined ? {} : { release_date: releaseDate }),
      ...(model.status === "deprecated" ? { status: "deprecated" } : {}),
    } as SyncedModel,
    reasoningDefault:
      reasoning && model.capabilities.reasoning_default !== undefined
        ? effort(model.capabilities.reasoning_default)
        : undefined,
  };
}
