import { z } from "zod";

import type { ExistingModel, SyncedFullModel, SyncedModel, SyncProvider } from "../index.js";
import { MissingReasoningOptionsError } from "../missing-reasoning-options.js";
import { resolveHuggingFaceBaseModel } from "./huggingface.js";
import { factorBaseModel, modelMetadata, rawLabModel } from "./openrouter.js";
import { labMimeInput } from "./trustedrouter.js";

// The public model list: no key needed, and the same list an API key sees.
// Prices are USD per 1M tokens as decimal strings.
const API_ENDPOINT = "https://inference.coralbricks.ai/v1/models";
// The website's catalog, served by a different system. A model absent from the
// list deletes its file, so the run only proceeds when both name the same
// models: a truncated 200 from either one fails before any write. It also states
// what a new file needs and the list's format has no room for: the released model
// each one is (`baseModel`) and its reasoning controls (`reasoning`).
const CATALOG_ENDPOINT = "https://www.coralbricks.ai/api/public/models";
const PREFIX = "coralbricks/";

const EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

const Price = z.string().regex(/^\d+(\.\d+)?$/);

// What each listed lifecycle status is here. A new model with any other status (or none) is
// not created; "retired" never gets that far (isServed).
const STATUSES = new Map<string | undefined, "beta" | "deprecated" | undefined>([
  ["active", undefined],
  ["beta", "beta"],
  ["preview", "beta"],
  ["deprecated", "deprecated"],
]);

export const CoralBricksModel = z.object({
  id: z.string().startsWith(PREFIX),
  type: z.string(),
  context_length: z.number().int().positive(),
  max_output_tokens: z.number().int().positive(),
  pricing: z.object({
    currency: z.literal("USD"),
    unit: z.literal("per_1m_tokens"),
    input: Price,
    output: Price,
    cached_input: Price.optional(),
    // The surcharge for writing a token to the cache, on top of the input price
    // ("0.00" when writes bill at the input rate). Not the full write price.
    cache_write: Price.optional(),
  }).passthrough(),
  lifecycle: z.object({
    status: z.string(),
  }).passthrough().optional(),
  // Read only to create a file, and checked then (NewModel).
  name: z.unknown().optional(),
  input_modalities: z.unknown().optional(),
  capabilities: z.unknown().optional(),
}).passthrough();

export const CoralBricksResponse = z.object({
  data: z.array(CoralBricksModel).min(1),
}).passthrough().superRefine((response, ctx) => {
  const ids = response.data.map((model) => model.id);
  if (new Set(ids).size !== ids.length) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "CoralBricks model list has duplicate IDs" });
  }
});

/** What the website catalog adds to a list row. Checked per model, and only to create a file (NewModel). */
export interface CoralBricksCatalogFacts {
  baseModel?: unknown;
  reasoning?: unknown;
}

export type CoralBricksModel = z.infer<typeof CoralBricksModel> & {
  catalog?: CoralBricksCatalogFacts;
  /** Another listed chat model has the same name, so neither name says which one it is. */
  sharedName?: boolean;
};

// What a file is created from. A row that lacks any of it, or states it in another
// shape, goes to the missing-model path; it never fails the run or gets a guess.
const NewModel = z.object({
  name: z.string().min(1),
  input_modalities: z.array(z.string()).refine((kinds) => kinds.includes("text")),
  capabilities: z.object({
    tools: z.boolean(),
    structured_output: z.boolean(),
    reasoning: z.boolean(),
    prompt_caching: z.boolean(),
  }).passthrough(),
  // The released model this one is, as a Hugging Face `org/name`. Every tier of a
  // model names the same one; a fine-tune names the model it was tuned from.
  baseModel: z.string().min(1),
}).passthrough();

// CoralBricks' statement of what Chat Completions does with reasoning.
const HostReasoning = z.object({
  // The distinct `reasoning_effort` levels, without the off value.
  supported_efforts: z.array(z.enum(EFFORTS)).min(1),
  // No request field turns reasoning off.
  mandatory: z.boolean(),
  // The request fragment that turns it off; null when mandatory.
  disable: z.object({ reasoning_effort: z.literal("none") }).strict().nullable(),
  // The response field the reasoning text comes back in, accepted back on the next turn.
  reasoning_field: z.enum(["reasoning_content", "reasoning_details"]),
  // The level a request without `reasoning_effort` gets, "none" included. Extra: a value that is
  // not one of the model's levels leaves the default out, not the model.
  default_effort: z.unknown().optional(),
}).passthrough().refine((reasoning) => reasoning.mandatory === (reasoning.disable === null));

