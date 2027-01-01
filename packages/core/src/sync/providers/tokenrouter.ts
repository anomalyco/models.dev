import { z } from "zod";

import type { ExistingModel, SyncProvider, SyncedModel } from "../index.js";

// Public, needs no key. It backs https://www.tokenrouter.com/models; GET /v1/models lists the same IDs without prices.
const API_ENDPOINT = "https://tokenrouter-backend-api.tokenrouter.com/backend-api/api/pricing";

// TokenRouter serves well over 100 models, so a much shorter list is a broken response.
const MIN_MODELS = 50;

// Channel aliases and stealth models have no lab model to point at; claude-sonnet-4 is listed but returns 404 (2026-12-01).
const NOT_MODELS = new Set(["anthropic/claude-sonnet-4", "anthropic/claude-sonnet-5.5-clould", "stealth/union-alpha"]);

const Ratio = z.number().finite().nonnegative();

const Band = z
  .object({
    minTokens: z.number().int().nonnegative(),
    pricePerUnit: z.number().finite().nonnegative(),
  })
  .passthrough();

const Tiers = z
  .object({
    input: z.array(Band).min(1),
    output: z.array(Band).min(1),
    cache_read: z.array(Band).optional(),
    cache_write: z.array(Band).optional(),
  })
  .passthrough();

// Some entries only list cache writes by TTL (`cache_write_by_ttl`, for example moonshotai/kimi-k3.2-flash) and have no
// context tiers. The model's flat ratios still give its prices.
const NoTiers = z.object({ input: z.undefined(), output: z.undefined(), cache_write_by_ttl: z.record(z.unknown()) });

const Model = z
  .object({
    model_name: z.string().min(1),
    quota_type: z.number().int(),
    model_ratio: Ratio,
    completion_ratio: Ratio,
    cache_ratio: Ratio.nullish(),
    create_cache_ratio: Ratio.nullish(),
    supported_endpoint_types: z.array(z.string()).nullish(),
  })
  .passthrough();

export const TokenRouterResponse = z
  .object({
    success: z.literal(true),
    data: z.array(Model).min(MIN_MODELS),
    group_ratio: z.object({ default: z.literal(1) }).passthrough(),
    tiered_pricing: z.record(z.unknown()),
  })
  .passthrough();

export type TokenRouterModel = z.infer<typeof Model> & { tiers?: z.infer<typeof Tiers> };

export function parseTokenRouterModels(raw: unknown): TokenRouterModel[] {
  const response = TokenRouterResponse.parse(raw);
  return response.data.map((model) => {
    const tiers = response.tiered_pricing[model.model_name];
    if (tiers === undefined || NoTiers.safeParse(tiers).success) return model;
    return { ...model, tiers: Tiers.parse(tiers) };
  });
}

// quota_type 1 is billed per request (video and image models); quota_type 0 is billed per token.
function isTokenBilled(model: TokenRouterModel) {
  return model.quota_type === 0;
}

// A zero ratio is a free model (for example deepseek/deepseek-v4.1-flash-1214-free). It is tracked like any other
// token-billed model, but its authored price of 0 is never recomputed.
function isTokenPriced(model: TokenRouterModel) {
  return isTokenBilled(model) && model.model_ratio > 0;
}

/**
 * The endpoint has prices but no limits, capabilities or reasoning controls, so this sync only updates text token
 * prices of existing files. Everything else in them stays hand-authored: a token-billed model without a file opens a
 * missing-model issue instead. Reasoning controls differ by upstream even between a model and its -free variant, so
 * they can't be copied from a sibling file.
 */
