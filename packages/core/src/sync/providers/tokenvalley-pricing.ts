import { z } from "zod";

import { CostV2, type CostWhenV2 } from "../../schema-v2.js";

// The public directory contains pre-discount prices. Its frontend selects the
// cheapest publicly selectable group on a model's channels, not `auto`'s ratio.
const Money = z.number().finite().nonnegative();
const Name = z.string().min(1).refine((value) => value === value.trim());
const ModelID = Name.refine((value) => !/^[A-Za-z]:/.test(value) && !/[\\\s\x00-\x1f\x7f]/.test(value)
  && value.split("/").every((part) => part !== "" && part !== "." && part !== ".."),
"Model ID must be a safe relative path");
const Currency = z.string().refine((value) => value.toUpperCase() === "USD", "Only USD billing is supported");
const currencyFields = {
  currency: Currency.optional(),
  billing_currency: Currency.optional(),
  pricing_currency: Currency.optional(),
  price_currency: Currency.optional(),
};
const CatalogModel = z.object({
  model_name: ModelID,
  category: Name,
  quota_type: z.number().int().nonnegative(),
  model_ratio: Money.optional(),
  model_price: Money.optional(),
  completion_ratio: Money.optional(),
  cache_ratio: Money.optional(),
  create_cache_ratio: Money.optional(),
  billing_mode: z.string().optional(),
  billing_expr: z.string().optional(),
  // https://tokenvalley.ai/pricing (2026-12-17) strips plugin usage metadata
  // for ordinary pricing, leaving the expression and USD rates unchanged.
  // Older entries and video pricing omit the flag. Other values need review.
  ordinary_pricing: z.literal(true).optional(),
  billing_usage_schema: z.record(z.unknown()).optional(),
  enable_groups: z.array(Name).min(1),
  channel_ids: z.array(z.number().int().positive()).min(1),
  ...currencyFields,
}).passthrough();

export type TokenValleyCatalogModel = z.infer<typeof CatalogModel>;
export type TokenValleySourceModel = TokenValleyCatalogModel & {
  selectedGroup: string;
  groupRatio: number;
};

const Directory = z.object({
  success: z.literal(true),
  data: z.object({
    models: z.array(CatalogModel).min(1),
    channels: z.array(z.object({
      channel_id: z.number().int().positive(),
      groups: z.array(Name).min(1),
    }).passthrough()).min(1),
  }).passthrough(),
  group_ratio: z.record(Money),
  usable_group: z.record(z.string()),
  ...currencyFields,
}).passthrough();

function unique<T>(values: T[], label: string): void {
  if (new Set(values).size !== values.length) throw new Error(`Duplicate ${label}`);
}

function knownPricingFields(record: Record<string, unknown>, allowed: string[]): void {
  const known = new Set([...allowed, ...Object.keys(currencyFields)]);
  for (const key of Object.keys(record)) {
    if ((/(?:^|_)(?:billing|pricing|price|currency|unit)(?:_|$)/.test(key) || key.endsWith("_ratio"))
      && !known.has(key)) throw new Error(`Unsupported pricing metadata: ${key}`);
  }
}

