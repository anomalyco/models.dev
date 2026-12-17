import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";

import type { SyncProvider, SyncedV2Model } from "../index.js";

const API_ENDPOINT = "https://api.helping.io/models";
const PRICE_SOURCE = "https://docs.helping.io/billing/credits/";
const CATALOG_ROOT = path.join(import.meta.dir, "..", "..", "..", "..", "..");

// The list is the only signal that a model was dropped, so a short list that still parses must not read as one.
const MIN_LISTED_MODELS = 20;

// One credit is one US dollar, so a price per million tokens is written as published.
const PRICE_UNIT = "credits_per_million_tokens";

// Lowest first, the order the list publishes them in.
const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

const Price = z.string().regex(/^\d+(\.\d+)?$/, "a price is a plain decimal");

const Prices = z.object({
  input: Price,
  output: Price,
  cache_read: Price.optional(),
  cache_write: Price.optional(),
  cache_write_1h: Price.optional(),
}).strict();

const PriceEntry = z.object({
  conditions: z.object({ prompt_tokens_above: z.number().int().positive().optional() }).strict(),
  effective_from: z.string().datetime().optional(),
  effective_until: z.string().datetime().optional(),
  prices: Prices,
}).strict();

export const HelpingioModel = z.object({
  id: z.string().regex(/^[a-z0-9-]+\/[A-Za-z0-9.-]+$/),
  name: z.string().min(1),
  context_window: z.number().int().positive(),
  max_output_tokens: z.number().int().positive(),
  reasoning_efforts: z.array(z.enum(EFFORTS)).min(1),
  input_types: z.array(z.string().min(1)).min(1),
  structured_output: z.boolean(),
  available_until: z.string().datetime().optional(),
  pricing: z.object({
    unit: z.literal(PRICE_UNIT),
    entries: z.array(PriceEntry).min(1),
  }).passthrough(),
}).passthrough();

export const HelpingioResponse = z.object({
  models: z.array(HelpingioModel),
}).passthrough();

export type HelpingioModel = z.infer<typeof HelpingioModel>;
type PriceEntry = z.infer<typeof PriceEntry>;
type PriceSet = { input: number; output: number; read?: number; write5m?: number; write1h?: number };

/**
 * The public list states every value a file needs: prices (with long-prompt
 * tiers and dated changes), limits, reasoning efforts, input types and
 * structured output. Each file is written whole from it, keeping only what
 * differs from the lab file. A model the list drops is removed, so a list
 * shorter than MIN_LISTED_MODELS fails the sync instead of deleting files. A
 * model with no lab file yet is reported as missing instead of being written.
 */
export const helpingio = {
  id: "helpingio",
  name: "helping.io",
  modelsDir: "providers/helpingio/models",
  authoritativeHeaders: true,
  inheritPredecessorCapabilities: false,
  sourceID(model) {
    return model.id;
  },
  // translateModel skips a model only when its lab file is missing.
  missingModelID(model) {
    return model.id;
  },
  async fetchModels() {
    const response = await fetch(API_ENDPOINT, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      throw new Error(`helping.io model list request failed: ${response.status} ${response.statusText}`);
    }
    return response.json();
  },
  parseModels(raw) {
    const models = HelpingioResponse.parse(raw).models;
    if (models.length < MIN_LISTED_MODELS) {
      throw new Error(
        `helping.io listed ${models.length} models, below the ${MIN_LISTED_MODELS} needed to`
          + ` tell a dropped model from a truncated list`,
      );
    }
    return models;
  },
  translateModel(model, context) {
    const lab = readLab(model.id, context.catalogRoot ?? CATALOG_ROOT);
    return lab === undefined ? undefined : buildHelpingioModel(model, lab, new Date());
  },
} satisfies SyncProvider<HelpingioModel>;

type Lab = {
  base_model?: string;
  modalities?: { input?: string[]; output?: string[] };
  capabilities?: { reasoning?: { supported?: boolean } };
  limit?: { context?: number; output?: number };
};

function readLab(id: string, catalogRoot: string): Lab | undefined {
  const file = path.join(catalogRoot, "models", `${id}.toml`);
  if (!existsSync(file)) return undefined;
  const lab = Bun.TOML.parse(readFileSync(file, "utf8")) as Lab;
  if (lab.base_model !== undefined) {
    throw new Error(`models/${id}.toml names a base_model, so its limits are not its own`);
  }
  return lab;
}

