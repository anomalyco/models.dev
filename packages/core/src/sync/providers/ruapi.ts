import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";

import { MissingReasoningOptionsError } from "../missing-reasoning-options.js";
import type { SyncProvider, SyncedV2Model } from "../index.js";
import { perTokenToPerMillion } from "./inceptron.js";
import { rawLabModel, resolveModelMetadataBaseModel } from "./openrouter.js";

// RuAPI's public catalog: the text models on sale with their standard prices (USD per token, context tiers as
// `pricing.overrides`, "strictly greater than"), the reasoning controls of its Chat Completions endpoint, the APIs each
// model is served on, and the IDs RuAPI has retired. https://www.ruapi.ai/pricing shows the same standard prices.
const API_ENDPOINT = "https://www.ruapi.ai/api/catalog/models";
const ROOT = path.join(import.meta.dir, "..", "..", "..", "..", "..");

const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
const APIS = ["chat-completions", "messages"];
// Claude is served over the native Anthropic Messages API, as in this provider's existing Claude files.
const MESSAGES_API = {
  base_url: "https://www.ruapi.ai/v1",
  sdk: { aisdk: "@ai-sdk/anthropic", opencodeai: "@opencode/ai/providers/anthropic-compatible" },
};
// Price updates merge automatically, so these checks stand between a broken catalog and the published files:
// - a catalog generated more than MAX_AGE_MS ago is refused (RuAPI serves a stale copy for at most six hours);
// - a model whose input or output price (context tiers included) is outside OFFICIAL_BAND times the same price on the
//   lab's own API, or whose cache price is outside CACHE_BAND times the lab's, is not synced (an existing file keeps its
//   prices and the run reports a failed model; a new model is not created);
// - a catalog that changes the price structure (a tier, threshold or cache price appearing or disappearing) of more than
//   MAX_REPRICED existing models (or of more than half of them), or moves any of their prices by more than MAX_CHANGE,
//   fails the run, unless those models are all one lab's, only moved prices and still sit within the bands of that
//   lab's own prices (a lab repricing its line). Anything else that size is synced once by hand with
//   RUAPI_SYNC_ALLOW_REPRICE=1.
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_REPRICED = 10;
const MAX_CHANGE = 0.1;
// Bands around the lab's own list price; cache prices vary more across hosts, so their band is wider.
const OFFICIAL_BAND = [0.8, 1.6] as const;
const CACHE_BAND = [0.5, 3] as const;
// A model the lab retires within this window is not added.
const RETIRING_SOON_MS = 60 * 24 * 60 * 60 * 1000;
// Overridable in tests: the clock, and reads of repository files (lab files and RuAPI's own files change with their
// own syncs). Paths are relative to the repository root.
export const clock = { now: () => Date.now() };
export const files = {
  text(relative: string): string | undefined {
    const file = path.join(ROOT, relative);
    return existsSync(file) ? readFileSync(file, "utf8") : undefined;
  },
  toml(relative: string): Record<string, any> | undefined {
    const text = files.text(relative);
    return text === undefined ? undefined : Bun.TOML.parse(text) as Record<string, any>;
  },
  list(relative: string): string[] {
    const dir = path.join(ROOT, relative);
    return existsSync(dir) ? readdirSync(dir) : [];
  },
};

const PerTokenPrice = z.string().regex(/^(0|[1-9]\d*)(?:\.\d+)?$/).refine((value) => /[1-9]/.test(value), "a price of 0");
const Prices = {
  prompt: PerTokenPrice,
  completion: PerTokenPrice,
  input_cache_read: PerTokenPrice.optional(),
  // 5-minute cache write; listed only when it costs more than input.
  input_cache_write: PerTokenPrice.optional(),
  input_cache_write_1h: PerTokenPrice.optional(),
};

const CatalogModel = z.object({
  id: z.string().min(1),
  // The lab model, when the ID alone doesn't resolve to it.
  lab_model: z.string().regex(/^[a-z0-9-]+\/[^/]+$/).optional(),
  // Unknown API names are ignored, so a new one in the catalog doesn't fail the sync.
  apis: z.array(z.string()).transform((apis) => apis.filter((api) => APIS.includes(api))).pipe(z.array(z.string()).min(1)),
  pricing: z.object({
    ...Prices,
    overrides: z.array(z.object({ min_prompt_tokens: z.number().int().positive(), ...Prices }).passthrough()).optional(),
  }).passthrough(),
  // RuAPI's statement of what its Chat Completions endpoint does with reasoning (see HostReasoning). Checked per
  // model, so one malformed object only skips that model.
  reasoning: z.unknown().optional(),
  deprecation_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
}).passthrough();