export function parseTokenValleyCatalog(raw: unknown): TokenValleySourceModel[] {
  const directory = Directory.parse(raw);
  knownPricingFields(directory, ["group_ratio"]);
  unique(directory.data.models.map((model) => model.model_name.normalize("NFC").toLowerCase()), "model IDs (case-insensitive)");
  unique(directory.data.channels.map((channel) => channel.channel_id), "channel IDs");
  const channels = new Map(directory.data.channels.map((channel) => {
    unique(channel.groups, `groups on channel ${channel.channel_id}`);
    return [channel.channel_id, channel] as const;
  }));

  return directory.data.models.map((model) => {
    knownPricingFields(model, [...Object.keys(CatalogModel.shape), "billing_usage_examples", "pricing_version"]);
    unique(model.enable_groups, `groups on ${model.model_name}`);
    unique(model.channel_ids, `channels on ${model.model_name}`);
    const enabled = new Set(model.enable_groups);
    const available = new Set<string>();
    for (const id of model.channel_ids) {
      const channel = channels.get(id);
      if (!channel) throw new Error(`${model.model_name}: missing channel ${id}`);
      for (const group of channel.groups) {
        if (group !== "auto" && enabled.has(group) && Object.hasOwn(directory.usable_group, group)) {
          if (!Object.hasOwn(directory.group_ratio, group)) {
            throw new Error(`${model.model_name}: public group ${group} has no price ratio`);
          }
          available.add(group);
        }
      }
    }
    const groups = [...available].sort((a, b) =>
      directory.group_ratio[a]! - directory.group_ratio[b]! || (a < b ? -1 : a > b ? 1 : 0));
    const selectedGroup = groups[0];
    if (selectedGroup === undefined) throw new Error(`${model.model_name}: no priced public group`);
    return { ...model, selectedGroup, groupRatio: directory.group_ratio[selectedGroup]! };
  });
}

type Expr =
  | { kind: "number"; value: string }
  | { kind: "string"; value: string }
  | { kind: "variable"; name: string }
  | { kind: "call"; name: string; args: Expr[] }
  | { kind: "binary"; op: string; left: Expr; right: Expr }
  | { kind: "conditional"; condition: Expr; yes: Expr; no: Expr };

type Token = { kind: "number" | "string" | "name" | "symbol"; value: string };
const PRECEDENCE: Record<string, number> = { "&&": 1, "==": 2, ">=": 2, "<": 2, "+": 3, "*": 4, "/": 4 };

// Parse a bounded expression, then recognize only the documented billing shapes.
// Never execute feed code or extract coefficients while ignoring unmatched text.
function parseExpression(source: string): Expr {
  const input = source.startsWith("v1:") ? source.slice(3) : source;
  if (input.length > 16_384) throw new Error("Billing expression is too long");
  const tokens: Token[] = [];
  let offset = 0;
  while (offset < input.length) {
    const rest = input.slice(offset);
    const whitespace = /^\s+/.exec(rest);
    if (whitespace) { offset += whitespace[0].length; continue; }
    const number = /^(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?/.exec(rest);
    const string = /^"(?:[^"\\]|\\.)*"/.exec(rest);
    const name = /^[A-Za-z_][A-Za-z_0-9]*/.exec(rest);
    const symbol = /^(?:&&|==|>=|[<+*/(),?:])/.exec(rest);
    const match = number ?? string ?? name ?? symbol;
    if (!match) throw new Error(`Unsupported billing expression token at ${offset}`);
    tokens.push({ kind: number ? "number" : string ? "string" : name ? "name" : "symbol", value: match[0] });
    if (tokens.length > 512) throw new Error("Billing expression has too many tokens");
    offset += match[0].length;
  }
  let cursor = 0;
  const take = (value: string) => {
    if (tokens[cursor]?.value !== value) throw new Error(`Expected ${value} in billing expression`);
    cursor++;
  };
  const parse = (minimum = 0, depth = 0): Expr => {
    if (depth > 64) throw new Error("Billing expression nesting is too deep");
    const token = tokens[cursor++];
    if (!token) throw new Error("Incomplete billing expression");
    let left: Expr;
    if (token.kind === "number") {
      const value = Money.parse(Number(token.value));
      if (value === 0 && /[1-9]/.test(token.value.split(/[eE]/)[0]!)) throw new Error("Price underflow");
      left = { kind: "number", value: token.value };
    } else if (token.kind === "string") {
      left = { kind: "string", value: JSON.parse(token.value) };
    } else if (token.kind === "name") {
      if (tokens[cursor]?.value === "(") {
        cursor++;
        const args: Expr[] = [];
        if (tokens[cursor]?.value !== ")") {
          args.push(parse(0, depth + 1));
          while (tokens[cursor]?.value === ",") { cursor++; args.push(parse(0, depth + 1)); }
        }
        take(")");
        left = { kind: "call", name: token.value, args };
      } else left = { kind: "variable", name: token.value };
    } else if (token.value === "(") {
      left = parse(0, depth + 1);
      take(")");
    } else throw new Error("Unsupported billing expression operand");
    while (true) {
      const op = tokens[cursor]?.value;
      const precedence = op === undefined || !Object.hasOwn(PRECEDENCE, op) ? undefined : PRECEDENCE[op];
      if (precedence === undefined || precedence < minimum) break;
      cursor++;
      left = { kind: "binary", op: op!, left, right: parse(precedence + 1, depth + 1) };
    }
    if (minimum === 0 && tokens[cursor]?.value === "?") {
      cursor++;
      const yes = parse(0, depth + 1);
      take(":");
      left = { kind: "conditional", condition: left, yes, no: parse(0, depth + 1) };
    }
    return left;
  };
  const result = parse();
  if (cursor !== tokens.length) throw new Error("Unconsumed billing expression suffix");
  return result;
}

