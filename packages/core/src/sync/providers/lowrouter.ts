import { isDeepStrictEqual } from "node:util";

import { z } from "zod";

import type { ExistingModel, SyncedModel, SyncProvider } from "../index.js";

// `?currency=usd` quotes USD-billed routes as stored and converts EUR-billed routes
// at LowRouter's monthly ECB fixing, which the route's `fx` entry states.
const API_ENDPOINT = "https://api.lowrouter.ai/v1/models?currency=usd";

// The public list carries about 260 unscoped auto IDs. Fewer than this is a
// truncated or broken response, not a catalog change.
const MIN_AUTO_MODELS = 100;

// The cost paragraph of a file's header is regenerated when its price moves. It
// starts at its source line (or a Mistral-style Routes or Cost line) and runs to
// the next evidence paragraph. Everything else is kept in place: wire paths
// (Toggle and Budget, which AGENTS.md requires at the top of the file) and live
// evidence for reasoning, replay and limits.
const COST_START = /^# (Source|Routes|Cost)\b/;
const EVIDENCE = /^# (Toggle|Budget|Effort|Reasoning|Limit|Anthropic|LowRouter exposes)\b/;
// Source lines for authored cost fields, each running on over lowercase continuation
// lines. A repricing keeps one while its field is kept from the file (the route quotes
// no value for it) and drops it once the route quotes that field, so no header cites
// a source that no longer applies. Tier lines are found anywhere in the header; other
// citations only inside the cost paragraph, as the rest of the header is kept as is.
const CITATION = /^# (Long-context tier |Cache\b)/;
const TIER_CITATION = /^# Long-context tier /;
const CONTINUATION = /^# [a-z]/;

/** Whether a citation line is the source for a kept field (a label from quoteOver). */
function cites(line: string, kept: string[]) {
  if (TIER_CITATION.test(line)) return kept.includes("context tiers");
  const field = /^# Cache (read|write)/i.exec(line)?.[1]?.toLowerCase();
  return kept.some((label) => label.startsWith(field === undefined ? "cache" : `cache ${field}`));
}

/** Each line's citation head: the line itself, the citation it continues, or undefined. */
function citationHeads(lines: string[]) {
  let head: string | undefined;
  return lines.map((line) => {
    if (CITATION.test(line)) head = line;
    else if (!CONTINUATION.test(line)) head = undefined;
    return head;
  });
}

const ContextTier = z.object({
  threshold_tokens: z.number().int().positive(),
  prompt_per_1m_tokens: z.number().nonnegative(),
  completion_per_1m_tokens: z.number().nonnegative(),
  cache_read_per_1m_tokens: z.number().nonnegative().optional(),
  cache_write_per_1m_tokens: z.number().nonnegative().optional(),
}).passthrough();

const Pricing = z.object({
  currency: z.string(),
  prompt_per_1m_tokens: z.number().nonnegative(),
  completion_per_1m_tokens: z.number().nonnegative(),
  cache_read_per_1m_tokens: z.number().nonnegative().optional(),
  cache_write_per_1m_tokens: z.number().nonnegative().optional(),
  context_tiers: z.array(ContextTier).optional(),
}).passthrough();

const Fx = z.object({
  pair: z.string().optional(),
  rate: z.number().positive(),
  as_of: z.string().optional(),
  fixing: z.string().optional(),
  source: z.string().optional(),
}).passthrough();

const Region = z.object({
  locode: z.string().min(1),
  pricing: Pricing.nullish(),
  fx: z.array(Fx).nullish(),
}).passthrough();

export const LowRouterEntry = z.object({
  id: z.string().min(1),
  lifecycle: z.string().nullish(),
  fx: z.array(Fx).nullish(),
  regions: z.array(Region).nullish(),
  auto_routing: z.object({
    candidates: z.array(z.string()),
    default_routes: z.array(z.string()).nullish(),
    routing_reason: z.string().nullish(),
  }).passthrough().nullish(),
}).passthrough();

export const LowRouterResponse = z.object({
  data: z.array(LowRouterEntry),
}).passthrough();

export type LowRouterEntry = z.infer<typeof LowRouterEntry>;
type Pricing = z.infer<typeof Pricing>;
type Fx = z.infer<typeof Fx>;