export const CatalogResponse = z.object({
  object: z.literal("list"),
  generated_at: z.string().datetime({ offset: true }),
  price_tier: z.literal("standard"),
  data: z.array(CatalogModel).min(20, "RuAPI returned a truncated catalog"),
  retired: z.array(z.string().min(1)),
}).passthrough().refine(
  (response) => new Set(response.data.map((model) => model.id)).size === response.data.length,
  "RuAPI returned duplicate model IDs",
);

/** OrcaRouter's per-model `reasoning` object. */
const HostReasoning = z.object({
  // No request field turns thinking off.
  mandatory: z.boolean(),
  // reasoning_effort values that change something; "none" turns thinking off.
  supported_efforts: z.array(z.enum(EFFORTS)).nullish(),
  // The request field that turns thinking on and off when "none" doesn't (e.g. `thinking.type`).
  toggle_field: z.string().min(1).nullish(),
  // The response field Chat Completions returns reasoning text in.
  reasoning_field: z.enum(["reasoning_content", "reasoning_details"]).nullish(),
  // One sentence on why the controls are what they are, written to the file's header.
  note: z.string().min(1).max(300).nullish(),
}).passthrough();

type CatalogModel = z.infer<typeof CatalogModel>;
export type RuAPIModel = CatalogModel & { retired: string[] };
type Doc = Record<string, any>;

const perMillion = (value: string | undefined) => (value === undefined ? undefined : perTokenToPerMillion(value));
const isRecord = (value: unknown): value is Doc => typeof value === "object" && value !== null && !Array.isArray(value);
function clean<T extends Doc>(value: T) {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined
    && !(isRecord(item) && Object.keys(item).length === 0))) as T;
}

/** A sentence as header comment lines of at most 118 characters. */
function comment(text: string) {
  const lines: string[] = [];
  let line = "#";
  for (const word of text.replace(/\s+/g, " ").trim().split(" ")) {
    if (line.length > 1 && line.length + 1 + word.length > 118) {
      lines.push(line);
      line = "#";
    }
    line += ` ${word}`;
  }
  return `${[...lines, line].join("\n")}\n`;
}

export function ruapiBaseModel(model: Pick<CatalogModel, "id" | "lab_model">) {
  if (model.lab_model !== undefined) return rawLabModel(model.lab_model) === undefined ? undefined : model.lab_model;
  return resolveModelMetadataBaseModel(model.id);
}

/**
 * v2 cost: the standard input, cache and output prices, and a context override per tier. The 5-minute and 1-hour
 * cache writes are keyed by TTL on the Messages API, where callers pick the TTL; elsewhere the write is a plain price.
 */
export function ruapiCost(model: CatalogModel, keep?: Doc, messagesFile = false) {
  const messages = messagesFile || model.apis.includes("messages");
  const cache = (prices: Partial<Record<keyof typeof Prices, string>>) => {
    const write5m = perMillion(prices.input_cache_write);
    const write1h = perMillion(prices.input_cache_write_1h);
    return clean({
      read: perMillion(prices.input_cache_read),
      write: messages && write5m !== undefined && write1h !== undefined ? { "5m": write5m, "1h": write1h } : write5m,
    });
  };
  const overrides = [...(model.pricing.overrides ?? [])].sort((a, b) => a.min_prompt_tokens - b.min_prompt_tokens);
  const keptText = isRecord(keep?.text) ? keep.text : {};
  const keptOutput = isRecord(keptText.output) ? keptText.output : {};
  const output = perMillion(model.pricing.completion)!;
  return clean({
    ...keep,
    text: clean({
      ...keptText,
      input: clean({
        price: perMillion(model.pricing.prompt)!,
        cache: cache(model.pricing),
        overrides: overrides.length === 0 ? undefined : overrides.map((tier) => clean({
          when: { context: { gt: tier.min_prompt_tokens } },
          price: perMillion(tier.prompt)!,
          cache: cache(tier),
        })),
      }),
      output: clean({
        price: output,
        // Reasoning tokens are billed at the output rate; files that state it keep stating it.
        reasoning: keptOutput.reasoning === undefined ? undefined : output,
        overrides: overrides.length === 0 ? undefined : overrides.map((tier) => ({
          when: { context: { gt: tier.min_prompt_tokens } },
          price: perMillion(tier.completion)!,
        })),
      }),
    }),
  });
}

