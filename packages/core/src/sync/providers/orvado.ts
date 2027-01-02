import { z } from "zod";

import type { SyncProvider, SyncedV2Model } from "../index.js";

export const ORVADO_PRICING_ENDPOINT = "https://orvado.dev/v1/pricing";

// Orvado currently publishes ~41 models; guard against truncated responses before reporting missing files.
export const MIN_LIVE_MODELS = 10;

// Routing/dated aliases in `https://orvado.dev/v1/pricing` that mirror canonical IDs already tracked
// under shorter names (e.g. `seedance-2.0`, `nano-banana-3`). Skip them for missing-model tracking.
export const ALIAS_IDS = new Set([
  "dreamina-seedance-2-0-260128",
  "dreamina-seedance-2-0-fast-260128",
  "dreamina-seedance-2-0-mini-260615",
  "dreamina-seedance-2-5-260628",
  "dreamina-seedance-2-6-261215",
  "gemini-3-pro-image",
  "gemini-3.1-flash-image",
  "gemini-3.1-flash-lite-image",
  "gemini-nano-banana-2.1",
  "gemini-nano-banana-3",
]);

const NonNegativeNumber = z.number().finite().nonnegative();

const TextTier = z
  .object({
    input_token_threshold: z.number().int().positive(),
    input_per_1m_usd: NonNegativeNumber,
    output_per_1m_usd: NonNegativeNumber,
    cache_read_per_1m_usd: NonNegativeNumber.optional(),
    cache_write_5m_per_1m_usd: NonNegativeNumber.optional(),
    cache_write_1h_per_1m_usd: NonNegativeNumber.optional(),
  })
  .passthrough();

const OrvadoPricing = z
  .object({
    unit: z.enum(["per_1m_tokens", "per_image", "per_second"]),
    input_per_1m_usd: NonNegativeNumber.optional(),
    output_per_1m_usd: NonNegativeNumber.optional(),
    cache_read_per_1m_usd: NonNegativeNumber.optional(),
    cache_write_5m_per_1m_usd: NonNegativeNumber.optional(),
    cache_write_1h_per_1m_usd: NonNegativeNumber.optional(),
    tiers: z.array(TextTier).optional(),
    per_image_usd: NonNegativeNumber.optional(),
    per_second_usd: NonNegativeNumber.optional(),
    base_resolution: z.string().optional(),
    resolution_prices_usd: z.record(z.string(), NonNegativeNumber).optional(),
  })
  .passthrough();

export const OrvadoModel = z
  .object({
    id: z.string().min(1),
    vendor: z.string().optional(),
    modality: z.enum(["text", "image", "video", "audio"]),
    capabilities: z.array(z.string()).optional(),
    pricing: OrvadoPricing,
  })
  .passthrough();

export const OrvadoResponse = z
  .object({
    data: z
      .array(OrvadoModel)
      .min(MIN_LIVE_MODELS, `Orvado returned fewer than ${MIN_LIVE_MODELS} models; refusing to sync from a truncated feed`),
  })
  .passthrough()
  .refine(
    (response) => new Set(response.data.map((model) => model.id)).size === response.data.length,
    "Orvado returned duplicate model IDs",
  );

export type OrvadoModel = z.infer<typeof OrvadoModel>;

function isBareImplicitCache(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length === 1 && keys[0] === "implicit" && (value as Record<string, unknown>).implicit === true;
}

function buildCachePricing(entry: {
  cache_read_per_1m_usd?: number;
  cache_write_5m_per_1m_usd?: number;
  cache_write_1h_per_1m_usd?: number;
}): { read?: number; write?: number | Record<string, number> } | undefined {
  const read = entry.cache_read_per_1m_usd;
  const w5m = entry.cache_write_5m_per_1m_usd;
  const w1h = entry.cache_write_1h_per_1m_usd;

  let write: number | Record<string, number> | undefined;
  if (w5m !== undefined && w1h !== undefined && w5m !== w1h) {
    write = { "5m": w5m, "1h": w1h };
  } else if (w5m !== undefined) {
    write = w5m;
  } else if (w1h !== undefined) {
    write = w1h;
  }

  if (read === undefined && write === undefined) return undefined;
  return {
    ...(read !== undefined ? { read } : {}),
    ...(write !== undefined ? { write } : {}),
  };
}