// The website catalog also lists models that are not chat models (text-to-speech,
// for example), which /v1/models leaves out. Every row names its kind, so only the
// chat rows are compared; a row without one fails here rather than being guessed.
export const CoralBricksCatalog = z.object({
  models: z.array(z.object({
    slug: z.string().min(1),
    type: z.string().min(1),
    baseModel: z.unknown().optional(),
    reasoning: z.unknown().optional(),
  }).passthrough()).min(1),
}).passthrough();

/**
 * The list's models, each with what the website catalog adds to it, after checking
 * that the catalog names exactly the same chat models.
 */
export function crossChecked(raw: unknown): CoralBricksModel[] {
  const { list, catalog } = z.object({ list: z.unknown(), catalog: z.unknown() }).parse(raw);
  const models = CoralBricksResponse.parse(list).data;
  const listed = new Set(models.filter((model) => model.type === "chat").map(localID));
  const published = new Map(
    CoralBricksCatalog.parse(catalog).models.filter((model) => model.type === "chat").map((model) => [model.slug, model]),
  );
  const onlyListed = [...listed].filter((id) => !published.has(id));
  const onlyPublished = [...published.keys()].filter((id) => !listed.has(id));
  if (onlyListed.length > 0 || onlyPublished.length > 0) {
    throw new Error(
      `CoralBricks sources disagree (only in /v1/models: ${onlyListed.join(", ") || "none"}; ` +
        `only in the website catalog: ${onlyPublished.join(", ") || "none"}); refusing to sync`,
    );
  }
  const names = new Map<string, number>();
  for (const model of models) {
    if (model.type !== "chat" || typeof model.name !== "string") continue;
    names.set(nameKey(model.name), (names.get(nameKey(model.name)) ?? 0) + 1);
  }
  return models.map((model) => {
    const row = published.get(localID(model));
    if (row === undefined) return model;
    return {
      ...model,
      catalog: { baseModel: row.baseModel, reasoning: row.reasoning },
      sharedName: typeof model.name === "string" && names.get(nameKey(model.name))! > 1,
    };
  });
}

export const coralbricks = {
  id: "coralbricks",
  name: "CoralBricks",
  modelsDir: "providers/coralbricks/models",
  // The list is the full public catalog, so a model it drops (or marks retired)
  // is no longer served and its file goes. crossChecked() guards against a
  // truncated response deleting files.
  deleteMissing: true,
  sourceID(model) {
    return isServed(model) ? localID(model) : undefined;
  },
  // A served model without a file that createCoralBricksModel could not write.
  missingModelID(model) {
    return isServed(model) ? localID(model) : undefined;
  },
  skippedNotice(ids) {
    if (ids.length === 0) return [];
    return [
      `${ids.length} CoralBricks models were not created because the catalog does not describe them fully, lists them at $0 or under an unknown status, or their base model has no lab file yet.`,
      `Skipped remote IDs: ${ids.map((id) => `\`${id}\``).join(", ")}`,
    ];
  },
  async fetchModels() {
    const [list, catalog] = await Promise.all([fetchCoralBricksModels(), fetchJSON(CATALOG_ENDPOINT)]);
    return { list, catalog };
  },
  parseModels(raw) {
    return crossChecked(raw);
  },
  translateModel(model, context) {
    if (!isServed(model)) return undefined;
    const id = localID(model);
    const existing = context.existing(id);
    if (existing === undefined) return createCoralBricksModel(model);
    // A $0 row is a placeholder, so nothing in it replaces what the file has.
    if (!isPriced(model)) {
      return {
        id,
        model: context.authored(id) as SyncedModel,
        notices: [`Kept \`${id}\` as written: CoralBricks lists it at $${model.pricing.input} input and $${model.pricing.output} output.`],
      };
    }
    return { id, model: buildCoralBricksModel(model, existing) };
  },
} satisfies SyncProvider<CoralBricksModel>;

export async function fetchCoralBricksModels(fetcher: typeof fetch = fetch) {
  return CoralBricksResponse.parse(await fetchJSON(API_ENDPOINT, fetcher));
}

