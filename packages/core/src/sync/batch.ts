import { namesBatch, type CostFactorV2, type CostWhenV2 } from "../schema-v2.js";

/**
 * One price of a model and of its batch variant (OpenRouter's `<id>:batch`, Vercel's `<id>-batch`): where it goes
 * in a v2 cost (`["text", "input", "cache", "read"]`) and the condition it applies under ("" for the base price, else
 * a context tier or time window). A price one side doesn't list is undefined.
 */
export interface BatchPrice {
  path: string[];
  when: string;
  base?: number;
  batch?: number;
}

/**
 * Source models with each batch variant (`<id><suffix>`) attached to its base model as `batch_variant`. A variant whose
 * base model the source doesn't list stays in the list, marked `batch_without_base`, for the sync to report.
 */
export function withBatchVariants<T extends { id: string }>(models: T[], suffix: string) {
  const isBatch = (model: T) => model.id.endsWith(suffix);
  const baseID = (model: T) => model.id.slice(0, -suffix.length);
  const variants = new Map(models.filter(isBatch).map((model) => [baseID(model), model]));
  const ids = new Set(models.filter((model) => !isBatch(model)).map((model) => model.id));
  return [
    ...models.filter((model) => !isBatch(model)).map((model): T & { batch_variant?: T; batch_without_base?: boolean } => {
      const variant = variants.get(model.id);
      return variant === undefined ? model : { ...model, batch_variant: variant };
    }),
    ...models.filter((model) => isBatch(model) && !ids.has(baseID(model))).map((model) => ({ ...model, batch_without_base: true })),
  ];
}

type FactorTree = { [key: string]: FactorTree | number };

/**
 * The batch multiplier's factor that turns every base price into its batch price, or why there is none. Each price
 * path gets one ratio, since a multiplier applies after context tiers and time windows, so every condition must give
 * the same ratio. The factor names sections (`{ text = 0.5 }`), never a plain number, so `web_search` keeps its price,
 * and nests down to the prices whose ratios differ (`{ text = { input = { price = 0.5, cache = { read = 1 } }, output = 0.5 } }`).
 */
export function batchFactor(prices: BatchPrice[]): { factor: Record<string, CostFactorV2> } | { reason: string } {
  const groups = new Map<string, BatchPrice[]>();
  for (const price of prices) groups.set(price.path.join("."), [...(groups.get(price.path.join(".")) ?? []), price]);
  const paths: Required<BatchPrice>[][] = [];
  for (const [key, entries] of groups) {
    const label = (entry: BatchPrice) => entry.when === "" ? key : `${key} when ${entry.when}`;
    const missing = entries.find((entry) => (entry.base === undefined) !== (entry.batch === undefined));
    if (missing !== undefined) {
      return { reason: `${missing.base === undefined ? "only the batch variant" : "only the base model"} prices ${label(missing)}` };
    }
    const priced = entries.filter((entry): entry is Required<BatchPrice> => entry.base !== undefined && entry.batch !== undefined);
    const free = priced.find((entry) => entry.base === 0 && entry.batch !== 0);
    if (free !== undefined) return { reason: `${label(free)} is free but costs ${free.batch} in batch` };
    const above = priced.find((entry) => entry.batch > entry.base);
    if (above !== undefined) return { reason: `${label(above)} costs more in batch (${above.batch} vs ${above.base})` };
    const scaled = priced.filter((entry) => entry.base > 0);
    if (scaled.length > 0) paths.push(scaled);
  }
  if (paths.length === 0) return { reason: "no price to scale" };
  // The largest prices need the most decimals, so their ratio comes first and the rest reuse it where it reproduces
  // them: one ratio for a model discounted by 1/2.2, not 0.4545 on some prices and 0.454545 on others.
  const largest = (entries: Required<BatchPrice>[]) => Math.max(...entries.map((entry) => entry.base));
  const ratios: number[] = [];
  const chosen = new Map<Required<BatchPrice>[], number>();
  for (const entries of [...paths].sort((a, b) => largest(b) - largest(a))) {
    const ratio = ratios.find((value) => reproduces(entries, value)) ?? reproducingRatio(entries);
    if (ratio === undefined) {
      const key = entries[0]!.path.join(".");
      return {
        reason: new Set(entries.map((entry) => entry.batch / entry.base)).size > 1
          ? `${key} has a different batch ratio in its tiers`
          : `no ratio reproduces the batch price of ${key}`,
      };
    }
    if (!ratios.includes(ratio)) ratios.push(ratio);
    chosen.set(entries, ratio);
  }
  const tree: FactorTree = {};
  for (const entries of paths) setLeaf(tree, entries[0]!.path, chosen.get(entries)!);
  return { factor: Object.fromEntries(Object.entries(tree).map(([section, node]) => [section, collapse(node, section)])) };
}