/** One `provider/creator/model/locode` route an auto ID can resolve to. */
export interface LowRouterRoute {
  id: string;
  provider: string;
  locode: string;
  pricing?: Pricing;
  fx?: Fx;
}

/** An unscoped `auto/<creator>/<model>` ID with its routes resolved. */
export interface LowRouterModel {
  id: string;
  lifecycle?: string;
  routingReason?: string;
  defaultRoute?: LowRouterRoute;
  candidates: LowRouterRoute[];
}

type Cost = NonNullable<ExistingModel["cost"]>;

export const lowrouter = {
  id: "lowrouter",
  name: "LowRouter",
  modelsDir: "providers/lowrouter/models",
  // Each file's reasoning controls, replay field and limits are hand-authored from
  // live probes the list cannot express, so new IDs are never created, and no
  // missing-model issue is opened for the ~250 auto IDs that have no file here.
  skipCreates: true,
  trackMissingModels: false,
  // An ID LowRouter stops listing keeps its file for a hand-authored follow-up.
  deleteMissing: false,
  // Only the cost lines of a header whose price moved are rewritten; every other
  // file keeps its header byte for byte.
  authoritativeHeaders: true,
  sourceID(model) {
    return model.id;
  },
  skippedNotice(ids) {
    if (ids.length === 0) return [];
    return [`${ids.length} LowRouter auto IDs have no file here and were not created; new models are hand-authored.`];
  },
  missingNotice(paths) {
    if (paths.length === 0) return [];
    return [
      `${paths.length} LowRouter files name IDs that /v1/models no longer lists; they were kept unchanged: `
        + paths.map((file) => `\`${file.slice(0, -".toml".length)}\``).join(", "),
    ];
  },
  async fetchModels() {
    return fetchLowRouterModels();
  },
  parseModels(raw) {
    return lowRouterModels(LowRouterResponse.parse(raw).data);
  },
  translateModel(model, context) {
    // The file as written (an override-only base_model overlay), not the merged
    // model: re-factoring it against today's lab entry would also rewrite
    // overrides the sync does not own.
    const authored = context.authored(model.id);
    if (authored === undefined) return undefined;
    const built = buildLowRouterModel(model, authored, context.header?.(model.id));
    return { id: model.id, ...built };
  },
} satisfies SyncProvider<LowRouterModel>;

export async function fetchLowRouterModels(fetcher: typeof fetch = fetch) {
  const response = await fetcher(API_ENDPOINT);
  if (!response.ok) {
    throw new Error(`LowRouter models request failed: ${response.status} ${response.statusText}`);
  }
  const raw = await response.json();
  const autos = LowRouterResponse.parse(raw).data.filter((entry) => isAutoID(entry.id)).length;
  if (autos < MIN_AUTO_MODELS) {
    throw new Error(
      `LowRouter listed ${autos} auto models, below the ${MIN_AUTO_MODELS} needed to tell a catalog change`
        + " from a truncated response",
    );
  }
  return raw;
}

/** `auto/<creator>/<model>`, without a region or jurisdiction suffix. */
export function isAutoID(id: string) {
  return /^auto\/[^/]+\/[^/]+$/.test(id);
}

/** Resolve every unscoped auto ID's routes against the pinned `provider/creator/model` entries. */
export function lowRouterModels(entries: LowRouterEntry[]): LowRouterModel[] {
  const pinned = new Map(entries.filter((entry) => !entry.id.startsWith("auto/")).map((entry) => [entry.id, entry]));
  const route = (id: string): LowRouterRoute => {
    const parts = id.split("/");
    const locode = parts.slice(3).join("/");
    const entry = pinned.get(parts.slice(0, 3).join("/"));
    const region = entry?.regions?.find((candidate) => candidate.locode === locode);
    return {
      id,
      provider: parts[0] ?? "",
      locode,
      pricing: region?.pricing ?? undefined,
      fx: (region?.fx ?? entry?.fx ?? [])[0],
    };
  };
  return entries.filter((entry) => isAutoID(entry.id)).map((entry) => {
    const routing = entry.auto_routing;
    const defaultID = routing?.default_routes?.[0];
    return {
      id: entry.id,
      lifecycle: entry.lifecycle ?? undefined,
      routingReason: routing?.routing_reason ?? undefined,
      defaultRoute: defaultID === undefined ? undefined : route(defaultID),
      candidates: (routing?.candidates ?? []).map(route),
    };
  });
}

