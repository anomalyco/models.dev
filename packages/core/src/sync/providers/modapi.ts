import { isDeepStrictEqual } from "node:util";
import { readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { z } from "zod";
import type { SyncProvider, SyncedModel } from "../index.js";

const endpoint = "https://modapi.ai/api/pricing";
const modelsDir = "providers/modapi/models";
const MIN_PUBLIC_MODELS = 80;
const MAX_MISSING_PERCENT = 20;
const rate = z.number().finite().nonnegative();
const row = z.object({
  model_name: z.string().min(1), enable_groups: z.array(z.string()),
  billing_expr: z.string().nullish(), model_ratio: rate.nullish(), completion_ratio: rate.nullish(),
  cache_ratio: rate.nullish(), create_cache_ratio: rate.nullish(), create_cache_ratio_1h: rate.nullish(),
});
const snapshot = z.object({
  success: z.literal(true), data: z.array(row).nonempty(),
  group_ratio: z.record(z.string(), rate), locked_groups: z.record(z.string(), z.string()),
});
type Row = z.infer<typeof row>;
type Model = { row: Row; factor: number };
type Rates = { p: number; c: number; cr?: number; cc?: number; cc1h?: number; cc12h?: number };
type Band = { start: number; rates: Rates };
type Predicate = (length: number) => boolean;
type Selector = (length: number) => Rates;
type Doc = Record<string, any>;

export function publicModels(raw: unknown): Model[] {
  const { data, group_ratio: ratios, locked_groups: locked } = snapshot.parse(raw);
  const seen = new Set<string>();
  const result: Model[] = [];
  for (const row of data) {
    if (seen.has(row.model_name)) throw new Error("Duplicate ModAPI model " + row.model_name);
    seen.add(row.model_name);
    const groups = row.enable_groups.filter(g => g.startsWith("Tier_") && !Object.hasOwn(locked, g));
    if (!groups.length) continue;
    const factor = Math.min(...groups.map(g => ratios[g] ?? NaN));
    if (!Number.isFinite(factor)) throw new Error("Missing public group ratio for " + row.model_name);
    result.push({ row, factor });
  }
  if (result.length < MIN_PUBLIC_MODELS) {
    throw new Error(`ModAPI public Tier catalog looks truncated: ${result.length} models, minimum ${MIN_PUBLIC_MODELS}`);
  }
  return result;
}

function coefficients(body: string): Rates {
  const result: Record<string, number> = {};
  for (const term of body.split("+")) {
    const match = /^\s*(p|c|cr|cc|cc1h|cc12h)\s*\*\s*(\d+(?:\.\d+)?)\s*$/.exec(term);
    if (!match || Object.hasOwn(result, match[1]!)) throw new Error("Unsupported ModAPI price term");
    result[match[1]!] = Number(match[2]);
  }
  if (result.p === undefined || result.c === undefined) throw new Error("Missing input or output rate");
  return result as Rates;
}

// Parse the gateway's ordered context bands. Explicit cache-control conditions are false for
// the default request. An unknown operator or field leaves the existing model for review.
function contextBands(expression: string): Band[] {
  const prices: Rates[] = [];
  const formula = expression.replace(/^v1:/, "")
    .replace(/tier\(\s*"[^"]*"\s*,\s*([^()]+)\)/g, (_, body: string) => "T" + (prices.push(coefficients(body)) - 1))
    .replace(/has\(\s*param\("messages\.#\.(?:content\.#\.)?cache_control\.type"\),\s*"ephemeral"\s*\)/g, "false");
  const tokens = formula.match(/T\d+|false|len|\d+|<=|>=|&&|\|\||[<>!():?]|\S/g) ?? [];
  let i = 0;
  const boundaries = new Set([0]);
  function eat(token: string) {
    if (tokens[i] !== token) return false;
    i++;
    return true;
  }
  function need(s: string) { if (!eat(s)) throw new Error("Expected " + s + " in ModAPI formula"); }
  function atom(): Predicate {
    if (eat("!")) { const inner = atom(); return n => !inner(n); }
    if (eat("(")) { const inner = or(); need(")"); return inner; }
    if (eat("false")) return () => false;
    need("len");
    const op = tokens[i++]!, raw = tokens[i++]!;
    if (!/^\d+$/.test(raw)) throw new Error("Invalid context boundary");
    const bound = Number(raw);
    switch (op) {
      case "<": boundaries.add(bound); return n => n < bound;
      case "<=": boundaries.add(bound + 1); return n => n <= bound;
      case ">": boundaries.add(bound + 1); return n => n > bound;
      case ">=": boundaries.add(bound); return n => n >= bound;
      default: throw new Error("Unsupported context comparison");
    }
  }
  function and(): Predicate {
    const terms = [atom()]; while (eat("&&")) terms.push(atom());
    return n => terms.every(test => test(n));
  }
  function or(): Predicate {
    const terms = [and()]; while (eat("||")) terms.push(and());
    return n => terms.some(test => test(n));
  }
  function branch(): Selector {
    const token = tokens[i] ?? "";
    if (/^T\d+$/.test(token)) { i++; return () => prices[Number(token.slice(1))]!; }
    // A parenthesis enclosing the entire branch differs from one around the predicate.
    if (token === "(") {
      let depth = 0, end = i;
      for (; end < tokens.length; end++) {
        if (tokens[end] === "(") depth++;
        if (tokens[end] === ")" && --depth === 0) break;
      }
      if (!["?", "&&", "||"].includes(tokens[end + 1] ?? "")) {
        i++; const inner = branch(); need(")"); return inner;
      }
    }
    const test = or(); need("?"); const yes = branch(); need(":"); const no = branch();
    return n => test(n) ? yes(n) : no(n);
  }
  const select = branch();
  if (i !== tokens.length) throw new Error("Trailing ModAPI formula terms");
  const bands: Band[] = [];
  for (const start of [...boundaries].sort((a, b) => a - b)) {
    const rates = select(start);
    if (!isDeepStrictEqual(bands.at(-1)?.rates, rates)) bands.push({ start, rates });
  }
  return bands;
}

function bands(row: Row): Band[] {
  if (row.billing_expr?.trim()) return contextBands(row.billing_expr.trim());
  if (row.model_ratio == null) throw new Error("Missing ModAPI model ratio");
  const p = 2 * row.model_ratio;
  const rates: Rates = { p, c: p * (row.completion_ratio ?? 1) };
  if (row.cache_ratio != null) rates.cr = p * row.cache_ratio;
  if (row.create_cache_ratio != null) rates.cc = p * row.create_cache_ratio;
  if (row.create_cache_ratio_1h != null) rates.cc1h = p * row.create_cache_ratio_1h;
  return [{ start: 0, rates }];
}

function updatedFile(model: Model, file: Doc): Doc {
  const prices = bands(model.row);
  const usd = (value: number) => Number((value * model.factor).toFixed(6));
  function entry(rates: Rates, side: "input" | "output") {
    if (side === "output") return { price: usd(rates.c) };
    // A price in the public catalog does not establish cache support on this host.
    if (!file.capabilities?.cache?.implicit && !file.capabilities?.cache?.explicit) return { price: usd(rates.p) };
    const cache: Doc = {};
    if (rates.cr !== undefined) cache.read = usd(rates.cr);
    if (rates.cc1h !== undefined && rates.cc12h !== undefined) throw new Error("Unsupported ModAPI cache write mix");
    if (rates.cc12h !== undefined) {
      // ModAPI bills a 12-hour write (cc12h) beside the default 30-minute write (cc) on OpenAI-family formulas.
      cache.write = { ...(rates.cc === undefined ? {} : { "30m": usd(rates.cc) }), "12h": usd(rates.cc12h) };
    } else if (rates.cc1h !== undefined) {
      cache.write = { ...(rates.cc === undefined ? {} : { "5m": usd(rates.cc) }), "1h": usd(rates.cc1h) };
    } else if (rates.cc !== undefined) cache.write = usd(rates.cc);
    return { price: usd(rates.p), ...(Object.keys(cache).length ? { cache } : {}) };
  }
  const next = structuredClone(file);
  next.cost ??= {};
  next.cost.text ??= {};
  for (const side of ["input", "output"] as const) {
    const part: Doc = next.cost.text[side] ??= {};
    const other = (part.overrides ?? []).filter((x: Doc) => !isDeepStrictEqual(Object.keys(x.when ?? {}), ["context"]));
    const overrides = prices.slice(1).map(({ start, rates }) => ({ when: { context: { gt: start - 1 } }, ...entry(rates, side) }));
    if (side === "input") delete part.cache;
    Object.assign(part, entry(prices[0]!.rates, side));
    if (overrides.length || other.length) part.overrides = [...overrides, ...other];
    else delete part.overrides;
  }
  return next;
}

export const modapi = {
  id: "modapi", name: "ModAPI", modelsDir,
  skipCreates: true, trackMissingModels: false, deleteMissing: true,
  async fetchModels() {
    const response = await fetch(endpoint, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error("ModAPI pricing returned " + response.status);
    return response.json();
  },
  parseModels(raw) {
    const models = publicModels(raw);
    const publicIDs = new Set(models.map(({ row }) => row.model_name));
    // Remote-only IDs cannot offset the loss of curated files: skipCreates is enabled.
    const files = readdirSync(modelsDir, { recursive: true, withFileTypes: true })
      .filter(entry => entry.name.endsWith(".toml") && (entry.isFile() || entry.isSymbolicLink()));
    const missing = files.filter(entry => {
      const id = relative(modelsDir, join(entry.parentPath, entry.name)).split(sep).join("/").slice(0, -5);
      return !publicIDs.has(id);
    });
    if (files.length && missing.length * 100 >= files.length * MAX_MISSING_PERCENT) {
      throw new Error(`ModAPI catalog is missing ${missing.length}/${files.length} local models (limit ${MAX_MISSING_PERCENT}%); refusing to sync`);
    }
    return models;
  },
  translateModel(model, context) {
    const id = model.row.model_name;
    const file = context.v2?.(id);
    const authored = context.authored(id);
    if (!file || !authored) return undefined;
    const timed = /\b(?:hour|weekday)\s*\(/.test(model.row.billing_expr ?? "") || id.endsWith("-ultrafast");
    const next = timed ? file : updatedFile(model, file);
    if (isDeepStrictEqual(next, file)) return { id, model: authored as SyncedModel };
    return { id, v2: next };
  },
} satisfies SyncProvider<Model>;