async function fetchJSON(url: string, fetcher: typeof fetch = fetch) {
  const response = await fetcher(url);
  if (!response.ok) {
    throw new Error(`CoralBricks request to ${url} failed: ${response.status} ${response.statusText}`);
  }
  return response.json();
}

/**
 * The reasoning controls the catalog states, or undefined when it states none or in
 * another shape. The levels are listed without the off value: `none` joins them when
 * it turns reasoning off, and stays out on a model that always reasons.
 */
export function coralBricksReasoning(raw: unknown) {
  const parsed = HostReasoning.safeParse(raw);
  if (!parsed.success) return undefined;
  const { mandatory, reasoning_field: field, supported_efforts: listed, default_effort: listedDefault } = parsed.data;
  const levels = EFFORTS.filter((effort) => listed.includes(effort));
  const values = mandatory ? levels : ["none" as const, ...levels];
  const defaultEffort = values.find((value) => value === listedDefault);
  return {
    options: [{ type: "effort" as const, values }],
    defaultEffort,
    field,
    header: `# Effort: reasoning_effort = ${values.join("|")}${defaultEffort === undefined ? "" : ` (default ${defaultEffort})`}${mandatory ? "; always on, no request field turns reasoning off" : "; none turns reasoning off"}.\n`
      + `# Reasoning comes back in ${field} and is taken back between turns.\n`,
  };
}

/**
 * The file for a model that has none, from what CoralBricks states about it: a
 * base_model overlay with the list's prices, limits, input kinds and capabilities, and
 * the catalog's reasoning controls. Undefined when a fact is missing, the price is $0, the
 * status is not one we know, the released model has no lab file yet or the name is not its
 * own, which opens a missing-model issue. After that the file is like any other: only
 * prices, limits and status follow the list.
 */
export function createCoralBricksModel(model: CoralBricksModel) {
  if (!isPriced(model) || !STATUSES.has(model.lifecycle?.status)) return undefined;

  const id = localID(model);
  const parsed = NewModel.safeParse({ ...model, baseModel: model.catalog?.baseModel });
  if (!parsed.success) return undefined;
  const { name, input_modalities: kinds, capabilities, baseModel: repo } = parsed.data;

  const baseModel = resolveHuggingFaceBaseModel(repo);
  const lab = baseModel === undefined ? undefined : rawLabModel(baseModel);
  if (baseModel === undefined || lab === undefined || typeof lab.name !== "string") return undefined;
  if ((lab.type ?? "chat") !== "chat") return undefined;

  // Every file needs a name of its own. The lab's name alone is only for the lab model's own ID: on
  // a tier it would list two models under one name.
  const ownName = tierName(name, lab.name);
  if (model.sharedName === true || (ownName === undefined && id !== baseModel.split("/").at(-1))) return undefined;

  const controls = capabilities.reasoning ? coralBricksReasoning(model.catalog?.reasoning) : undefined;
  if (controls === undefined && (capabilities.reasoning || modelMetadata(baseModel).reasoning === true)) {
    throw new MissingReasoningOptionsError(id, "CoralBricks' catalog does not state this model's reasoning controls; research and author them");
  }

  // The kinds as the lab's exact MIME types; undefined when the model takes all the lab lists. A
  // shorter list is stated twice, as the v1 kinds here and as the v2 types in v2Set.
  const modalities = lab.modalities as { input: string[]; output: string[] };
  const input = labMimeInput(kinds, modalities.input) as string[] | undefined;
  const cached = capabilities.prompt_caching;
  return {
    id,
    model: buildCoralBricksModel(model, {
      base_model: baseModel,
      name: ownName,
      description: /\babliterated\b/i.test(name)
        ? `Abliterated variant of ${lab.name} with refusal behavior removed`
        : undefined,
      reasoning: capabilities.reasoning,
      reasoning_options: controls?.options,
      interleaved: controls === undefined ? undefined : { field: controls.field },
      tool_call: capabilities.tools,
      structured_output: capabilities.structured_output,
      ...(input === undefined ? {} : {
        attachment: input.some((kind) => kind !== "text"),
        modalities: { input: [...new Set(input.map(mimeKind))], output: ["text"] },
      }),
    } as ExistingModel),
    header: `# Created by bun models:sync coralbricks from ${API_ENDPOINT} (prices, limits, input kinds,\n`
      + `# capabilities) and ${CATALOG_ENDPOINT} (base model ${repo}, reasoning controls).\n`
      + "# Cache write is the total written-token price (input rate plus any surcharge).\n"
      + (controls?.header ?? "")
      + (cached ? "# Cache: implicit; prompt prefixes are cached automatically.\n" : ""),
    v2Set: {
      ...(input === undefined ? {} : { modalities: { input, output: modalities.output } }),
      ...(cached ? { "capabilities.cache": { implicit: true } } : {}),
      ...(controls?.defaultEffort === undefined ? {} : {
        "capabilities.reasoning.default": { type: "effort", value: controls.defaultEffort },
      }),
      // A model the catalog keeps out of v1 is kept out on this host too.
      ...(lab.v2_only === true ? { v2_only: true } : {}),
    },
    // Stated as off, so a new file does not take them from our previous model in the family.
    unsupported: [
      ...(cached ? [] : ["capabilities.cache"]),
      ...(capabilities.structured_output ? [] : ["capabilities.structured_output"]),
    ],
  };
}