/**
 * RuAPI's `reasoning` object as v2 controls and header lines, or undefined when it leaves the controls open: a model
 * that can be turned off without saying how, or an always-on one without its effort levels (no levels in the catalog
 * means "not confirmed on every route", not "no caller control").
 */
export function ruapiReasoning(raw: unknown) {
  const parsed = HostReasoning.safeParse(raw);
  if (!parsed.success) return undefined;
  const reasoning = parsed.data;
  const efforts = [...new Set(reasoning.supported_efforts ?? [])].sort((a, b) => EFFORTS.indexOf(a) - EFFORTS.indexOf(b));
  const levels = efforts.length > 0 ? `# Effort: reasoning_effort = ${efforts.join("|")}\n` : "";
  const source = `# Reasoning controls: ${API_ENDPOINT} (reasoning).\n`
    + (reasoning.note == null ? "" : comment(reasoning.note));
  const field = reasoning.reasoning_field ?? undefined;
  if (reasoning.mandatory) {
    if (efforts.length === 0 || efforts.includes("none") || reasoning.toggle_field != null) return undefined;
    return {
      controls: { supported: true, effort: efforts },
      header: `${source}${levels}# Always on: no request field turns thinking off.\n`,
      field,
    };
  }
  if (efforts.includes("none")) return { controls: { supported: true, effort: efforts }, header: source + levels, field };
  if (reasoning.toggle_field == null) return undefined;
  return {
    controls: clean({ supported: true, toggle: true, effort: efforts.length > 0 ? efforts : undefined }),
    header: `${source}# Toggle: ${reasoning.toggle_field}\n${levels}`,
    field,
  };
}

/** Anthropic's own reasoning controls and toggle wire path for a Claude model, which RuAPI forwards unchanged. */
export function anthropicControls(base: string) {
  const text = files.text(`providers/anthropic/models/${base.split("/")[1]}.toml`);
  if (text === undefined) return undefined;
  const reasoning = (Bun.TOML.parse(text) as Doc).capabilities?.reasoning;
  if (!isRecord(reasoning) || reasoning.supported !== true) return undefined;
  const toggle = text.split("\n").find((line) => line.startsWith("# Toggle: thinking.type"));
  // A toggle whose wire values Anthropic's file doesn't state is not guessed.
  if (reasoning.toggle === true && toggle === undefined) return undefined;
  return {
    controls: structuredClone(reasoning),
    header: (reasoning.toggle === true ? `${toggle!.replace(/\. Models API.*$/, "")}\n` : "")
      + (Array.isArray(reasoning.effort) ? `# Effort: output_config.effort = ${reasoning.effort.join("|")}\n` : ""),
  };
}

/** The lab's own API file for a base model (providers/<lab>/models/<model>.toml), parsed, when there is one. */
function labAPIFile(base: string) {
  const [lab, id] = base.split("/");
  const relative = `providers/${lab}/models/${id}.toml`;
  const doc = files.toml(relative);
  return doc === undefined ? undefined : { path: relative, doc };
}

/** Whether the lab has deprecated the model on its own API (its file's status), with the file's path as the source. */
export function labDeprecation(base: string) {
  const file = labAPIFile(base);
  return file?.doc.status === "deprecated" ? file.path : undefined;
}

/** The deprecation line of a file's header. */
function deprecationHeader(model: CatalogModel, base: string) {
  const source = labDeprecation(base);
  if (model.deprecation_date === undefined && source === undefined) return undefined;
  const when = model.deprecation_date === undefined ? "the lab has deprecated this model" : `the lab retires this model on ${model.deprecation_date}`;
  return `# Deprecated: ${when}${source === undefined ? "" : ` (${source})`}.\n`;
}