function flatten(expr: Expr, op: string): Expr[] {
  return expr.kind === "binary" && expr.op === op
    ? [...flatten(expr.left, op), ...flatten(expr.right, op)] : [expr];
}

function numeric(expr: Expr): string {
  if (expr.kind !== "number") throw new Error("Expected a numeric billing coefficient");
  return expr.value;
}

function text(expr: Expr): string {
  if (expr.kind !== "string") throw new Error("Expected a billing string literal");
  return expr.value;
}

function call(expr: Expr, name: string, count: number): Expr[] {
  if (expr.kind !== "call" || expr.name !== name || expr.args.length !== count) {
    throw new Error(`Expected ${name} with ${count} arguments`);
  }
  return expr.args;
}

function tier(expr: Expr): { name: string; body: Expr } {
  const args = call(expr, "tier", 2);
  return { name: text(args[0]!), body: args[1]! };
}

// Multiplication is exact in decimal before its final conversion to a JSON number.
// This avoids artifacts such as 1.3755500000000003 without rounding paid prices to zero.
function multiply(...values: (string | number)[]): number {
  let coefficient = 1n;
  let scale = 0;
  for (const value of values) {
    const string = String(value);
    Money.parse(Number(string));
    const match = /^(\d*)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(string);
    if (!match || string.length > 100) throw new Error("Invalid decimal price");
    coefficient *= BigInt((match[1] || "0") + (match[2] ?? ""));
    scale += (match[2]?.length ?? 0) - Number(match[3] ?? 0);
  }
  const result = Number(`${coefficient}e${-scale}`);
  Money.parse(result);
  if (coefficient !== 0n && result === 0) throw new Error("Price underflow");
  return result;
}

function textCost(expr: Expr, ratio: number): CostV2 {
  const parsed = tier(expr);
  if (!["base", "flat"].includes(parsed.name)) throw new Error("Unsupported token tier");
  const prices = new Map<string, string>();
  for (const term of flatten(parsed.body, "+")) {
    if (term.kind !== "binary" || term.op !== "*" || term.left.kind !== "variable"
      || !["p", "c", "cr", "cc", "cc1h"].includes(term.left.name)) {
      throw new Error("Unsupported token price term");
    }
    if (prices.has(term.left.name)) throw new Error("Duplicate token price term");
    prices.set(term.left.name, numeric(term.right));
  }
  if (!prices.has("p") || !prices.has("c")) throw new Error("Missing input/output token price");
  const price = (key: string) => multiply(prices.get(key)!, ratio);
  const cache: NonNullable<NonNullable<CostV2["text"]>["input"]>["cache"] = {};
  if (prices.has("cr")) cache.read = price("cr");
  if (prices.has("cc1h")) {
    cache.write = { ...(prices.has("cc") ? { "5m": price("cc") } : {}), "1h": price("cc1h") };
  } else if (prices.has("cc")) cache.write = price("cc");
  return { text: {
    input: { price: price("p"), ...(Object.keys(cache).length ? { cache } : {}) },
    output: { price: price("c") },
  } };
}