function mimeKind(mime: string) {
  return mime === "application/pdf" ? "pdf" : mime.split("/")[0]!;
}

/** A name without case, spaces or hyphens: "Qwen4 35B A3B" and "Qwen4 35B-A3B" are the same name. */
function nameKey(value: string) {
  return value.toLowerCase().replace(/[^a-z0-9.]/g, "");
}

/**
 * The host's name in the lab's spelling: "Qwen4 35B A3B Value" is "Qwen4 35B-A3B Value".
 * Undefined, so inherited, when it is the lab's name alone.
 */
export function tierName(name: string, labName: string) {
  const words = name.split(" ");
  const end = words.findIndex((_, index) => nameKey(words.slice(0, index + 1).join("")) === nameKey(labName));
  if (end === -1) return name;
  const tier = words.slice(end + 1).join(" ");
  return tier === "" ? undefined : `${labName} ${tier}`;
}

// The list states prices, context, output limit and lifecycle; reasoning
// controls, modalities, API tables and everything else in an existing file are
// kept.
export function buildCoralBricksModel(model: CoralBricksModel, existing: ExistingModel): SyncedModel {
  const { base_model: baseModel, base_model_omit: baseModelOmit, ...current } = existing;
  const input = perMillion(model.pricing.input);
  // A model that does not cache is still listed with "0.00" cache prices; they are not free cache reads.
  const { cached_input: cachedInput, cache_write: cacheWrite } = statesNoCaching(model)
    ? { cached_input: undefined, cache_write: undefined }
    : model.pricing;
  const cost = {
    ...existing.cost,
    input,
    output: perMillion(model.pricing.output),
    cache_read: cachedInput === undefined ? undefined : perMillion(cachedInput),
    // models.dev's cache write is the full price of a written token, so it is the
    // input price plus the list's surcharge.
    // A row with no cache pricing at all publishes no cache prices.
    cache_write: cachedInput === undefined && cacheWrite === undefined
      ? undefined
      : round(input + perMillion(cacheWrite ?? "0")),
  };
  const limit = { ...existing.limit, context: model.context_length, output: model.max_output_tokens };
  // "active" clears a beta or deprecated mark; only a status we don't know keeps the file's.
  const listed = model.lifecycle?.status;
  const status = STATUSES.has(listed) ? STATUSES.get(listed) : existing.status;
  const values = { ...current, cost, limit, status } as SyncedFullModel;

  return baseModel === undefined
    ? values
    : factorBaseModel(baseModel, values, limit, baseModelOmit);
}

function localID(model: CoralBricksModel) {
  return model.id.slice(PREFIX.length);
}

// Chat models still accepting requests. A retired model answers 404, so it is
// treated as absent and its file is removed.
function isServed(model: CoralBricksModel) {
  return model.type === "chat" && model.lifecycle?.status !== "retired";
}

function statesNoCaching(model: CoralBricksModel) {
  const capabilities = model.capabilities as { prompt_caching?: unknown } | null | undefined;
  return capabilities?.prompt_caching === false;
}

// A model is never free here, so $0 is a price that has not been filled in. Cache reads can be $0.
function isPriced(model: CoralBricksModel) {
  return Number(model.pricing.input) > 0 && Number(model.pricing.output) > 0;
}

function perMillion(value: string) {
  return round(Number(value));
}

function round(value: number) {
  return Math.round(value * 1e6) / 1e6;
}