// What RuAPI does to a Claude request on the Messages API, for the header of a Claude file.
export const CLAUDE_HEADER = comment("Served over the native Anthropic Messages API (POST https://www.ruapi.ai/v1/messages). "
  + "RuAPI adjusts settings Anthropic would reject for this model (the thinking form, sampling parameters) and may drop "
  + "service_tier, speed and inference_geo. cache_control markers (ttl included) are kept; RuAPI may add 5-minute ones "
  + "(to a request with none, or after the last one when that is far from the end), billed as cache writes: "
  + "https://docs.ruapi.ai/en/claude-auto-cache");

/** The file of a model new on RuAPI. */
function newModel(model: CatalogModel, base: string, lab: Doc): SyncedV2Model {
  const claude = model.apis.includes("messages") && base.startsWith("anthropic/");
  const capabilities: Doc = {};
  const doc: Doc = { schema: 2, base_model: base };
  if (lab.v2_only === true) doc.v2_only = true;
  let header = `# Generated by bun models:sync ruapi from ${API_ENDPOINT}: the standard rate on\n`
    + "# https://www.ruapi.ai/pricing (the page rounds for display), USD per 1M tokens.\n";
  const deprecated = deprecationHeader(model, base);
  if (deprecated !== undefined) {
    doc.status = "deprecated";
    header += deprecated;
  }
  const reasons = isRecord(lab.capabilities?.reasoning) && lab.capabilities.reasoning.supported === true;

  if (claude) {
    header += CLAUDE_HEADER;
    if (reasons) {
      const anthropic = anthropicControls(base);
      if (anthropic === undefined) {
        throw new MissingReasoningOptionsError(model.id, "Anthropic's file for this model has no reasoning controls to copy");
      }
      capabilities.reasoning = anthropic.controls;
      header += `# Reasoning controls as on Anthropic's API (providers/anthropic/models/${base.split("/")[1]}.toml).\n${anthropic.header}`;
    }
    capabilities.cache = { explicit: { ttl: ["5m", "1h"] } };
    capabilities.structured_output = true;
    doc.api = { messages: structuredClone(MESSAGES_API) };
  } else {
    const compatibility: Doc = {};
    header += "# OpenAI-compatible POST https://www.ruapi.ai/v1/chat/completions"
      + (model.pricing.input_cache_read === undefined ? ".\n" : "; prompt caching is automatic.\n");
    if (reasons) {
      const controls = ruapiReasoning(model.reasoning);
      if (controls === undefined) {
        throw new MissingReasoningOptionsError(model.id, "RuAPI's catalog doesn't state this model's reasoning controls yet");
      }
      capabilities.reasoning = controls.controls;
      header += controls.header;
      if (controls.field !== undefined) compatibility.reasoning_field = controls.field;
    }
    // The output-limit field the lab's own API takes (e.g. Zhipu's max_tokens), which RuAPI forwards unchanged.
    const labFile = labAPIFile(base);
    const maxTokensField = labFile?.doc.api?.["chat-completions"]?.compatibility?.max_tokens_field;
    if (typeof maxTokensField === "string") {
      compatibility.max_tokens_field = maxTokensField;
      header += comment(`max_tokens_field: ${maxTokensField}, as on the lab's own API (${labFile!.path}); RuAPI forwards it unchanged.`);
    }
    if (Object.keys(compatibility).length > 0) doc.api = { "chat-completions": { compatibility } };
    if (model.pricing.input_cache_read !== undefined) capabilities.cache = { implicit: true };
    if (model.pricing.input_cache_write !== undefined) {
      header += "# Cache writes are billed at the listed write price only when the upstream response reports cache-write\n"
        + "# tokens; otherwise only reads are discounted.\n";
    }
    if (base.startsWith("openai/")) {
      // response_format is forwarded unchanged to OpenAI, as on this provider's other GPT files.
      capabilities.structured_output = true;
      header += "# Tools: function tools. Custom (freeform) tools are left out: RuAPI may send Chat Completions requests on to\n"
        + "# OpenAI's Responses API, and that conversion doesn't reshape Chat-style custom tools.\n";
    }
  }
  if (Object.keys(capabilities).length > 0) doc.capabilities = capabilities;
  doc.cost = ruapiCost(model);
  // Keys in the order the provider's hand-authored files use.
  const ordered = clean({
    schema: doc.schema, v2_only: doc.v2_only, base_model: doc.base_model, status: doc.status,
    capabilities: doc.capabilities, api: doc.api, cost: doc.cost,
  });
  return { id: model.id, v2: ordered, header };
}