function timeWindow(expr: Expr): { start: number; end: number; factor: number } {
  if (expr.kind !== "conditional" || Number(numeric(expr.no)) !== 1) throw new Error("Unsupported time price rule");
  const factor = Number(numeric(expr.yes));
  const bounds = new Map<string, number>();
  for (const term of flatten(expr.condition, "&&")) {
    if (term.kind !== "binary" || ![">=", "<"].includes(term.op) || term.left.kind !== "call"
      || !["hour", "weekday"].includes(term.left.name)) throw new Error("Unsupported time condition");
    const args = call(term.left, term.left.name, 1);
    if (text(args[0]!) !== "Asia/Shanghai") throw new Error("Unsupported billing timezone");
    const key = `${term.left.name}${term.op}`;
    if (bounds.has(key)) throw new Error("Duplicate time condition");
    bounds.set(key, Number(numeric(term.right)));
  }
  const start = bounds.get("hour>=");
  const end = bounds.get("hour<");
  if (bounds.size !== 4 || bounds.get("weekday>=") !== 1 || bounds.get("weekday<") !== 6
    || start === undefined || end === undefined || !Number.isInteger(start) || !Number.isInteger(end)
    || start < 8 || end > 24 || start >= end) {
    throw new Error("Unsupported weekday/hour window");
  }
  return { start: start - 8, end: end - 8, factor };
}

function timedTextCost(expr: Expr, ratio: number): CostV2 {
  const parts = flatten(expr, "*");
  if (parts.length !== 3) throw new Error("Unsupported time-adjusted billing expression");
  const cost = textCost(parts[0]!, ratio);
  const windows = parts.slice(1).map(timeWindow).sort((a, b) => a.start - b.start);
  if (windows[0]!.end > windows[1]!.start || windows[0]!.factor !== windows[1]!.factor) {
    throw new Error("Overlapping or differently priced time windows");
  }
  const hhmm = (hour: number) => `${String(hour).padStart(2, "0")}:00`;
  const when: CostWhenV2 = {
    utc_days: { in: ["mon", "tue", "wed", "thu", "fri"] },
    any: windows.map(({ start, end }) => ({ all: [
      { utc_hours: { gte: hhmm(start) } }, { utc_hours: { lt: hhmm(end) } },
    ] })),
  };
  return { ...cost, multipliers: [{ when, factor: { text: windows[0]!.factor } }] };
}

const RESOLUTIONS = ["480P", "768P", "1080P", "2K", "4K"] as const;
const UsageSchema = z.object({
  extra_images: z.object({ type: z.literal("number"), unit: z.literal("count"),
    description: z.object({ en: z.literal("Images beyond the first 5 free images") }).passthrough() }).passthrough(),
  input_seconds: z.object({ type: z.literal("number"), unit: z.literal("second") }).passthrough(),
  seconds: z.object({ type: z.literal("number"), unit: z.literal("second") }).passthrough(),
  tokens: z.object({ type: z.literal("number"), unit: z.literal("token") }).passthrough(),
  resolution: z.object({ enum: z.array(z.string()) }).passthrough(),
}).passthrough();

