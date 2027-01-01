import { z } from "zod";

import type { ExistingModel, SyncProvider, SyncedModel } from "../index.js";

const API_ENDPOINT = "https://uncensoredlabs.dev/v1/models";

const EFFORT_ORDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
type EffortValue = (typeof EFFORT_ORDER)[number];

const ReasoningEffort = z.enum(EFFORT_ORDER);
const NanoUsdString = z.string().regex(/^\d+$/, "Expected non-negative integer nano-USD string");

const UncensoredLabsPricing = z
  .object({
    input_nano_per_million: NanoUsdString,
    cached_nano_per_million: NanoUsdString.nullable().optional(),
    output_nano_per_million: NanoUsdString,
  })
  .passthrough();

export const UncensoredLabsModel = z
  .object({
    id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "Invalid UncensoredLabs model ID"),
    object: z.literal("model"),
    owned_by: z.string().min(1),
    name: z.string().min(1),
    classification: z.string().min(1).optional(),
    context_length: z.number().int().positive().safe(),
    max_output_tokens: z.number().int().positive().safe(),
    pricing: UncensoredLabsPricing,
    capabilities: z.array(z.string().min(1)),
    reasoning_efforts: z.array(ReasoningEffort),
    status: z.string().min(1).optional(),
  })
  .passthrough()
  .refine((m) => m.max_output_tokens <= m.context_length, "max_output_tokens exceeds context_length")
  .refine(
    (m) => m.reasoning_efforts.length === 0 || m.reasoning_efforts.some((e) => e !== "none"),
    "reasoning_efforts cannot contain only 'none'",
  );

export const UncensoredLabsResponse = z
  .object({
    object: z.literal("list"),
    data: z.array(UncensoredLabsModel).min(1),
  })
  .passthrough();

export type UncensoredLabsModel = z.infer<typeof UncensoredLabsModel>;

/** Converts an integer nano-USD per-1M string (1e9 nano = $1.00) to USD/1M without float drift. */
export function nanoUsdToUsd(nano: string): number {
  const value = BigInt(nano);
  const whole = value / 1_000_000_000n;
  const frac = (value % 1_000_000_000n).toString().padStart(9, "0").replace(/0+$/, "");
  return Number(frac.length === 0 ? whole.toString() : `${whole}.${frac}`);
}

function sortEfforts(efforts: readonly EffortValue[]): EffortValue[] {
  return [...new Set(efforts)].sort(
    (a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b),
  );
}

export function parseUncensoredLabsModels(raw: unknown): UncensoredLabsModel[] {
  const { data } = UncensoredLabsResponse.parse(raw);
  const seen = new Set<string>();
  for (const model of data) {
    const key = model.id.toLowerCase();
    if (seen.has(key)) throw new Error(`Duplicate UncensoredLabs model ID: ${model.id}`);
    seen.add(key);
  }
  const textModels = data.filter((model) => model.capabilities.includes("text"));
  if (textModels.length === 0) {
    throw new Error("UncensoredLabs /v1/models returned no text models");
  }
  return textModels;
}

