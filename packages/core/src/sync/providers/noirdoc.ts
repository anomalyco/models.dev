import { z } from "zod";

import { modelV2ToV1 } from "../../translate.js";
import type { SyncProvider, SyncedModel } from "../index.js";

export const NOIRDOC_PRICES_ENDPOINT = "https://api.noirdoc.de/v1/prices";

// ECB daily reference rate (2026-12-10): 1 EUR = 1.0855 USD.
export const EUR_TO_USD = 1.0855;

// Refuse to run deleteMissing on a truncated feed from an unauthenticated endpoint.
export const MIN_CHAT_MODELS = 10;

// Lowercase preset aliases colliding case-insensitively with Qwen/* directories.
export const EXCLUDED_PUBLIC_IDS = new Set([
  "qwen/qwen3.8-27b-low",
  "qwen/qwen3.8-27b-medium",
  "qwen/qwen3.8-27b-no-thinking",
  "qwen/qwen3.8-27b-xhigh",
]);

const NonNegPrice = z.number().finite().nonnegative().nullable().optional();

export const NoirdocPriceRow = z.object({
  public_id: z.string().min(1),
  provider_slug: z.string().default(""),
  endpoint_family: z.string().min(1),
  price_currency: z.string().min(1),
  price_unit: z.string().min(1),
  price_input: NonNegPrice,
  price_output: NonNegPrice,
  price_cache_read: NonNegPrice,
  price_cache_write: NonNegPrice,
  price_cache_write_1h: NonNegPrice,
  long_context_threshold: z.number().int().nonnegative().nullable().optional(),
  price_input_long: NonNegPrice,
  price_output_long: NonNegPrice,
  price_cache_read_long: NonNegPrice,
  price_cache_write_long: NonNegPrice,
}).passthrough();

export const NoirdocPricesResponse = z.object({
  data: z.array(NoirdocPriceRow),
}).passthrough();

export type NoirdocPriceRow = z.infer<typeof NoirdocPriceRow>;

const SAFE_PATH_SEGMENT = /^[A-Za-z0-9._-]+$/;

export function eurToUsd(eur: number): number {
  const scaled = Number((eur * EUR_TO_USD).toPrecision(15));
  return Math.round(scaled * 1_000_000) / 1_000_000;
}

// Weight 3*input + 1*output using standing prices only; ignore promotional effective_price_*.
export function selectPrimaryRoute(rows: NoirdocPriceRow[]): NoirdocPriceRow {
  if (rows.length === 0) throw new Error("Noirdoc: cannot select primary route from empty group");
  const sorted = [...rows].sort((a, b) => {
    const aIn = a.price_input!;
    const aOut = a.price_output!;
    const bIn = b.price_input!;
    const bOut = b.price_output!;
    const scoreDiff = (3 * aIn + aOut) - (3 * bIn + bOut);
    if (Math.abs(scoreDiff) > 1e-12) return scoreDiff;
    if (aIn !== bIn) return aIn - bIn;
    if (aOut !== bOut) return aOut - bOut;
    return a.provider_slug.localeCompare(b.provider_slug);
  });
  return sorted[0]!;
}

export function parseNoirdocModels(raw: unknown): NoirdocPriceRow[] {
  const parsed = NoirdocPricesResponse.parse(raw);
  const grouped = new Map<string, NoirdocPriceRow[]>();
  const seenRoutes = new Set<string>();
  const seenLowerIds = new Map<string, string>();
  const seenLowerDirs = new Map<string, string>();

  for (const row of parsed.data) {
    if (row.endpoint_family !== "chat") continue;
    if (EXCLUDED_PUBLIC_IDS.has(row.public_id)) continue;

    const segments = row.public_id.split("/");
    if (segments.some((seg) => seg === "" || seg === "." || seg === ".." || !SAFE_PATH_SEGMENT.test(seg))) {
      throw new Error(`Noirdoc: unsafe public_id path: ${row.public_id}`);
    }

    if (row.price_currency !== "EUR") {
      throw new Error(`Noirdoc: ${row.public_id} expected EUR currency, got ${row.price_currency}`);
    }
    if (row.price_unit !== "per1MTokens") {
      throw new Error(`Noirdoc: ${row.public_id} expected per1MTokens unit, got ${row.price_unit}`);
    }
    if (row.price_input == null || row.price_output == null) {
      throw new Error(`Noirdoc: ${row.public_id} has incomplete price_input/price_output`);
    }

    const routeKey = `${row.public_id}\0${row.provider_slug}`;
    if (seenRoutes.has(routeKey)) {
      throw new Error(`Noirdoc: duplicate route (${row.public_id}, ${row.provider_slug})`);
    }
    seenRoutes.add(routeKey);

    const lowerId = row.public_id.toLowerCase();
    const prevId = seenLowerIds.get(lowerId);
    if (prevId !== undefined && prevId !== row.public_id) {
      throw new Error(`Noirdoc: case-insensitive filename collision between ${prevId} and ${row.public_id}`);
    }
    seenLowerIds.set(lowerId, row.public_id);

    for (let i = 1; i < segments.length; i++) {
      const dir = segments.slice(0, i).join("/");
      const lowerDir = dir.toLowerCase();
      const prevDir = seenLowerDirs.get(lowerDir);
      if (prevDir !== undefined && prevDir !== dir) {
        throw new Error(`Noirdoc: case-insensitive directory collision between ${prevDir} and ${dir}`);
      }
      seenLowerDirs.set(lowerDir, dir);
    }

    const list = grouped.get(row.public_id) ?? [];
    list.push(row);
    grouped.set(row.public_id, list);
  }

  if (grouped.size < MIN_CHAT_MODELS) {
    throw new Error(
      `Noirdoc returned only ${grouped.size} chat models (minimum ${MIN_CHAT_MODELS}); refusing to update or delete models`,
    );
  }

  return [...grouped.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, rows]) => selectPrimaryRoute(rows));
}