function videoPrices(expr: Expr, source: TokenValleySourceModel) {
  const schema = UsageSchema.parse(source.billing_usage_schema);
  if (schema.resolution.enum.join(",") !== RESOLUTIONS.join(",")) throw new Error("Unsupported video resolutions");
  let next = expr;
  const rows = RESOLUTIONS.map((resolution, index) => {
    let branch: Expr;
    if (index < RESOLUTIONS.length - 1) {
      if (next.kind !== "conditional" || next.condition.kind !== "binary" || next.condition.op !== "=="
        || text(call(next.condition.left, "u", 1)[0]!) !== "resolution"
        || text(next.condition.right) !== resolution) throw new Error("Unsupported video tier condition");
      branch = next.yes;
      next = next.no;
    } else branch = next;
    const parsed = tier(branch);
    if (parsed.name !== resolution) throw new Error("Video tier label does not match resolution");
    const prices = new Map<string, string>();
    for (let term of flatten(parsed.body, "+")) {
      let perMillion = false;
      if (term.kind === "binary" && term.op === "/") {
        if (Number(numeric(term.right)) !== 1_000_000) throw new Error("Unsupported video token denominator");
        perMillion = true;
        term = term.left;
      }
      if (term.kind !== "binary" || term.op !== "*") throw new Error("Unsupported video price term");
      const field = text(call(term.left, "u", 1)[0]!);
      if (!["extra_images", "input_seconds", "seconds", "tokens"].includes(field)
        || prices.has(field) || perMillion !== (field === "tokens")) throw new Error("Unsupported/duplicate video usage term");
      prices.set(field, numeric(term.right));
    }
    if (prices.size !== 4 || Number(prices.get("tokens")) !== 0) throw new Error("Unsupported video token charge");
    return { resolution,
      input: multiply(prices.get("input_seconds")!, source.groupRatio),
      output: multiply(prices.get("seconds")!, source.groupRatio),
      extraImage: multiply(prices.get("extra_images")!, source.groupRatio),
    };
  });
  if (rows.some((row) => row.extraImage !== rows[0]!.extraImage)) throw new Error("Resolution-dependent extra-image charge needs manual review");
  return rows;
}

function videoCost(expr: Expr, source: TokenValleySourceModel): CostV2 {
  const rows = videoPrices(expr, source);
  const cost = (direction: "input" | "output") => ({
    unit: "second" as const,
    // The last tier is the expression's unconditional else, including absent or
    // unrecognized resolution values. Preserve that fallback; do not guess an
    // API default from the cheapest explicit resolution.
    price: rows.at(-1)![direction],
    overrides: rows.slice(0, -1).map((row) => ({
      when: { resolution: { equals: row.resolution } }, price: row[direction],
    })),
  });
  // extra_images already subtracts a five-image allowance. Publishing its price
  // under cost.image.input would incorrectly charge every reference image.
  return { video: { input: cost("input"), output: cost("output") } };
}

export function tokenValleyExtraImagePrice(source: TokenValleySourceModel): number | undefined {
  if (source.category !== "video") return undefined;
  if (source.billing_mode !== "tiered_expr" || !source.billing_expr) throw new Error("Missing video billing expression");
  return videoPrices(parseExpression(source.billing_expr.trim()), source)[0]!.extraImage;
}

export function priceTokenValleyModel(source: TokenValleySourceModel): CostV2 {
  Money.parse(source.groupRatio);
  if (source.quota_type !== 0) throw new Error(`${source.model_name}: unsupported quota type`);
  let cost: CostV2;
  if (source.billing_mode === "tiered_expr") {
    if (!source.billing_expr?.trim()) throw new Error("Missing billing expression");
    const expr = parseExpression(source.billing_expr.trim());
    if (source.category === "video") cost = videoCost(expr, source);
    else if (source.category === "text") cost = expr.kind === "call"
      ? textCost(expr, source.groupRatio) : timedTextCost(expr, source.groupRatio);
    else throw new Error("Unsupported billing category");
  } else {
    if (source.billing_mode || source.billing_expr || source.category !== "text") throw new Error("Unsupported legacy billing mode");
    if (source.model_ratio === undefined || source.completion_ratio === undefined) throw new Error("Missing legacy token ratios");
    const input = multiply(2, source.model_ratio, source.groupRatio);
    const cache = {
      ...(source.cache_ratio === undefined ? {} : { read: multiply(2, source.model_ratio, source.cache_ratio, source.groupRatio) }),
      ...(source.create_cache_ratio === undefined ? {} : { write: multiply(2, source.model_ratio, source.create_cache_ratio, source.groupRatio) }),
    };
    cost = { text: {
      input: { price: input, ...(Object.keys(cache).length ? { cache } : {}) },
      output: { price: multiply(2, source.model_ratio, source.completion_ratio, source.groupRatio) },
    } };
  }
  return CostV2.parse(cost);
}
