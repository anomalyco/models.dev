import { z } from "zod";

import type { ExistingModel, SyncProvider, SyncedModel } from "../index.js";

// Nodecode serves public metadata on both endpoints (no API key required):
// - GET https://api.nodecode.ai/v1/models lists live served models, limits, and active prices.
// - GET https://nodecode.ai/docs/pricing.md carries the canonical pricing table.
// Nodecode charges one price at all hours, with no weekend or time-of-day multiplier. The sync
// reads prices from pricing.md, verifies that /v1/models charges the same (failing on any drift),
// and updates limits, base prices and the long-context cache band (/v1/models `long_context`:
// cached input over `over_tokens` costs `cached_input_times` the cached price). Effort levels
// and API routes stay hand-authored. A chat model whose prices can't be checked against both
// sources keeps its file's prices and is named in the sync's notices.
const MODELS_ENDPOINT = "https://api.nodecode.ai/v1/models";
const PRICING_ENDPOINT = "https://nodecode.ai/docs/pricing.md";

const PRICE_TOLERANCE = 1e-6;

const NodecodeChatPricing = z
  .object({
    input_per_million: z.number().nonnegative(),
    cached_input_per_million: z.number().nonnegative().optional(),
    output_per_million: z.number().nonnegative(),
    currency: z.string().optional(),
    long_context: z
      .object({
        over_tokens: z.number().int().positive(),
        cached_input_times: z.number().positive(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

export const NodecodeModel = z
  .object({
    id: z.string().min(1),
    object: z.literal("model"),
    owned_by: z.string(),
    name: z.string().min(1),
    kind: z.string().min(1),
    context_length: z.number().int().positive().nullable(),
    max_output_tokens: z.number().int().positive().nullable(),
    pricing: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();

export const NodecodeResponse = z
  .object({
    object: z.literal("list"),
    data: z.array(NodecodeModel).nonempty(),
  })
  .passthrough();

export type NodecodeModel = z.infer<typeof NodecodeModel>;

export interface NodecodePrice {
  input: number;
  output: number;
  cacheRead: number;
}

export interface NodecodeLongContext {
  overTokens: number;
  cachedInputTimes: number;
}

export interface NodecodeEntry {
  id: string;
  limit: { context: number; output: number };
  price?: NodecodePrice;
  /** The live long-context band, when /v1/models lists one; set only with price. */
  longContext?: NodecodeLongContext;
  /** Why the file's prices are not updated, when price is unset. */
  unpriced?: string;
}

const LONG_CONTEXT_KEYS = new Set(["over_tokens", "cached_input_times"]);

const roundPrice = (value: number) => Math.round(value * 1e9) / 1e9;

const cells = (line: string) =>
  line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim());

function parsePriceCell(cell: string): number | undefined {
  if (/^free$/i.test(cell)) return 0;
  const match = /^\$?(\d+(?:\.\d+)?)$/.exec(cell);
  return match === null ? undefined : Number(match[1]);
}

/**
 * Parse canonical USD/1M-token prices from https://nodecode.ai/docs/pricing.md.
 * Rows with non-token pricing (e.g. image models billed "an image") are skipped.
 */
export function parseNodecodePricing(markdown: string): Map<string, NodecodePrice> {
  const lines = markdown.split("\n");
  const start = lines.findIndex((line) => /^\|\s*Model\s*\|\s*Cached input\s*\|\s*Input\s*\|\s*Output\s*\|/i.test(line.trim()));
  if (start === -1) throw new Error("Nodecode pricing: model pricing table not found");

  const prices = new Map<string, NodecodePrice>();
  for (const line of lines.slice(start + 2)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("|")) break;
    const row = cells(trimmed);
    if (row.length < 4) continue;
    const [modelName, cachedCell, inputCell, outputCell] = row;
    if (!modelName) continue;
    const cacheRead = parsePriceCell(cachedCell!);
    const input = parsePriceCell(inputCell!);
    const output = parsePriceCell(outputCell!);
    if (cacheRead === undefined || input === undefined || output === undefined) continue;
    prices.set(modelName.toLowerCase(), { input, output, cacheRead });
  }

  if (prices.size === 0) throw new Error("Nodecode pricing: no token-priced models found");
  return prices;
}

function matchesListPrice(live: number, list: number): boolean {
  return Math.abs(live - list) <= PRICE_TOLERANCE;
}

function normalizeDisplayName(name: string): string {
  return name.replace(/\s*\([^)]*\)\s*$/, "").trim().toLowerCase();
}

function isChatCatalogModel(model: NodecodeModel): boolean {
  if (model.kind !== "chat") return false;
  // Classifier models (e.g. nodecode-decide-v1) return typed judgments, not general chat completions.
  if (/\bclassifier\b/i.test(model.name) || model.id === "nodecode-decide-v1") return false;
  return true;
}

export function nodecodeEntries(models: NodecodeModel[], pricingMarkdown: string): NodecodeEntry[] {
  const prices = parseNodecodePricing(pricingMarkdown);
  const entries: NodecodeEntry[] = [];

  for (const model of models) {
    if (!isChatCatalogModel(model)) continue;
    if (model.context_length === null || model.max_output_tokens === null) {
      throw new Error(`Nodecode chat model ${model.id} is missing context_length or max_output_tokens`);
    }

    const baseName = normalizeDisplayName(model.name);
    const listPrice = prices.get(baseName);
    const limit = { context: model.context_length, output: model.max_output_tokens };

    if (listPrice === undefined) {
      entries.push({ id: model.id, limit, unpriced: `pricing.md has no row named "${baseName}"` });
      continue;
    }
    if (model.pricing === undefined) {
      entries.push({ id: model.id, limit, unpriced: "/v1/models lists no pricing for it" });
      continue;
    }

    const live = NodecodeChatPricing.parse(model.pricing);
    if (live.currency !== undefined && live.currency.toLowerCase() !== "usd") {
      throw new Error(`Nodecode pricing for ${model.id} is in ${live.currency}, not USD`);
    }
    const liveCache = live.cached_input_per_million ?? listPrice.cacheRead;
    if (
      !matchesListPrice(live.input_per_million, listPrice.input) ||
      !matchesListPrice(live.output_per_million, listPrice.output) ||
      !matchesListPrice(liveCache, listPrice.cacheRead)
    ) {
      throw new Error(
        `Nodecode pricing mismatch for ${model.id}: /v1/models (${live.input_per_million}/${liveCache}/${live.output_per_million}) does not match pricing.md (${listPrice.input}/${listPrice.cacheRead}/${listPrice.output})`,
      );
    }
    const band = live.long_context;
    const unknown = Object.keys(band ?? {}).filter((key) => !LONG_CONTEXT_KEYS.has(key));
    if (unknown.length > 0) {
      throw new Error(`Nodecode long_context for ${model.id} carries fields the sync can't price: ${unknown.join(", ")}`);
    }
    entries.push({
      id: model.id,
      limit,
      price: listPrice,
      ...(band === undefined
        ? {}
        : { longContext: { overTokens: band.over_tokens, cachedInputTimes: band.cached_input_times } }),
    });
  }

  return entries;
}

/**
 * The synced v1 model: live limits, and with a checked price the base prices plus the
 * long-context band, which charges the base input and output prices and scales only the
 * cached price. The band replaces any context tier the file had.
 */
export function buildNodecodeModel(entry: NodecodeEntry, authored: ExistingModel): SyncedModel {
  const { id: _authoredID, ...preserved } = authored;
  const limit = { ...authored.limit, ...entry.limit };
  if (entry.price === undefined) return { ...preserved, limit } as SyncedModel;

  const { tiers: _authoredTiers, ...authoredCost } = (authored.cost ?? {}) as Record<string, unknown>;
  const { input, output, cacheRead } = entry.price;
  const band = entry.longContext;
  const cost = {
    ...authoredCost,
    input,
    output,
    cache_read: cacheRead,
    ...(band === undefined
      ? {}
      : {
          tiers: [
            {
              tier: { type: "context" as const, size: band.overTokens },
              input,
              output,
              cache_read: roundPrice(cacheRead * band.cachedInputTimes),
            },
          ],
        }),
  };
  return { ...preserved, cost, limit } as SyncedModel;
}

type Override = { when?: unknown; price?: unknown; [key: string]: unknown };

const isContextTier = (when: unknown) => {
  const keys = Object.keys((when ?? {}) as object);
  return keys.length === 1 && keys[0] === "context";
};

/**
 * The v1 tier carries the band's input and output prices, which the v2 file leaves to the
 * base price: drop them from the context overrides so the band stays cache-only.
 */
function cacheOnlyBand(price: NodecodePrice): Record<string, unknown> {
  const inputOverrides = (current: Override[] | undefined) =>
    current?.map((override) => {
      if (!isContextTier(override.when) || override.price !== price.input) return override;
      const { price: _base, ...rest } = override;
      return rest;
    });
  const outputOverrides = (current: Override[] | undefined) => {
    const kept = (current ?? []).filter(
      (override) => !(isContextTier(override.when) && override.price === price.output && Object.keys(override).length === 2),
    );
    return kept.length > 0 ? kept : undefined;
  };
  return { "cost.text.input.overrides": inputOverrides, "cost.text.output.overrides": outputOverrides };
}

export const nodecode = {
  id: "nodecode",
  name: "Nodecode",
  modelsDir: "providers/nodecode/models",
  // New models need reasoning probes, API routes, and base_model links authored by hand.
  skipCreates: true,
  deleteMissing: false,
  sourceID(entry) {
    return entry.id;
  },
  skippedNotice(ids) {
    if (ids.length === 0) return [];
    return [`${ids.length} Nodecode models have no local file: ${ids.map((id) => `\`${id}\``).join(", ")}`];
  },
  missingNotice(paths) {
    if (paths.length === 0) return [];
    return [`${paths.length} local Nodecode models are no longer listed and were retained: ${paths.map((item) => `\`${item}\``).join(", ")}`];
  },
  async fetchModels() {
    const [models, pricing] = await Promise.all([fetch(MODELS_ENDPOINT), fetch(PRICING_ENDPOINT)]);
    if (!models.ok) throw new Error(`Nodecode models request failed: ${models.status} ${models.statusText}`);
    if (!pricing.ok) throw new Error(`Nodecode pricing request failed: ${pricing.status} ${pricing.statusText}`);
    return { models: await models.json(), pricing: await pricing.text() };
  },
  parseModels(raw) {
    const { models, pricing } = raw as { models: unknown; pricing: string };
    const list = NodecodeResponse.parse(models).data;
    return nodecodeEntries(list, pricing);
  },
  translateModel(entry, context) {
    const authored = context.authored(entry.id);
    if (authored === undefined) return undefined;
    return {
      id: entry.id,
      model: buildNodecodeModel(entry, authored),
      ...(entry.price === undefined || entry.longContext === undefined ? {} : { v2Set: cacheOnlyBand(entry.price) }),
      ...(entry.unpriced === undefined
        ? {}
        : { notices: [`Nodecode \`${entry.id}\` keeps its file's prices: ${entry.unpriced}`] }),
    };
  },
} satisfies SyncProvider<NodecodeEntry>;
