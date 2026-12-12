import { z } from "zod";

import type { SyncProvider, SyncedV2Model } from "../index.js";

// Public Hostlinku catalog and pricing endpoints (unauthenticated; USD per 1M tokens for text/cache, per 1k queries for web search).
const MODELS_ENDPOINT = "https://api.hostlinku.com/api/public/models";
const PRICING_ENDPOINT = "https://api.hostlinku.com/api/public/pricing";
const MIN_EXPECTED_MODELS = 10;

const HostlinkuPrices = z.object({
  input: z.number().nonnegative(),
  output: z.number().nonnegative(),
  cacheRead: z.number().nonnegative().nullable().optional(),
  cacheWrite5m: z.number().nonnegative().nullable().optional(),
  cacheWrite1h: z.number().nonnegative().nullable().optional(),
  webSearchPer1k: z.number().nonnegative().nullable().optional(),
}).passthrough();

const HostlinkuTier = z.object({
  minTokens: z.number().int().positive(),
  input: z.number().nonnegative(),
  output: z.number().nonnegative(),
  cacheRead: z.number().nonnegative().nullable().optional(),
  cacheWrite5m: z.number().nonnegative().nullable().optional(),
  cacheWrite1h: z.number().nonnegative().nullable().optional(),
}).passthrough();

const HostlinkuMode = z.object({
  mode: z.string().min(1),
  prices: HostlinkuPrices,
  tiers: z.array(HostlinkuTier).optional().default([]),
}).passthrough();

export const HostlinkuModel = z.object({
  modelId: z.string().min(1),
  defaultMode: z.string().min(1).optional(),
  modes: z.record(HostlinkuMode.nullable()),
});

const HostlinkuCatalogItem = z.object({
  id: z.string().min(1),
}).passthrough();

export const HostlinkuCatalogResponse = z.object({
  status: z.literal("success").optional(),
  data: z.object({
    items: z.array(HostlinkuCatalogItem),
    total: z.number().int().nonnegative().optional(),
  }).passthrough(),
}).passthrough();

export const HostlinkuPricingResponse = z.object({
  status: z.literal("success").optional(),
  data: z.object({
    currency: z.literal("USD").optional(),
    unit: z.string().optional(),
    items: z.array(HostlinkuModel),
    total: z.number().int().nonnegative().optional(),
  }).passthrough(),
}).passthrough();

const HostlinkuSyncPayload = z.object({
  catalog: HostlinkuCatalogResponse,
  pricing: HostlinkuPricingResponse,
});

export type HostlinkuModel = z.infer<typeof HostlinkuModel>;
type HostlinkuPriceFields = z.infer<typeof HostlinkuPrices>;
type HostlinkuTierFields = z.infer<typeof HostlinkuTier>;

// One key covers the catalog. Each model publishes its own rate schedule.
export const hostlinku = {
  id: "hostlinku",
  name: "Hostlinku",
  modelsDir: "providers/hostlinku/models",
  skipCreates: true,
  trackMissingModels: false,
  async fetchModels() {
    return fetchHostlinkuModels();
  },
  parseModels(raw) {
    const { catalog, pricing } = HostlinkuSyncPayload.parse(raw);
    const { items, total } = catalog.data;
    if (items.length < MIN_EXPECTED_MODELS || (total !== undefined && total !== items.length)
      || new Set(items.map(item => item.id)).size !== items.length) {
      throw new Error("Hostlinku returned an incomplete catalog; refusing to remove models");
    }
    const rates = new Map(pricing.data.items.map(item => [item.modelId, item]));
    return items.map(({ id }) => rates.get(id) ?? { modelId: id, modes: {} });
  },
  translateModel(model, context) {
    const current = context.v2?.(model.modelId);
    if (current === undefined) return undefined;

    const cost = buildHostlinkuCost(model, current);
    if (cost === undefined) {
      // Keep the existing TOML intact if a listed model temporarily lacks usable mode pricing.
      return {
        id: model.modelId,
        v2: current,
        notices: [`Retained ${model.modelId}: missing catalog price.`],
      } satisfies SyncedV2Model;
    }

    return {
      id: model.modelId,
      v2: { ...current, cost },
    } satisfies SyncedV2Model;
  },
} satisfies SyncProvider<HostlinkuModel>;

export async function fetchHostlinkuModels(fetcher: typeof fetch = fetch) {
  const [catalogResponse, pricingResponse] = await Promise.all([
    fetcher(MODELS_ENDPOINT),
    fetcher(PRICING_ENDPOINT),
  ]);
  if (!catalogResponse.ok) {
    throw new Error(`Hostlinku models request failed: ${catalogResponse.status} ${catalogResponse.statusText}`);
  }
  if (!pricingResponse.ok) {
    throw new Error(`Hostlinku pricing request failed: ${pricingResponse.status} ${pricingResponse.statusText}`);
  }
  const [catalog, pricing] = await Promise.all([
    catalogResponse.json(),
    pricingResponse.json(),
  ]);
  return { catalog, pricing };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function buildCacheEntry(
  prices: HostlinkuPriceFields | HostlinkuTierFields,
  existingCache?: Record<string, unknown>,
) {
  const { read: _existingRead, write: existingWriteRaw, ...restCache } = existingCache ?? {};
  const existingWrite = isRecord(existingWriteRaw) ? existingWriteRaw : undefined;
  const { "5m": _w5m, "1h": _w1h, ...restWrite } = existingWrite ?? {};

  const read = prices.cacheRead ?? undefined;
  const write5m = prices.cacheWrite5m ?? undefined;
  const write1h = prices.cacheWrite1h ?? undefined;
  const hasWrite = write5m !== undefined || write1h !== undefined || Object.keys(restWrite).length > 0;
  const write = hasWrite
    ? {
        ...restWrite,
        ...(write5m !== undefined ? { "5m": write5m } : {}),
        ...(write1h !== undefined ? { "1h": write1h } : {}),
      }
    : undefined;

  if (read === undefined && write === undefined && Object.keys(restCache).length === 0) return undefined;
  return {
    ...restCache,
    ...(read !== undefined ? { read } : {}),
    ...(write !== undefined ? { write } : {}),
  };
}

function isCatalogOwnedOverride(entry: unknown): boolean {
  if (!isRecord(entry) || !isRecord(entry.when)) return false;
  // Drop stale Economy overrides from files generated before the unified catalog.
  const keys = Object.keys(entry.when);
  if (keys.length === 0 || keys.some((key) => key !== "context" && key !== "mode")) {
    return false;
  }
  if ("mode" in entry.when) {
    if (
      !isRecord(entry.when.mode)
      || entry.when.mode.equals !== "economy"
      || Object.keys(entry.when.mode).length !== 1
    ) {
      return false;
    }
  }
  if ("context" in entry.when) {
    if (
      !isRecord(entry.when.context)
      || typeof entry.when.context.gte !== "number"
      || Object.keys(entry.when.context).length !== 1
    ) {
      return false;
    }
  }
  return true;
}

function preservedOverrides(value: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is Record<string, unknown> => isRecord(entry) && !isCatalogOwnedOverride(entry));
}