// Quotes come with at most four decimals; rounding drops float noise only.
function price(value: number) {
  return Number(value.toFixed(6));
}

/** The v1 cost a route bills: list prices, cache prices and context tiers, all from the route. */
export function routeCost(route: LowRouterRoute): Cost | undefined {
  const pricing = route.pricing;
  if (pricing === undefined) return undefined;
  if (pricing.currency !== "USD") {
    throw new Error(`LowRouter route ${route.id} is quoted in ${pricing.currency}; ${API_ENDPOINT} should quote USD`);
  }
  const optional = (value: number | undefined) => (value === undefined ? undefined : price(value));
  const tiers = (pricing.context_tiers ?? []).map((tier) => ({
    tier: { type: "context" as const, size: tier.threshold_tokens },
    input: price(tier.prompt_per_1m_tokens),
    output: price(tier.completion_per_1m_tokens),
    cache_read: optional(tier.cache_read_per_1m_tokens),
    cache_write: optional(tier.cache_write_per_1m_tokens),
  }));
  return {
    input: price(pricing.prompt_per_1m_tokens),
    output: price(pricing.completion_per_1m_tokens),
    cache_read: optional(pricing.cache_read_per_1m_tokens),
    cache_write: optional(pricing.cache_write_per_1m_tokens),
    tiers: tiers.length > 0 ? tiers : undefined,
  } as Cost;
}

const COST_KEYS = ["input", "output", "cache_read", "cache_write", "tiers"] as const;

function costKeys(cost: Cost | undefined) {
  const picked: Record<string, unknown> = {};
  for (const key of COST_KEYS) {
    const value = cost?.[key];
    if (value === undefined) continue;
    picked[key] = key === "tiers"
      ? (value as Record<string, unknown>[]).map((tier) =>
        Object.fromEntries(Object.entries(tier).filter(([, field]) => field !== undefined)))
      : value;
  }
  return picked;
}

export function sameCost(a: Cost | undefined, b: Cost | undefined) {
  return isDeepStrictEqual(costKeys(a), costKeys(b));
}

type Tier = NonNullable<Cost["tiers"]>[number];

const QUOTED_KEYS = ["cache_read", "cache_write"] as const;
const LABELS: Record<string, string> = { cache_read: "cache read", cache_write: "cache write", tiers: "context tiers" };

function defined<T extends object>(value: T) {
  return Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined)) as Partial<T>;
}

/**
 * A route's quote laid over the authored cost. The quote is authoritative only for
 * the fields it states: a cache price or context tier it doesn't quote keeps the
 * authored value (a cache write the file documents from the lab's price list, say).
 * Tiers it does quote replace the authored ones, each keeping the authored fields
 * the quote leaves out. Returns the merged cost and the authored fields kept.
 */
export function quoteOver(authored: Cost | undefined, quote: Cost) {
  const kept: string[] = [];
  const cost = { ...authored, ...defined(quote) } as Cost;
  for (const key of QUOTED_KEYS) {
    if (quote[key] === undefined && authored?.[key] !== undefined) kept.push(LABELS[key]!);
  }
  if (quote.tiers === undefined) {
    if (authored?.tiers !== undefined) kept.push(LABELS.tiers!);
  } else {
    cost.tiers = quote.tiers.map((tier) => {
      const match = authored?.tiers?.find((candidate) => candidate.tier.size === tier.tier.size);
      for (const key of QUOTED_KEYS) {
        const label = `${LABELS[key]} over ${tier.tier.size.toLocaleString("en-US")} tokens`;
        if (tier[key] === undefined && match?.[key] !== undefined) kept.push(label);
      }
      return { ...match, ...defined(tier) } as Tier;
    });
  }
  return { cost, kept };
}

/**
 * The price a file should carry. A file keeps its price while one of the ID's routes
 * still bills it (on the fields that route quotes), so a default route that moves
 * between equally valid routes (LowRouter picks it by grid carbon intensity) does
 * not churn the file. A price no route bills any more moves to the default route's.
 */