export function buildUncensoredLabsModel(
  model: UncensoredLabsModel,
  authored: ExistingModel,
  existing: ExistingModel,
): { model: SyncedModel; v2Set: Record<string, unknown>; notices?: string[] } {
  const { id: _authoredID, ...preserved } = authored;
  const notices: string[] = [];

  const cacheRead =
    model.pricing.cached_nano_per_million == null
      ? undefined
      : nanoUsdToUsd(model.pricing.cached_nano_per_million);

  const cost = {
    ...authored.cost,
    input: nanoUsdToUsd(model.pricing.input_nano_per_million),
    output: nanoUsdToUsd(model.pricing.output_nano_per_million),
    cache_read: cacheRead,
  };

  // Keep inherited limits implicit when the resolved lab value already matches.
  const limit = { ...authored.limit };
  if (model.context_length !== existing.limit?.context) limit.context = model.context_length;
  if (model.max_output_tokens !== existing.limit?.output) limit.output = model.max_output_tokens;

  const supportsTools = model.capabilities.includes("tools");
  const toolCall = supportsTools === existing.tool_call ? authored.tool_call : supportsTools;

  // Preserve hand-authored gateway MIME intersections and inherited lab modalities
  // unless image support itself changes on the route.
  const supportsImages = model.capabilities.includes("images");
  const existingHasImage = existing.modalities?.input?.includes("image") ?? false;
  let modalities = authored.modalities;
  let attachment = authored.attachment;
  if (supportsImages !== existingHasImage) {
    modalities = {
      input: supportsImages ? ["text", "image"] : ["text"],
      output: existing.modalities?.output ?? ["text"],
    };
    attachment = supportsImages;
  }

  const efforts = sortEfforts(model.reasoning_efforts);
  let reasoning = authored.reasoning;
  let reasoningOptions = authored.reasoning_options;
  if (efforts.length > 0) {
    reasoning = true;
    reasoningOptions = [{ type: "effort", values: efforts }];
  } else if (existing.reasoning === true) {
    // Do not wipe authored reasoning controls if the API drops efforts unexpectedly.
    notices.push(
      `UncensoredLabs \`${model.id}\` lists no reasoning_efforts; keeping authored reasoning controls.`,
    );
  }

  const synced: Record<string, unknown> = {
    ...preserved,
    cost,
    ...(Object.keys(limit).length > 0 ? { limit } : {}),
    ...(toolCall === undefined ? {} : { tool_call: toolCall }),
    ...(modalities === undefined ? {} : { modalities }),
    ...(attachment === undefined ? {} : { attachment }),
    ...(reasoning === undefined ? {} : { reasoning }),
    ...(reasoningOptions === undefined ? {} : { reasoning_options: reasoningOptions }),
  };

  return {
    model: synced as SyncedModel,
    v2Set: {
      "capabilities.cache": (current: unknown) =>
        cacheRead === undefined ? undefined : (current ?? { implicit: true }),
    },
    ...(notices.length > 0 ? { notices } : {}),
  };
}

/**
 * UncensoredLabs's public `/v1/models` endpoint is authoritative for standard
 * paid USD/1M pricing (in nano-USD strings), context/output limits, tool and
 * image capabilities, `reasoning_efforts`, and the live model ID list.
 *
 * New remote IDs are not auto-created (`skipCreates: true`) and open deduped
 * missing-model issues so `base_model` links, `open_weights = false` on
 * abliterated weights, abliterated descriptions, and gateway-narrowed image
 * MIME lists stay hand-authored. Models removed from `/v1/models` are deleted
 * (`deleteMissing: true`).
 */
export const uncensoredlabs = {
  id: "uncensoredlabs",
  name: "UncensoredLabs",
  modelsDir: "providers/uncensoredlabs/models",
  skipCreates: true,
  deleteMissing: true,
  sourceID(model) {
    return model.id;
  },
  skippedNotice(ids) {
    if (ids.length === 0) return [];
    return [
      `${ids.length} UncensoredLabs models have no local file: ${ids.map((id) => `\`${id}\``).join(", ")}`,
    ];
  },
  async fetchModels() {
    const response = await fetch(API_ENDPOINT, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) {
      throw new Error(`UncensoredLabs models request failed: ${response.status} ${response.statusText}`);
    }
    return response.json();
  },
  parseModels: parseUncensoredLabsModels,
  translateModel(model, context) {
    const authored = context.authored(model.id);
    const existing = context.existing(model.id);
    if (authored === undefined || existing === undefined) return undefined;
    const built = buildUncensoredLabsModel(model, authored, existing);
    return {
      id: model.id,
      model: built.model,
      v2Set: built.v2Set,
      ...(built.notices === undefined ? {} : { notices: built.notices }),
    };
  },
} satisfies SyncProvider<UncensoredLabsModel>;