function activeLongThreshold(row: NoirdocPriceRow): number | undefined {
  const threshold = row.long_context_threshold;
  if (threshold == null || threshold <= 0) return undefined;
  const hasAnyLongPrice =
    row.price_input_long != null
    || row.price_output_long != null
    || row.price_cache_read_long != null
    || row.price_cache_write_long != null;
  return hasAnyLongPrice ? threshold : undefined;
}

export function buildNoirdocCost(row: NoirdocPriceRow): Record<string, unknown> {
  const inputCache: Record<string, unknown> = {};
  if (row.price_cache_read != null) {
    inputCache.read = eurToUsd(row.price_cache_read);
  }
  if (row.price_cache_write_1h != null) {
    const ttls: Record<string, number> = {};
    if (row.price_cache_write != null) ttls["5m"] = eurToUsd(row.price_cache_write);
    ttls["1h"] = eurToUsd(row.price_cache_write_1h);
    inputCache.write = ttls;
  } else if (row.price_cache_write != null) {
    inputCache.write = eurToUsd(row.price_cache_write);
  }

  const inputEntry: Record<string, unknown> = {
    price: eurToUsd(row.price_input!),
    ...(Object.keys(inputCache).length > 0 ? { cache: inputCache } : {}),
  };

  const outputEntry: Record<string, unknown> = {
    price: eurToUsd(row.price_output!),
  };

  const threshold = activeLongThreshold(row);
  if (threshold !== undefined) {
    const longCache: Record<string, unknown> = {};
    if (row.price_cache_read_long != null) {
      longCache.read = eurToUsd(row.price_cache_read_long);
    }
    if (row.price_cache_write_long != null) {
      const longWriteUsd = eurToUsd(row.price_cache_write_long);
      longCache.write = row.price_cache_write_1h != null ? { "5m": longWriteUsd } : longWriteUsd;
    }

    if (row.price_input_long != null || Object.keys(longCache).length > 0) {
      inputEntry.overrides = [
        {
          when: { context: { gte: threshold } },
          ...(row.price_input_long != null ? { price: eurToUsd(row.price_input_long) } : {}),
          ...(Object.keys(longCache).length > 0 ? { cache: longCache } : {}),
        },
      ];
    }

    if (row.price_output_long != null) {
      outputEntry.overrides = [
        {
          when: { context: { gte: threshold } },
          price: eurToUsd(row.price_output_long),
        },
      ];
    }
  }

  return {
    text: {
      input: inputEntry,
      output: outputEntry,
    },
  };
}

export async function fetchNoirdocModels(fetcher: typeof fetch = fetch) {
  const response = await fetcher(NOIRDOC_PRICES_ENDPOINT, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    throw new Error(`Noirdoc prices request failed: ${response.status} ${response.statusText}`);
  }
  return response.json();
}

export const noirdoc = {
  id: "noirdoc",
  name: "Noirdoc",
  modelsDir: "providers/noirdoc/models",
  // /v1/prices does not expose base_model, reasoning effort controls, or multi-API
  // [api.messages]/[api.responses] routing metadata; new chat models need authoring.
  skipCreates: true,
  trackMissingModels: true,
  deleteMissing: true,
  sourceID(model) {
    return model.public_id;
  },
  skippedNotice(ids) {
    if (ids.length === 0) return [];
    return [
      `${ids.length} Noirdoc chat models have no local catalog file and were not created: ${ids.map((id) => `\`${id}\``).join(", ")}`,
    ];
  },
  async fetchModels() {
    return fetchNoirdocModels();
  },
  parseModels: parseNoirdocModels,
  translateModel(model, context) {
    const authored = context.authored(model.public_id);
    const doc = context.v2?.(model.public_id);
    if (authored === undefined || doc === undefined) return undefined;
    const cost = buildNoirdocCost(model);
    const v1 = modelV2ToV1({ ...doc, cost, id: model.public_id }) as { cost?: unknown };
    return {
      id: model.public_id,
      model: { ...authored, cost: v1.cost } as SyncedModel,
      v2Set: { cost },
    };
  },
} satisfies SyncProvider<NoirdocPriceRow>;