export function buildHelpingioModel(model: HelpingioModel, lab: Lab, now: Date): SyncedV2Model {
  const id = model.id;
  const { base, tiers } = pricesInForce(model, now);
  const change = scheduledChange(model, now);
  const retires = model.available_until === undefined ? undefined : new Date(model.available_until);
  // A model is deprecated once it is no longer served. Before that day the date is a header note.
  const retired = retires !== undefined && retires <= now;

  const labReasons = lab.capabilities?.reasoning?.supported;
  if (typeof labReasons !== "boolean") {
    throw new Error(`models/${id}.toml states no capabilities.reasoning.supported`);
  }
  const efforts = model.reasoning_efforts;
  const ranks = efforts.map((effort) => EFFORTS.indexOf(effort));
  if (ranks.some((rank, index) => index > 0 && rank <= ranks[index - 1]!)) {
    throw new Error(`${id}: reasoning_efforts is not lowest first without repeats: ${efforts.join(", ")}`);
  }
  // "none" alone means the endpoint never runs the model with reasoning. A lab file that says the same needs
  // nothing; one that says the model reasons is overridden, so no client offers an effort that is refused.
  const reasoningOff = efforts.length === 1 && efforts[0] === "none";
  const reasoning = reasoningOff
    ? (labReasons ? { supported: false } : undefined)
    : { supported: true, effort: [...efforts] };

  const cached = base.read !== undefined || base.write5m !== undefined;
  const cache = !cached ? false : { implicit: base.write1h === undefined ? true : { ttl: ["5m", "1h"] } };

  const types = model.input_types;
  if (types[0] !== "text" || new Set(types).size !== types.length) {
    throw new Error(`${id}: input_types must start with text and list each type once: ${types.join(", ")}`);
  }
  const labInput = lab.modalities?.input;
  const sameInput = labInput !== undefined && labInput.length === types.length && labInput.every((type) => types.includes(type));
  const labOutput = lab.modalities?.output;
  if (!sameInput && (labOutput === undefined || labOutput.length === 0)) {
    throw new Error(`models/${id}.toml states no modalities.output`);
  }

  if (model.max_output_tokens > model.context_window) {
    throw new Error(`${id}: max_output_tokens is larger than context_window`);
  }
  const limit = {
    ...(lab.limit?.context === model.context_window ? {} : { context: model.context_window }),
    ...(lab.limit?.output === model.max_output_tokens ? {} : { output: model.max_output_tokens }),
  };

  const header = [
    `# Source: ${API_ENDPOINT}, our public model list: prices, limits, reasoning efforts,`,
    "# input types and structured output. Limits and input types are stated where they differ from the lab file.",
    `# Prices are list prices in US dollars per million tokens (${PRICE_SOURCE}).`,
    ...(cached ? ["# Cache: our API caches prompts itself, and a caller sends no cache markers."] : []),
    ...(reasoning === undefined ? [] : [
      reasoningOff
        ? "# Reasoning: off on this endpoint. GET /models lists none as this model's only reasoning effort, so a request never runs with thinking; by default any other effort is refused with a 400, and a thinking field or a reasoning budget always is."
        : "# Reasoning: reasoning_effort is the only reasoning control this endpoint takes, and it accepts exactly the efforts GET /models lists for this model; by default any other effort is refused with a 400, and a thinking field or a reasoning budget always is.",
    ]),
    "# Custom tools: refused, this endpoint takes function tools only, and a request that offers a custom (freeform) tool is a 400.",
    ...(change === undefined ? [] : [
      `# From ${change.date} every price is multiplied by ${change.factor}, as GET /models publishes.`,
    ]),
    ...(retires === undefined ? [] : [
      retired
        ? `# Deprecated: GET /models states it stopped being served on ${day(retires)}.`
        : `# Shutdown: GET /models states it stops being served on ${day(retires)}.`,
    ]),
  ];

  const overrides = (pick: (prices: PriceSet) => Record<string, unknown>) =>
    tiers.length === 0 ? {} : {
      overrides: tiers.map(([above, prices]) => ({ when: { context: { gt: above } }, ...pick(prices) })),
    };

  return {
    id,
    header: `${header.join("\n")}\n`,
    v2: {
      schema: 2,
      base_model: id,
      ...(retired ? { status: "deprecated" } : {}),
      ...(sameInput ? {} : { modalities: { input: [...types], output: [...labOutput!] } }),
      capabilities: {
        ...(reasoning === undefined ? {} : { reasoning }),
        structured_output: model.structured_output,
        cache,
      },
      ...(Object.keys(limit).length === 0 ? {} : { limit }),
      cost: {
        text: {
          input: { ...inputCost(base), ...overrides(inputCost) },
          output: { price: base.output, ...overrides((prices) => ({ price: prices.output })) },
        },
        ...(change === undefined ? {} : {
          multipliers: [{ when: { date: { gte: change.date } }, factor: change.factor }],
        }),
      },
    },
  };
}

function inputCost(prices: PriceSet) {
  const cache = {
    ...(prices.read === undefined ? {} : { read: prices.read }),
    ...(prices.write1h !== undefined
      ? { write: { "5m": prices.write5m, "1h": prices.write1h } }
      : prices.write5m !== undefined ? { write: prices.write5m } : {}),
  };
  return { price: prices.input, ...(Object.keys(cache).length === 0 ? {} : { cache }) };
}

