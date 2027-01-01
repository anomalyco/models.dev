import { z } from "zod";

import type { ExistingModel, SyncProvider, SyncedModel } from "../index.js";

const API_ENDPOINT = "https://tokenrail.org/api/pricing";

export const TokenRailModel = z
  .object({
    model_name: z.string().min(1),
    model_ratio: z.number().nonnegative(),
    completion_ratio: z.number().nonnegative(),
    model_price: z.number().nonnegative().optional(),
    quota_type: z.number().int().optional(),
    enable_groups: z.array(z.string()).optional(),
  })
  .passthrough();

export const TokenRailResponse = z
  .object({
    group_ratio: z.object({ default: z.number().positive() }).passthrough(),
    data: z.array(TokenRailModel),
  })
  .passthrough();

export type TokenRailModel = z.infer<typeof TokenRailModel>;
export type TokenRailPrices = { input: number; output: number };
export type TokenRailSourceModel = TokenRailModel & { prices: TokenRailPrices };

/**
 * USD per million tokens for the default TokenRail group. The pricing page formats
 * $1+ prices with 4 decimals and sub-dollar prices with 6 (new-api `formatPrice`).
 */
export function tokenrailPrices(model: TokenRailModel, groupRatio: number): TokenRailPrices | undefined {
  if ((model.quota_type ?? 0) !== 0 || (model.model_price ?? 0) > 0) return undefined;
  if (!model.enable_groups?.includes("default")) return undefined;
  if (model.model_ratio <= 0 || model.completion_ratio <= 0) return undefined;
  const input = model.model_ratio * 2 * groupRatio;
  const output = input * model.completion_ratio;
  return { input: roundPrice(input), output: roundPrice(output) };
}

function roundPrice(value: number) {
  const factor = Math.abs(value) >= 1 ? 10_000 : 1_000_000;
  return Math.round(value * factor) / factor;
}

/**
 * TokenRail prices are published against the `default` group a key can select,
 * so only token-priced models enabled in that group are authoritative here.
 * This sync keeps input and output prices current on existing TOMLs and flags
 * local models the catalog no longer prices; other fields stay hand-authored.
 */
export const tokenrail = {
  id: "tokenrail",
  name: "TokenRail",
  modelsDir: "providers/tokenrail/models",
  skipCreates: true,
  trackMissingModels: false,
  deleteMissing: false,
  missingNotice(paths) {
    return paths.map((file) => `TokenRail pricing no longer lists ${file}; review for manual deprecation or removal.`);
  },
  async fetchModels() {
    const response = await fetch(API_ENDPOINT, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) {
      throw new Error(`TokenRail pricing request failed: ${response.status} ${response.statusText}`);
    }
    return response.json();
  },
  parseModels(raw) {
    const parsed = TokenRailResponse.parse(raw);
    const models: TokenRailSourceModel[] = [];
    for (const model of parsed.data) {
      const prices = tokenrailPrices(model, parsed.group_ratio.default);
      if (prices !== undefined) models.push({ ...model, prices });
    }
    if (models.length === 0) {
      throw new Error("TokenRail returned no default-group token-priced models; refusing to touch local models");
    }
    return models;
  },
  translateModel(model, context) {
    const authored = context.authored(model.model_name);
    if (authored === undefined) return undefined;
    return {
      id: model.model_name,
      model: buildTokenRailModel(model.prices, authored),
      v2Set: {
        "cost.text.input.price": model.prices.input,
        "cost.text.output.price": model.prices.output,
      },
    };
  },
} satisfies SyncProvider<TokenRailSourceModel>;

export function buildTokenRailModel(prices: TokenRailPrices, authored: ExistingModel): SyncedModel {
  const { id: _id, ...preserved } = authored;
  const unchanged = authored.cost?.input === prices.input && authored.cost?.output === prices.output;
  return {
    ...preserved,
    cost: unchanged ? authored.cost : { ...authored.cost, input: prices.input, output: prices.output },
  } as SyncedModel;
}