export const tokenrouter = {
  id: "tokenrouter",
  name: "TokenRouter",
  modelsDir: "providers/tokenrouter/models",
  skipCreates: true,
  trackMissingModels: true,
  deleteMissing: false,
  sourceID(model) {
    return isTokenBilled(model) && !NOT_MODELS.has(model.model_name) ? model.model_name : undefined;
  },
  skippedNotice(ids) {
    if (ids.length === 0) return [];
    return [
      `${ids.length} TokenRouter models are missing from the local catalog and need hand-authored metadata.`,
      `Missing remote IDs: ${ids.map((id) => `\`${id}\``).join(", ")}`,
    ];
  },
  missingNotice(paths) {
    return paths.map((file) => `TokenRouter no longer lists ${file}; review for manual deprecation or removal.`);
  },
  async fetchModels() {
    const response = await fetch(API_ENDPOINT);
    if (!response.ok) throw new Error(`TokenRouter request failed: ${response.status} ${response.statusText}`);
    return response.json();
  },
  parseModels: parseTokenRouterModels,
  translateModel(model, context) {
    const authored = context.authored(model.model_name);
    if (authored === undefined) return undefined;
    return { id: model.model_name, model: buildTokenRouterModel(model, authored) };
  },
} satisfies SyncProvider<TokenRouterModel>;

const round = (value: number) => Math.round(value * 1_000_000) / 1_000_000;

// new-api quota math: input is model_ratio x 2 USD per million tokens; output and cache scale off input.
export function tokenRouterCost(model: TokenRouterModel) {
  const base = model.model_ratio * 2;
  const tiers = model.tiers;
  const at = (bands: z.infer<typeof Band>[] | undefined, minTokens: number) => {
    const band = bands?.find((band) => band.minTokens === minTokens);
    return band === undefined ? undefined : round(band.pricePerUnit);
  };
  const scaled = (ratio: number | null | undefined) => (ratio == null ? undefined : round(base * ratio));

  const flat = {
    input: round(base),
    output: round(base * model.completion_ratio),
    cache_read: scaled(model.cache_ratio),
    cache_write: scaled(model.create_cache_ratio),
  };
  if (tiers === undefined) return { ...flat, tiers: undefined };

  const first = at(tiers.input, 0);
  const firstOutput = at(tiers.output, 0);
  if (first === undefined || firstOutput === undefined) {
    throw new Error(`TokenRouter model ${model.model_name} has no price from 0 tokens`);
  }
  // Flat cache ratios only hold when both sources agree on the base price (tier prices are rounded to four decimals).
  const agrees = Math.abs(first - base) < 0.001;
  return {
    input: first,
    output: firstOutput,
    cache_read: at(tiers.cache_read, 0) ?? (agrees ? flat.cache_read : undefined),
    cache_write: at(tiers.cache_write, 0) ?? (agrees ? flat.cache_write : undefined),
    tiers: tiers.input
      .filter((band) => band.minTokens > 0)
      .map((band) => {
        const output = at(tiers.output, band.minTokens);
        if (output === undefined) {
          throw new Error(`TokenRouter model ${model.model_name} has no output price from ${band.minTokens} tokens`);
        }
        return {
          tier: { type: "context" as const, size: band.minTokens },
          input: round(band.pricePerUnit),
          output,
          cache_read: at(tiers.cache_read, band.minTokens),
          cache_write: at(tiers.cache_write, band.minTokens),
        };
      }),
  };
}

export function buildTokenRouterModel(model: TokenRouterModel, authored: ExistingModel): SyncedModel {
  const { id: _id, ...preserved } = authored;
  // A file without a v1 text cost is an embedding (no output price) or an image or video model; its price stays hand-authored.
  if (!isTokenPriced(model) || authored.cost === undefined) return preserved as SyncedModel;
  // Cache prices are updated, never added or removed, as in the Groq sync. Never added: the endpoint lists cache
  // ratios even for routes that don't cache (the chat-completions Claude 4.x files are `cache = false` on probe
  // evidence). Never removed: a missing ratio or band keeps the authored price, since the endpoint has no stability
  // promise. For the same reason a model the endpoint lists without tiers keeps its authored tiers.
  const authoredCost = authored.cost;
  const cost = tokenRouterCost(model);
  const authoredTier = (size: number) => authoredCost.tiers?.find((tier) => tier.tier.size === size);
  return {
    ...preserved,
    cost: {
      ...authoredCost,
      input: cost.input,
      output: cost.output,
      cache_read: authoredCost.cache_read === undefined ? undefined : (cost.cache_read ?? authoredCost.cache_read),
      cache_write: authoredCost.cache_write === undefined ? undefined : (cost.cache_write ?? authoredCost.cache_write),
      tiers:
        cost.tiers === undefined || cost.tiers.length === 0
          ? authoredCost.tiers
          : cost.tiers.map((tier) => {
              const previous = authoredTier(tier.tier.size);
              return {
                ...tier,
                cache_read:
                  authoredCost.cache_read === undefined ? undefined : (tier.cache_read ?? previous?.cache_read),
                cache_write:
                  authoredCost.cache_write === undefined ? undefined : (tier.cache_write ?? previous?.cache_write),
              };
            }),
    },
  } as SyncedModel;
}