function inForce(entry: PriceEntry, now: Date) {
  return (entry.effective_from === undefined || new Date(entry.effective_from) <= now)
    && (entry.effective_until === undefined || now < new Date(entry.effective_until));
}

function priceSet(id: string, entry: PriceEntry): PriceSet {
  const prices = entry.prices;
  if (prices.cache_write_1h !== undefined && prices.cache_write === undefined) {
    throw new Error(`${id}: a one-hour cache write price with no five-minute one`);
  }
  return {
    input: Number(prices.input),
    output: Number(prices.output),
    ...(prices.cache_read === undefined ? {} : { read: Number(prices.cache_read) }),
    ...(prices.cache_write === undefined ? {} : { write5m: Number(prices.cache_write) }),
    ...(prices.cache_write_1h === undefined ? {} : { write1h: Number(prices.cache_write_1h) }),
  };
}

/** The base prices and the long-prompt tiers in force now. */
function pricesInForce(model: HelpingioModel, now: Date) {
  const id = model.id;
  let base: PriceSet | undefined;
  const tiers = new Map<number, PriceSet>();
  for (const entry of model.pricing.entries) {
    if (!inForce(entry, now)) continue;
    const above = entry.conditions.prompt_tokens_above;
    if (above === undefined) {
      if (base !== undefined) throw new Error(`${id}: two base prices in force`);
      base = priceSet(id, entry);
    } else {
      if (tiers.has(above)) throw new Error(`${id}: two prices in force above ${above} prompt tokens`);
      tiers.set(above, priceSet(id, entry));
    }
  }
  if (base === undefined) throw new Error(`${id}: no base price in force`);
  const keys = Object.keys(base).sort().join();
  for (const [above, prices] of tiers) {
    if (Object.keys(prices).sort().join() !== keys) {
      throw new Error(`${id}: the price above ${above} prompt tokens names other prices than the base`);
    }
  }
  // A cached token billed at the full input price, with no write price, is no cache for a caller.
  const sets = [base, ...tiers.values()];
  const undiscounted = sets.every((prices) => prices.write5m === undefined && prices.read === prices.input);
  const plain = ({ read: _read, ...rest }: PriceSet): PriceSet => rest;
  return {
    base: undiscounted ? plain(base) : base,
    tiers: [...tiers].sort(([a], [b]) => a - b).map(([above, prices]) => [above, undiscounted ? plain(prices) : prices] as const),
  };
}

/**
 * The one dated price change the list schedules, written as a cost multiplier.
 * Every price in force must end when it starts and come back as the same price
 * times one factor; any other schedule is refused instead of being restated.
 */
function scheduledChange(model: HelpingioModel, now: Date) {
  const id = model.id;
  const entries = model.pricing.entries;
  const current = entries.filter((entry) => inForce(entry, now));
  const future = entries.filter((entry) => entry.effective_from !== undefined && new Date(entry.effective_from) > now);
  if (future.length === 0) return undefined;
  const starts = new Set(future.map((entry) => new Date(entry.effective_from!).toISOString()));
  if (starts.size !== 1) throw new Error(`${id}: more than one scheduled price change`);
  const start = [...starts][0]!;
  if (!start.endsWith("T00:00:00.000Z")) {
    throw new Error(`${id}: a scheduled price change that does not start at midnight UTC: ${start}`);
  }
  const factors = new Set<number>();
  for (const entry of current) {
    if (entry.effective_until === undefined || new Date(entry.effective_until).toISOString() !== start) {
      throw new Error(`${id}: a price in force now does not end when the scheduled one starts`);
    }
    const match = future.filter((later) => later.conditions.prompt_tokens_above === entry.conditions.prompt_tokens_above);
    if (match.length !== 1) throw new Error(`${id}: a scheduled price change that does not replace each price in force`);
    const before = priceSet(id, entry);
    const after = priceSet(id, match[0]!);
    if (Object.keys(before).sort().join() !== Object.keys(after).sort().join()) {
      throw new Error(`${id}: a scheduled price change that does not replace each price in force`);
    }
    for (const key of Object.keys(before) as Array<keyof PriceSet>) {
      if (before[key] === 0) throw new Error(`${id}: a scheduled change to a zero ${key} price has no factor`);
      factors.add(round(after[key]! / before[key]!));
    }
  }
  if (future.length !== current.length || factors.size !== 1) {
    throw new Error(`${id}: a scheduled price change that is not one factor across every price`);
  }
  return { date: start.slice(0, 10), factor: [...factors][0]! };
}

function day(date: Date) {
  return date.toISOString().slice(0, 10);
}

function round(value: number) {
  return Math.round(value * 1_000_000) / 1_000_000;
}