/** A context override's key: the token count it starts above (`gte N` is above N - 1); other conditions as JSON. */
function contextKey(when: unknown) {
  const context = isRecord(when) && Object.keys(when).length === 1 && isRecord(when.context) ? when.context : undefined;
  if (context !== undefined && Object.keys(context).length === 1) {
    if (typeof context.gt === "number") return String(context.gt);
    if (typeof context.gte === "number") return String(context.gte - 1);
  }
  return JSON.stringify(when);
}

/** Every price in a v2 cost table, keyed by where it sits (context overrides by their threshold). */
export function costPrices(cost: unknown) {
  const prices = new Map<string, number>();
  const put = (key: string, value: unknown) => {
    if (typeof value === "number") prices.set(key, value);
    else if (isRecord(value)) for (const [ttl, price] of Object.entries(value)) put(`${key}.${ttl}`, price);
  };
  const side = (name: string, table: unknown) => {
    if (!isRecord(table)) return;
    const band = (prefix: string, entry: Doc) => {
      put(`${prefix}.price`, entry.price);
      if (isRecord(entry.cache)) {
        put(`${prefix}.cache.read`, entry.cache.read);
        put(`${prefix}.cache.write`, entry.cache.write);
      }
    };
    band(name, table);
    for (const override of Array.isArray(table.overrides) ? table.overrides : []) {
      if (isRecord(override)) band(`${name}>${contextKey(override.when)}`, override);
    }
  };
  const text = isRecord(cost) && isRecord(cost.text) ? cost.text : {};
  side("input", text.input);
  side("output", text.output);
  return prices;
}

/**
 * Existing files whose price structure the catalog changes (a price key appearing or disappearing) or any of whose
 * prices it moves by more than MAX_CHANGE, and how many may change at once (`limit`): MAX_REPRICED, or half the
 * existing files when there are fewer. More fails the run unless every one is a plain move within OFFICIAL_BAND of the
 * lab (see parseModels): the catalog is more likely broken than that much of the price list changed at once.
 */
export function repriced(models: CatalogModel[], current: (id: string) => Doc | undefined = readCurrent) {
  const moved: { id: string; structural: boolean; base?: string; messages: boolean; model: CatalogModel }[] = [];
  let existing = 0;
  for (const model of models) {
    const file = current(model.id);
    if (file === undefined) continue;
    existing++;
    const messages = isRecord(file.api) && isRecord(file.api.messages);
    const before = costPrices(file.cost);
    const after = costPrices(ruapiCost(model, undefined, messages));
    const structural = before.size !== after.size || [...before.keys()].some((key) => !after.has(key));
    const changed = structural || [...before].some(([key, price]) => {
      const next = after.get(key)!;
      return price > 0 ? Math.abs(next - price) / price > MAX_CHANGE : next !== price;
    });
    if (changed) {
      moved.push({ id: model.id, structural, base: typeof file.base_model === "string" ? file.base_model : undefined, messages, model });
    }
  }
  return Object.assign(moved, { limit: Math.min(MAX_REPRICED, Math.floor(existing / 2)) });
}

function readCurrent(id: string) {
  return files.toml(`providers/ruapi/models/${id}.toml`);
}

/**
 * The lab's own API cost table for a base model: providers/<lab>/models/<model>.toml when it lists prices; when that file
 * doesn't, the lab provider's live files that name this base model (DeepSeek's API IDs differ from its dated model IDs),
 * if they agree. A list price that changes with the time of day or week (DeepSeek's peak hours) is no single price to
 * compare with: undefined.
 */