function findMatchingOverride(
  value: unknown,
  when: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (!Array.isArray(value)) return undefined;
  const target = JSON.stringify(when);
  return value.find((entry): entry is Record<string, unknown> => isRecord(entry) && JSON.stringify(entry.when) === target);
}

function buildInputOverride(
  existingList: unknown,
  when: Record<string, unknown>,
  prices: HostlinkuPriceFields | HostlinkuTierFields,
): Record<string, unknown> {
  const existing = findMatchingOverride(existingList, when);
  const { when: _w, price: _p, cache: existingCacheRaw, ...rest } = existing ?? {};
  const cache = buildCacheEntry(
    prices,
    isRecord(existingCacheRaw) ? existingCacheRaw : undefined,
  );
  return {
    ...rest,
    when,
    price: prices.input,
    ...(cache !== undefined ? { cache } : {}),
  };
}

function buildOutputOverride(
  existingList: unknown,
  when: Record<string, unknown>,
  output: number,
): Record<string, unknown> {
  const existing = findMatchingOverride(existingList, when);
  const { when: _w, price: _p, ...rest } = existing ?? {};
  return {
    ...rest,
    when,
    price: output,
  };
}

export function buildHostlinkuCost(model: HostlinkuModel, current: Record<string, unknown>) {
  const baseMode = model.defaultMode ? model.modes[model.defaultMode] : undefined;
  if (!baseMode) return undefined;

  const currentCost = isRecord(current.cost) ? current.cost : undefined;
  const currentText = isRecord(currentCost?.text) ? currentCost.text : undefined;
  const currentInput = isRecord(currentText?.input) ? currentText.input : undefined;
  const currentOutput = isRecord(currentText?.output) ? currentText.output : undefined;
  const currentWebSearch = isRecord(currentCost?.web_search) ? currentCost.web_search : undefined;
  const currentCache = isRecord(currentInput?.cache) ? currentInput.cache : undefined;

  const sortedTiers = (tiers: readonly HostlinkuTierFields[]) =>
    [...tiers].sort((a, b) => a.minTokens - b.minTokens);

  const inputOverrides: Array<Record<string, unknown>> = [];
  const outputOverrides: Array<Record<string, unknown>> = [];

  for (const tier of sortedTiers(baseMode.tiers)) {
    const when = { context: { gte: tier.minTokens } };
    inputOverrides.push(buildInputOverride(currentInput?.overrides, when, tier));
    outputOverrides.push(buildOutputOverride(currentOutput?.overrides, when, tier.output));
  }

  const allInputOverrides = [...inputOverrides, ...preservedOverrides(currentInput?.overrides)];
  const allOutputOverrides = [...outputOverrides, ...preservedOverrides(currentOutput?.overrides)];

  const { price: _inPrice, cache: _inCache, overrides: _inOverrides, ...restInput } = currentInput ?? {};
  const { price: _outPrice, overrides: _outOverrides, ...restOutput } = currentOutput ?? {};
  const { input: _textIn, output: _textOut, ...restText } = currentText ?? {};
  const { text: _costText, web_search: _costWeb, ...restCost } = currentCost ?? {};

  const baseCache = buildCacheEntry(baseMode.prices, currentCache);
  const textInput = {
    ...restInput,
    price: baseMode.prices.input,
    ...(baseCache !== undefined ? { cache: baseCache } : {}),
    ...(allInputOverrides.length > 0 ? { overrides: allInputOverrides } : {}),
  };
  const textOutput = {
    ...restOutput,
    price: baseMode.prices.output,
    ...(allOutputOverrides.length > 0 ? { overrides: allOutputOverrides } : {}),
  };

  const baseWeb = baseMode.prices.webSearchPer1k ?? undefined;
  const allWebOverrides = preservedOverrides(currentWebSearch?.overrides);
  const { price: _webPrice, overrides: _webOverrides, ...restWebSearch } = currentWebSearch ?? {};
  const webSearch = baseWeb !== undefined
    ? {
        ...restWebSearch,
        price: baseWeb,
        ...(allWebOverrides.length > 0 ? { overrides: allWebOverrides } : {}),
      }
    : undefined;

  return {
    ...restCost,
    text: {
      ...restText,
      input: textInput,
      output: textOutput,
    },
    ...(webSearch !== undefined ? { web_search: webSearch } : {}),
  };
}