// The ratio, at the fewest decimals from 4, that gives every batch price from its base price.
function reproducingRatio(entries: Required<BatchPrice>[]) {
  const first = entries[0]!;
  for (let decimals = 4; decimals <= 8; decimals++) {
    const ratio = Math.round((first.batch / first.base) * 10 ** decimals) / 10 ** decimals;
    if (reproduces(entries, ratio)) return ratio;
  }
  return undefined;
}

// Whether the ratio gives each batch price at the 6 decimals per 1M tokens the syncs round prices to.
function reproduces(entries: Required<BatchPrice>[], ratio: number) {
  return entries.every((entry) => Math.round(entry.base * ratio * 1e6) === Math.round(entry.batch * 1e6));
}

function setLeaf(tree: FactorTree, path: string[], ratio: number) {
  const parent = path.slice(0, -1).reduce<FactorTree>((node, key) => {
    const child = node[key];
    if (typeof child === "object") return child;
    return (node[key] = {});
  }, tree);
  parent[path.at(-1)!] = ratio;
}

// A node whose prices all share one ratio is that ratio. `cache` stays keyed by `read` and `write` unless the
// entry it's in collapses, so a ratio for cache reads doesn't read as one for writes too.
function collapse(node: FactorTree | number, key: string): CostFactorV2 {
  if (typeof node === "number") return node;
  const ratio = uniform(node);
  if (ratio !== undefined && key !== "cache") return ratio;
  return Object.fromEntries(Object.entries(node).map(([child, value]) => [child, collapse(value, child)]));
}

function uniform(node: FactorTree | number): number | undefined {
  if (typeof node === "number") return node;
  const values = Object.values(node).map(uniform);
  return values.every((value) => value !== undefined && value === values[0]) ? values[0] : undefined;
}

/**
 * v2 values for a model's batch support: `capabilities.batch` and its one `when = { batch = { equals = true } }`
 * multiplier, or neither when the host lists no batch variant. The syncs own both on these providers; other
 * multipliers are kept in place.
 */
export function batchV2Set(factor: CostFactorV2 | undefined) {
  return {
    "capabilities.batch": factor === undefined ? undefined : true,
    "cost.multipliers": (current: unknown) => withBatchMultiplier(current, factor),
  };
}

export function withBatchMultiplier(current: unknown, factor: CostFactorV2 | undefined) {
  const list = Array.isArray(current) ? current : [];
  if (factor === undefined) {
    const kept = list.filter((rule) => !(isRecord(rule) && isRecord(rule.when) && namesBatch(rule.when as CostWhenV2)));
    return kept.length > 0 ? kept : undefined;
  }
  const rule = { when: { batch: { equals: true } }, factor };
  const index = list.findIndex(isBatchRule);
  if (index === -1) return [...list, rule];
  return list.flatMap((item, at) => (at === index ? [rule] : isBatchRule(item) ? [] : [item]));
}

/** A sync's v2 values with batch support added, composing the two `cost.multipliers` updates when both have one. */
export function withBatchV2Set(v2Set: Record<string, unknown>, batch: Record<string, unknown>) {
  const own = v2Set["cost.multipliers"];
  const added = batch["cost.multipliers"];
  if (own === undefined || added === undefined) return { ...v2Set, ...batch };
  const apply = (value: unknown, current: unknown) => (typeof value === "function" ? value(current) : value);
  return { ...v2Set, ...batch, "cost.multipliers": (current: unknown) => apply(added, apply(own, current)) };
}

function isBatchRule(rule: unknown) {
  if (!isRecord(rule) || !isRecord(rule.when) || Object.keys(rule.when).length !== 1) return false;
  const condition = rule.when.batch;
  return isRecord(condition) && Object.keys(condition).length === 1 && condition.equals === true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