export function officialCost(base: string) {
  const timed = (cost: Doc) => (Array.isArray(cost.multipliers) ? cost.multipliers : [])
    .some((entry: unknown) => /"(utc_days|utc_hours|holiday)"/.test(JSON.stringify(isRecord(entry) ? entry.when : null)));
  const priced = (doc: Doc | undefined) => {
    const text = isRecord(doc?.cost) && isRecord(doc.cost.text) ? doc.cost.text : undefined;
    return typeof text?.input?.price === "number" && typeof text?.output?.price === "number" ? doc!.cost as Doc : undefined;
  };
  const own = priced(labAPIFile(base)?.doc);
  if (own !== undefined) return timed(own) ? undefined : own;
  const lab = base.split("/")[0]!;
  const costs = files.list(`providers/${lab}/models`).filter((name) => name.endsWith(".toml")).sort()
    .map((name) => files.toml(`providers/${lab}/models/${name}`))
    .filter((doc) => doc?.base_model === base && doc.status !== "deprecated")
    .map((doc) => priced(doc))
    .filter((cost) => cost !== undefined);
  if (costs.length === 0 || costs.some((cost) => timed(cost))) return undefined;
  const first = JSON.stringify([...costPrices(costs[0])]);
  return costs.every((cost) => JSON.stringify([...costPrices(cost)]) === first) ? costs[0] : undefined;
}

/**
 * Every price of the model that the lab's own API also lists (same key: input, output, cache read, cache write per
 * TTL, context tiers by threshold) outside OFFICIAL_BAND (CACHE_BAND for cache prices) times the lab's price.
 * Undefined when the lab lists none.
 */
export function officialMismatches(model: CatalogModel, base: string, messagesFile = false) {
  const lab = officialCost(base);
  if (lab === undefined) return undefined;
  const official = costPrices(lab);
  // The lab's price at the same place: a context tier one token apart (`gt N` here, `gte N` there) is the same tier, and
  // a plain cache write compares with the lab's shortest-TTL write.
  const match = (key: string) => {
    if (official.has(key)) return official.get(key);
    const tier = /^(\w+)>(\d+)(\..*)$/.exec(key);
    if (tier !== null) {
      for (const near of [Number(tier[2]) - 1, Number(tier[2]) + 1]) {
        const value = official.get(`${tier[1]}>${near}${tier[3]}`);
        if (value !== undefined) return value;
      }
    }
    if (key.endsWith(".cache.write")) {
      for (const [other, value] of official) if (other.startsWith(`${key}.`)) return value;
    }
    return undefined;
  };
  const out: string[] = [];
  for (const [key, ours] of costPrices(ruapiCost(model, undefined, messagesFile))) {
    const theirs = match(key);
    if (theirs === undefined || !(theirs > 0)) continue;
    const ratio = ours / theirs;
    const band = key.includes(".cache.") ? CACHE_BAND : OFFICIAL_BAND;
    if (ratio < band[0] || ratio > band[1]) out.push(`${key} ${ours} is ${ratio.toFixed(2)}x`);
  }
  return out;
}

/** Throws when any of the model's prices is implausibly far from the same price on the lab's own API. */
export function checkAgainstOfficial(model: CatalogModel, base: string, messagesFile = false) {
  const mismatches = officialMismatches(model, base, messagesFile);
  if (mismatches !== undefined && mismatches.length > 0) {
    throw new Error(`${model.id}: ${mismatches.join(", ")} ${base}'s own API price; not syncing it`);
  }
}

