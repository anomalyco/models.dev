import { z } from "zod";

import type { SyncProvider } from "../index.js";

const API_ENDPOINT = "https://api.iteracompute.com/v1/models";

const DecimalPrice = z.union([z.number(), z.string()]).transform((value, ctx) => {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Invalid non-negative price: ${value}` });
    return z.NEVER;
  }
  return parsed;
});

const RetailRate = z.object({
  type: z.string().min(1),
  price: DecimalPrice,
  ttl_seconds: z.number().int().positive().nullish(),
}).passthrough();

const RetailTier = z.object({
  range: z.tuple([z.number().int().nonnegative(), z.number().int().positive()]),
  rates: z.array(RetailRate),
}).passthrough();

export const IteraComputeModel = z.object({
  id: z.string().min(1),
  context_window: z.number().int().positive().nullish(),
  max_output_tokens: z.number().int().positive().nullish(),
  rate_card: z.object({
    currency: z.string().optional(),
    unit: z.string().optional(),
    retail: z.object({
      rates: z.array(RetailRate).default([]),
      context_tiers: z.array(RetailTier).default([]),
    }).passthrough().nullish(),
  }).passthrough().nullish(),
}).passthrough();

export const IteraComputeResponse = z.object({
  object: z.literal("list"),
  data: z.array(IteraComputeModel).min(20, "IteraCompute catalog looks truncated; refusing to remove local models"),
}).passthrough().refine(
  (response) => new Set(response.data.map((model) => model.id)).size === response.data.length,
  "IteraCompute returned duplicate model IDs",
);

export type IteraComputeModel = z.infer<typeof IteraComputeModel>;
type RetailRateRow = z.infer<typeof RetailRate>;

const TTL_LABELS: Record<number, string> = {
  300: "5m",
  1800: "30m",
  3600: "1h",
  43200: "12h",
};

function ttlKey(seconds: number): string {
  return TTL_LABELS[seconds] ?? `${seconds}s`;
}

function toPrice(value: number | string): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`Invalid non-negative price: ${value}`);
  }
  return parsed;
}

function buildCache(rates: RetailRateRow[], existingCache?: Record<string, any>) {
  const readRow = rates.find((r) => r.type === "cached_prompt");
  const writes = rates.filter((r) => r.type === "cache_write");
  // Preserve authored cache.read and cache.write symmetrically when /v1/models omits either or both.
  const read = readRow !== undefined ? toPrice(readRow.price) : existingCache?.read;
  let write: number | Record<string, number> | undefined;
  if (writes.length > 0) {
    const keyed = writes.filter((w) => w.ttl_seconds != null);
    if (keyed.length === writes.length) {
      write = Object.fromEntries(keyed.map((w) => [ttlKey(w.ttl_seconds!), toPrice(w.price)]));
    } else {
      write = toPrice(writes[0]!.price);
    }
  } else if (existingCache?.write !== undefined) {
    write = existingCache.write;
  }
  if (read === undefined && write === undefined) return undefined;
  return {
    ...(read !== undefined ? { read } : {}),
    ...(write !== undefined ? { write } : {}),
  };
}

function buildTextBand(rates: RetailRateRow[], existingCache?: Record<string, any>) {
  const promptRow = rates.find((r) => r.type === "prompt");
  const completionRow = rates.find((r) => r.type === "completion");
  if (!promptRow) return undefined;
  const prompt = toPrice(promptRow.price);
  const completion = completionRow !== undefined ? toPrice(completionRow.price) : undefined;
  const cache = buildCache(rates, existingCache);
  return {
    input: {
      price: prompt,
      ...(cache ? { cache } : {}),
    },
    ...(completion !== undefined ? { output: { price: completion } } : {}),
  };
}

export function hasSupportedTextRateUnit(model: IteraComputeModel): boolean {
  const currency = model.rate_card?.currency;
  const unit = model.rate_card?.unit;
  const isUsd = currency === undefined || currency.toUpperCase() === "USD";
  const isPer1MTokens = unit === undefined || unit === "per_1m_tokens";
  return isUsd && isPer1MTokens;
}

export function applyIteraComputeSync(model: IteraComputeModel, existingV2: Record<string, any>) {
  const retail = model.rate_card?.retail;
  const rates = retail?.rates ?? [];
  const tiers = [...(retail?.context_tiers ?? [])].sort((a, b) => a.range[0] - b.range[0]);

  const next = structuredClone(existingV2);

  // Sync text rates when the catalog publishes retail token rates.
  // Models with empty retail.rates (media/TTS/realtime) keep their authored unit costs verbatim.
  if (rates.length > 0 && next.cost?.text && hasSupportedTextRateUnit(model)) {
    const baseRates = tiers.length > 0 && tiers[0]!.range[0] === 0 ? tiers[0]!.rates : rates;
    const existingInput = next.cost.text.input ?? {};
    const existingOutput = next.cost.text.output;
    const baseBand = buildTextBand(baseRates, existingInput.cache);
    if (baseBand) {
      const nextInput: Record<string, any> = {
        ...existingInput,
        price: baseBand.input.price,
      };
      if (baseBand.input.cache) {
        nextInput.cache = baseBand.input.cache;
      } else {
        delete nextInput.cache;
      }

      const higherTiers = tiers.filter((t) => t.range[0] > 0);
      if (higherTiers.length > 0) {
        const existingOverrides: Record<string, any>[] = existingInput.overrides ?? [];
        const inputOverrides: Record<string, any>[] = [];
        const outputOverrides: Record<string, any>[] = [];
        for (const tier of higherTiers) {
          const matchedExisting = existingOverrides.find((ov) => ov?.when?.context?.gt === tier.range[0]);
          const band = buildTextBand(tier.rates, matchedExisting?.cache);
          if (!band) continue;
          const when = { context: { gt: tier.range[0] } };
          inputOverrides.push({
            when,
            price: band.input.price,
            ...(band.input.cache ? { cache: band.input.cache } : {}),
          });
          if (band.output) {
            outputOverrides.push({
              when,
              price: band.output.price,
            });
          }
        }
        if (inputOverrides.length > 0) nextInput.overrides = inputOverrides;
        if (existingOutput && outputOverrides.length > 0) {
          next.cost.text.output = {
            ...existingOutput,
            price: baseBand.output?.price ?? existingOutput.price,
            overrides: outputOverrides,
          };
        }
      } else if (existingOutput && baseBand.output) {
        // Preserve existing authored overrides when retail.context_tiers is empty.
        next.cost.text.output = {
          ...existingOutput,
          price: baseBand.output.price,
        };
      }

      next.cost.text.input = nextInput;
    }
  }

  // Sync authored limit fields when the model declares explicit limits.
  if (next.limit && typeof next.limit === "object") {
    if (typeof next.limit.context === "number" && model.context_window != null) {
      next.limit.context = model.context_window;
    }
    if (typeof next.limit.output === "number" && model.max_output_tokens != null) {
      next.limit.output = model.max_output_tokens;
    }
  }

  return next;
}

export async function fetchIteraComputeModels(fetcher: typeof fetch = fetch) {
  const response = await fetcher(API_ENDPOINT, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) {
    throw new Error(`IteraCompute catalog request failed: ${response.status} ${response.statusText}`);
  }
  return response.json();
}

export const iteracompute = {
  id: "iteracompute",
  name: "IteraCompute",
  modelsDir: "providers/iteracompute/models",
  skipCreates: true,
  deleteMissing: true,
  sourceID(model) {
    return model.id;
  },
  fetchModels: () => fetchIteraComputeModels(),
  parseModels(raw) {
    return IteraComputeResponse.parse(raw).data;
  },
  translateModel(model, context) {
    const existingV2 = context.v2?.(model.id);
    if (!existingV2) return undefined;
    if ((model.rate_card?.retail?.rates?.length ?? 0) > 0 && !hasSupportedTextRateUnit(model)) {
      console.warn(
        `Preserving authored costs for IteraCompute model ${model.id}: unsupported rate_card currency=${model.rate_card?.currency ?? "undefined"} unit=${model.rate_card?.unit ?? "undefined"}`,
      );
    }
    return {
      id: model.id,
      v2: applyIteraComputeSync(model, existingV2),
    };
  },
} satisfies SyncProvider<IteraComputeModel>;