function syncTextModel(model: OrvadoModel, previous: Record<string, any>): Record<string, any> {
  const { pricing } = model;
  if (pricing.input_per_1m_usd === undefined || pricing.output_per_1m_usd === undefined) {
    throw new Error(`Orvado text model ${model.id} is missing input/output prices`);
  }

  const cache = buildCachePricing(pricing);
  const distinctTtlWrites =
    pricing.cache_write_5m_per_1m_usd !== undefined &&
    pricing.cache_write_1h_per_1m_usd !== undefined &&
    pricing.cache_write_5m_per_1m_usd !== pricing.cache_write_1h_per_1m_usd;

  const sortedTiers = [...(pricing.tiers ?? [])].sort(
    (a, b) => a.input_token_threshold - b.input_token_threshold,
  );
  const inputOverrides = sortedTiers.map((tier) => {
    const tierCache = buildCachePricing(tier);
    return {
      when: { context: { gt: tier.input_token_threshold - 1 } },
      price: tier.input_per_1m_usd,
      ...(tierCache !== undefined ? { cache: tierCache } : {}),
    };
  });
  const outputOverrides = sortedTiers.map((tier) => ({
    when: { context: { gt: tier.input_token_threshold - 1 } },
    price: tier.output_per_1m_usd,
  }));

  const prevCaps = (previous.capabilities ?? {}) as Record<string, any>;
  const capabilities: Record<string, any> = { ...prevCaps };

  if (model.capabilities !== undefined) {
    if (model.capabilities.includes("structured_outputs")) {
      capabilities.structured_output = true;
    } else {
      delete capabilities.structured_output;
    }
  }

  if (cache !== undefined) {
    if (prevCaps.cache === undefined) {
      capabilities.cache = distinctTtlWrites
        ? { explicit: { ttl: ["5m", "1h"] } }
        : { implicit: true };
    }
  } else if (isBareImplicitCache(prevCaps.cache)) {
    delete capabilities.cache;
  }

  const textInput: Record<string, any> = {
    price: pricing.input_per_1m_usd,
    ...(cache !== undefined ? { cache } : {}),
    ...(inputOverrides.length > 0 ? { overrides: inputOverrides } : {}),
  };
  const textOutput: Record<string, any> = {
    price: pricing.output_per_1m_usd,
    ...(outputOverrides.length > 0 ? { overrides: outputOverrides } : {}),
  };

  return {
    ...previous,
    schema: 2,
    capabilities,
    cost: {
      ...previous.cost,
      text: {
        ...previous.cost?.text,
        input: textInput,
        output: textOutput,
      },
    },
  };
}

function syncImageModel(model: OrvadoModel, previous: Record<string, any>): Record<string, any> {
  const { pricing } = model;
  if (pricing.per_image_usd === undefined) {
    throw new Error(`Orvado image model ${model.id} is missing per_image_usd`);
  }

  return {
    ...previous,
    schema: 2,
    cost: {
      ...previous.cost,
      image: {
        ...previous.cost?.image,
        output: {
          unit: "image",
          price: pricing.per_image_usd,
        },
      },
    },
  };
}

function syncVideoModel(model: OrvadoModel, previous: Record<string, any>): Record<string, any> {
  const { pricing } = model;
  if (pricing.per_second_usd === undefined) {
    throw new Error(`Orvado video model ${model.id} is missing per_second_usd`);
  }

  const baseResolution = pricing.base_resolution;
  const standardOverrides = Object.entries(pricing.resolution_prices_usd ?? {})
    .filter(([res, price]) => {
      if (res.includes("+")) return false;
      if (res === baseResolution) return false;
      return price !== pricing.per_second_usd;
    })
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([res, price]) => ({
      when: { resolution: { equals: res } },
      price,
    }));

  const videoInputOverrides = Object.entries(pricing.resolution_prices_usd ?? {})
    .filter(([res]) => res.endsWith("+vin"))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([res, price]) => ({
      when: {
        resolution: { equals: res.slice(0, -4) },
        input_video: { equals: true },
      },
      price,
    }));

  const overrides = [...standardOverrides, ...videoInputOverrides];

  return {
    ...previous,
    schema: 2,
    cost: {
      ...previous.cost,
      video: {
        ...previous.cost?.video,
        output: {
          unit: "second",
          price: pricing.per_second_usd,
          ...(overrides.length > 0 ? { overrides } : {}),
        },
      },
    },
  };
}

export function buildOrvadoV2(model: OrvadoModel, previous: Record<string, any>): Record<string, any> | undefined {
  if (model.modality === "text" && model.pricing.unit === "per_1m_tokens") {
    return syncTextModel(model, previous);
  }
  if (model.modality === "image" && model.pricing.unit === "per_image") {
    return syncImageModel(model, previous);
  }
  if (model.modality === "video" && model.pricing.unit === "per_second") {
    return syncVideoModel(model, previous);
  }
  return undefined;
}

/**
 * Orvado exposes a public pricing and capability catalog at https://orvado.dev/v1/pricing
 * covering text (per-1M-token + context tiers + cache), image (per-image), and video
 * (per-second + resolution overrides) models.
 *
 * This sync refreshes feed-owned pricing, structured_output, and cache capability fields
 * for curated existing TOMLs (`skipCreates: true`, `deleteMissing: false`) while preserving
 * hand-authored `base_model` pointers, reasoning controls, `[api.*]` tables, and status.
 */
export const orvado = {
  id: "orvado",
  name: "Orvado",
  modelsDir: "providers/orvado/models",
  skipCreates: true,
  trackMissingModels: true,
  deleteMissing: false,
  sourceID(model) {
    return ALIAS_IDS.has(model.id) ? undefined : model.id;
  },
  missingNotice(paths) {
    return paths.map(
      (file) => `Orvado pricing catalog no longer lists ${file}; review for manual deprecation or removal.`,
    );
  },
  async fetchModels() {
    const response = await fetch(ORVADO_PRICING_ENDPOINT);
    if (!response.ok) {
      throw new Error(`Orvado request failed: ${response.status} ${response.statusText}`);
    }
    return response.json();
  },
  parseModels(raw) {
    return OrvadoResponse.parse(raw).data;
  },
  translateModel(model, context): SyncedV2Model | undefined {
    if (ALIAS_IDS.has(model.id)) return undefined;
    const previous = context.v2?.(model.id);
    if (previous === undefined) return undefined;
    const v2 = buildOrvadoV2(model, previous);
    if (v2 === undefined) return undefined;
    return { id: model.id, v2 };
  },
} satisfies SyncProvider<OrvadoModel>;