export const ruapi = {
  id: "ruapi",
  name: "RuAPI",
  modelsDir: "providers/ruapi/models",
  // A model absent from the catalog (say, briefly unavailable) keeps its file; only IDs RuAPI lists as
  // retired are removed.
  deleteMissing: false,
  retiredIDs(models) {
    return models[0]?.retired ?? [];
  },
  // Models waiting for a lab file or stated reasoning controls are listed in the notices; no issues are opened.
  trackMissingModels: false,
  // Every capability a new file states comes from the catalog or the lab's own API file, not from a predecessor.
  inheritPredecessorCapabilities: false,
  fetchModels: () => fetchRuAPIModels(),
  parseModels(raw) {
    const response = CatalogResponse.parse(raw);
    if (clock.now() - Date.parse(response.generated_at) > MAX_AGE_MS) {
      throw new Error(`RuAPI catalog is stale (generated ${response.generated_at}); not syncing`);
    }
    const moved = repriced(response.data);
    // A lab repricing its line moves only its own models' prices, without changing their structure, and they stay near
    // the lab's own prices.
    const labs = new Set(moved.map((entry) => entry.base?.split("/")[0]));
    const explained = labs.size === 1 && moved.every((entry) => !entry.structural && entry.base !== undefined
      && officialMismatches(entry.model, entry.base, entry.messages)?.length === 0);
    if (moved.length > moved.limit && !explained && process.env.RUAPI_SYNC_ALLOW_REPRICE !== "1") {
      throw new Error(`RuAPI catalog changes the prices of ${moved.length} models at once (structure, or by more than `
        + `${MAX_CHANGE * 100}%); not syncing (a deliberate repricing is synced once by hand with `
        + `RUAPI_SYNC_ALLOW_REPRICE=1): ${moved.map((entry) => entry.id).join(", ")}`);
    }
    return response.data.map((model) => ({ ...model, retired: response.retired }));
  },
  sourceID(model) {
    return model.id;
  },
  skippedNotice(ids) {
    return ids.length === 0 ? [] : [`RuAPI models not created (no lab file to base on, a preview ID, retiring within 60 days, `
      + `or priced far from the lab's own API): ${ids.join(", ")}`];
  },
  missingNotice(paths) {
    return paths.length === 0 ? [] : [`Kept, though absent from RuAPI's catalog: ${paths.join(", ")}`];
  },
  translateModel(model, context) {
    const current = context.v2?.(model.id);
    if (current !== undefined) {
      // An existing file keeps everything but its prices and, once the lab deprecates the model (the catalog's
      // retirement date or the lab's own file), its status.
      const messagesFile = isRecord(current.api) && isRecord(current.api.messages);
      const base = typeof current.base_model === "string" ? current.base_model : undefined;
      const doc = structuredClone(current);
      const cost = ruapiCost(model, isRecord(current.cost) ? current.cost : undefined, messagesFile);
      // New prices implausibly far from the lab's own are not synced: the file keeps its prices and the PR says why.
      // Unchanged prices aren't checked, so a lab repricing first doesn't hold up the rest of the sync.
      const changed = JSON.stringify([...costPrices(cost)].sort()) !== JSON.stringify([...costPrices(current.cost)].sort());
      const mismatches = changed && base !== undefined ? officialMismatches(model, base, messagesFile) ?? [] : [];
      if (mismatches.length === 0) doc.cost = cost;
      if (model.deprecation_date !== undefined || (base !== undefined && labDeprecation(base) !== undefined)) {
        doc.status = "deprecated";
      }
      return mismatches.length === 0 ? { id: model.id, v2: doc } : {
        id: model.id,
        v2: doc,
        notices: [`RuAPI price of ${model.id} not synced: ${mismatches.join(", ")} ${base}'s own API price`],
      };
    }
    // Preview IDs are not created, as for OrcaRouter (#15001), nor models the lab retires within RETIRING_SOON_MS.
    if (model.id.endsWith("-preview")) return undefined;
    if (model.deprecation_date !== undefined && Date.parse(model.deprecation_date) - clock.now() < RETIRING_SOON_MS) {
      return undefined;
    }
    const base = ruapiBaseModel(model);
    const lab = base === undefined ? undefined : rawLabModel(base);
    if (base === undefined || lab === undefined) return undefined;
    // Image, video and decision models are out of this sync's scope.
    if (((lab.type as string | undefined) ?? "chat") !== "chat") return undefined;
    const created = newModel(model, base, lab);
    // A new model priced implausibly far from the lab's own API is left for a person to look at.
    const mismatches = officialMismatches(model, base, model.apis.includes("messages") && base.startsWith("anthropic/"));
    if (mismatches !== undefined && mismatches.length > 0) {
      console.warn(`Not creating ${model.id}: ${mismatches.join(", ")} ${base}'s own API price`);
      return undefined;
    }
    return created;
  },
} satisfies SyncProvider<RuAPIModel>;

/** The public catalog, unauthenticated. */
export async function fetchRuAPIModels(fetcher: typeof fetch = fetch) {
  const response = await fetcher(API_ENDPOINT, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`RuAPI catalog request failed: ${response.status} ${response.statusText}`);
  return response.json() as Promise<unknown>;
}