export function pickCost(model: LowRouterModel, existing: Cost | undefined) {
  if (existing !== undefined) {
    for (const candidate of model.candidates) {
      const quote = routeCost(candidate);
      if (quote !== undefined && sameCost(quoteOver(existing, quote).cost, existing)) {
        return { cost: existing, route: undefined, kept: [] };
      }
    }
  }
  const route = model.defaultRoute;
  const quote = route === undefined ? undefined : routeCost(route);
  if (route === undefined || quote === undefined) {
    throw new Error(`LowRouter ${model.id} has no priced default route in ${API_ENDPOINT}`);
  }
  // The header states the conversion basis, and only EUR-billed routes are
  // converted today; any other pair fails until the header can describe it.
  if (route.fx !== undefined && route.fx.pair !== "EURUSD") {
    throw new Error(`LowRouter route ${route.id} is converted from ${route.fx.pair ?? "an unstated pair"}; only EURUSD is described`);
  }
  return { ...quoteOver(existing, quote), route };
}

/**
 * Patch price and lifecycle into the authored file; every other field, including
 * reasoning controls, replay field and limits, stays as written.
 */
export function buildLowRouterModel(
  model: LowRouterModel,
  authored: ExistingModel,
  header: string | undefined,
  today = new Date().toISOString().slice(0, 10),
): { model: SyncedModel; header?: string } {
  const picked = pickCost(model, authored.cost);
  const priceMoved = picked.route !== undefined && !sameCost(picked.cost, authored.cost);
  const cost = priceMoved ? picked.cost : authored.cost;
  // LowRouter's lifecycle is active or deprecated; any other authored status
  // (such as beta) is kept, as is deprecated once set.
  const status = model.lifecycle === "deprecated" ? "deprecated" : authored.status;
  return {
    model: { ...authored, cost, status } as SyncedModel,
    header: priceMoved ? costHeader(model, picked.route!, header, today, picked.kept) : header,
  };
}

/** Fresh cost lines for a route, followed by the existing header's evidence paragraphs. */
export function costHeader(
  model: LowRouterModel,
  route: LowRouterRoute,
  header: string | undefined,
  today: string,
  kept: string[] = [],
) {
  const all = (header ?? "").split("\n").filter((line) => line.startsWith("#"));
  const heads = citationHeads(all);
  const start = all.findIndex((line) => COST_START.test(line));
  const end = start === -1 ? -1 : all.findIndex((line, index) => index > start && EVIDENCE.test(line));
  const paragraph = start === -1 ? [] : all.slice(start, end === -1 ? undefined : end).map((_, index) => index + start);
  // Kept-field citations from the cost paragraph move below the new cost lines.
  const citations = paragraph.filter((index) => heads[index] !== undefined && cites(heads[index]!, kept))
    .map((index) => all[index]!);
  const outside = (index: number) =>
    !paragraph.includes(index) && !(heads[index] !== undefined && TIER_CITATION.test(heads[index]!) && !cites(heads[index]!, kept));
  const lines = all.map((line, index) => (outside(index) ? line : undefined));
  // Without a cost paragraph, every line is kept ahead of the new one.
  const before = (start === -1 ? lines : lines.slice(0, start)).filter((line) => line !== undefined);
  const after = (start === -1 || end === -1 ? [] : lines.slice(end)).filter((line) => line !== undefined);
  const count = model.candidates.length;
  const fx = route.fx;
  const billing = fx === undefined
    ? "that route bills in USD, so this is its USD quote as the API returns it, with no currency conversion."
    : `that route bills in EUR, converted by LowRouter at ${fx.rate} USD/EUR (ECB ${fx.fixing ?? "monthly"} fixing, ${fx.as_of ?? "date not stated"}).`;
  return [
    ...before,
    `# Source: ${API_ENDPOINT} (synced ${today}): this ID has ${count} route${count === 1 ? "" : "s"}.`,
    `# Cost is the default route, ${route.id} (routing_reason ${model.routingReason ?? "not stated"});`,
    `# ${billing}`,
    "# Another route can serve a request (the key's routing policy, or a failover); usage.cost on the",
    "# response carries the amount debited.",
    ...(kept.length === 0 ? [] : [`# Not quoted by that route, so kept as authored before this sync: ${kept.join(", ")}.`]),
    ...citations,
    ...after,
  ].join("\n") + "\n";
}
