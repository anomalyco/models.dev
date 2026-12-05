import { z } from "zod";

import type { ExistingModel, SyncProvider, SyncedModel } from "../index.js";

// Nodecode serves public metadata on both endpoints (no API key required):
// - GET https://api.nodecode.ai/v1/models lists live served models, limits, and active prices
//   (which drop 50% on weekends, Saturday 00:00 to Monday 00:00 Europe/Amsterdam).
// - GET https://nodecode.ai/docs/pricing.md carries the canonical weekday base pricing table.
// The sync reads weekday prices from pricing.md, verifies that /v1/models matches either 1x
// (weekday) or 0.5x (weekend), and updates limits and base prices only — leaving effort levels,
// API routes, long-context overrides, and the weekend multiplier hand-authored.
const MODELS_ENDPOINT = "https://api.nodecode.ai/v1/models";
const PRICING_ENDPOINT = "https://nodecode.ai/docs/pricing.md";

const WEEKEND_FACTOR = 0.5;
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

export interface NodecodeEntry {
  id: string;
  limit: { context: number; output: number };
  price?: NodecodePrice;
}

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
 * Parse canonical weekday USD/1M-token prices from https://nodecode.ai/docs/pricing.md.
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

function isConsistentLiveRate(live: number, weekday: number): boolean {
  return Math.abs(live - weekday) <= PRICE_TOLERANCE || Math.abs(live - weekday * WEEKEND_FACTOR) <= PRICE_TOLERANCE;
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
    const weekdayPrice = prices.get(baseName);

    if (weekdayPrice !== undefined && model.pricing !== undefined) {
      const live = NodecodeChatPricing.parse(model.pricing);
      const liveCache = live.cached_input_per_million ?? weekdayPrice.cacheRead;
      if (
        !isConsistentLiveRate(live.input_per_million, weekdayPrice.input) ||
        !isConsistentLiveRate(live.output_per_million, weekdayPrice.output) ||
        !isConsistentLiveRate(liveCache, weekdayPrice.cacheRead)
      ) {
        throw new Error(
          `Nodecode pricing mismatch for ${model.id}: /v1/models (${live.input_per_million}/${liveCache}/${live.output_per_million}) is neither 1x nor 0.5x of pricing.md (${weekdayPrice.input}/${weekdayPrice.cacheRead}/${weekdayPrice.output})`,
        );
      }
    }

    entries.push({
      id: model.id,
      limit: { context: model.context_length, output: model.max_output_tokens },
      ...(weekdayPrice === undefined ? {} : { price: weekdayPrice }),
    });
  }

  return entries;
}

export function buildNodecodeModel(entry: NodecodeEntry, authored: ExistingModel): SyncedModel {
  const { id: _authoredID, ...preserved } = authored;
  const cost =
    entry.price === undefined
      ? authored.cost
      : {
          ...authored.cost,
          input: entry.price.input,
          output: entry.price.output,
          cache_read: entry.price.cacheRead,
        };
  const limit = { ...authored.limit, ...entry.limit };
  return {
    ...preserved,
    ...(cost === undefined ? {} : { cost }),
    limit,
  } as SyncedModel;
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
    return { id: entry.id, model: buildNodecodeModel(entry, authored) };
  },
} satisfies SyncProvider<NodecodeEntry>;
