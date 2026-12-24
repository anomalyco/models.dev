import { z } from "zod";

import { MissingReasoningOptionsError } from "../missing-reasoning-options.js";
import type { SyncProvider } from "../index.js";
import { factorBaseModel, modelMetadata } from "./openrouter.js";

// Both endpoints are public. /v1/models is the served list with each model's context. /api/pricing
// holds the prices (as ratios), each model's groups, tags and modalities.
// https://unorouter.com/models
const CATALOG_ENDPOINT = "https://api.unorouter.com/v1/models";
const PRICING_ENDPOINT = "https://api.unorouter.com/api/pricing";

// A ratio of 1 is USD 2 per million tokens, before the ratio of the group a request runs on.
const RATIO_USD = 2;
// A host context within this fraction of the lab's is the same window rounded (1,000,000 for
// 1,048,576) and is inherited rather than written.
const ROUNDING = 0.05;

const CatalogModel = z.object({
  id: z.string().min(1),
  context_length: z.number().int().positive().nullish(),
}).passthrough();

export const CatalogResponse = z.object({
  data: z.array(CatalogModel).min(20, "UnoRouter returned a truncated catalog"),
}).passthrough().refine(
  (response) => new Set(response.data.map((model) => model.id)).size === response.data.length,
  "UnoRouter returned duplicate model IDs",
);

const Metadata = z.object({
  inputModalities: z.array(z.string()).min(1),
  outputModalities: z.array(z.string()).min(1),
}).passthrough();

const PricingModel = z.object({
  model_name: z.string().min(1),
  // 0 bills per token, 1 per request (image and video generators).
  quota_type: z.number().int(),
  model_ratio: z.number().nonnegative(),
  completion_ratio: z.number().nonnegative(),
  cache_ratio: z.number().nonnegative().nullish(),
  create_cache_ratio: z.number().nonnegative().nullish(),
  enable_groups: z.array(z.string()).nullish(),
  tags: z.string(),
  metadata: z.string().nullish(),
  online: z.boolean(),
}).passthrough();

export const PricingResponse = z.object({
  data: z.array(PricingModel).min(20, "UnoRouter returned a truncated pricing list"),
  group_ratio: z.record(z.number().nonnegative()),
}).passthrough().refine(
  (response) => new Set(response.data.map((model) => model.model_name)).size === response.data.length,
  "UnoRouter returned duplicate pricing rows",
);

type PricingModel = z.infer<typeof PricingModel>;
export type UnoRouterModel = PricingModel & {
  context_length?: number | null;
  /** The lowest ratio among the model's groups, undefined when none has a price. */
  groupRatio: number | undefined;
  tagList: string[];
  input: string[];
  output: string[];
};

/**
 * Researched reasoning controls in a file: a toggle, effort or budget, `supported = false` for a host
 * that strips reasoning, or a leading "# Always on:" note on a bare `supported = true`.
 */
function hasResearchedReasoning(v2: Record<string, unknown> | undefined, header: string | undefined) {
  const reasoning = (v2?.capabilities as { reasoning?: Record<string, unknown> } | undefined)?.reasoning;
  if (reasoning === undefined) return false;
  if (reasoning.supported === false || ["toggle", "effort", "budget"].some((key) => key in reasoning)) return true;
  return /^# Always on:/m.test(header ?? "");
}

/**
 * Every row with a cache read price is metered without any cache control from the client, so it
 * caches implicitly. A file's own cache kinds are kept while it does. Once the row quotes no cache
 * price, the sync's own `{ implicit = true }` goes with it.
 */
function cacheKind(caches: boolean) {
  const implicitOnly = (value: unknown) =>
    value !== null && typeof value === "object" && Object.keys(value).length === 1 && (value as { implicit?: unknown }).implicit === true;
  return (current: unknown) => {
    if (caches) return current !== null && typeof current === "object" ? current : { implicit: true };
    return implicitOnly(current) ? undefined : current;
  };
}

/**
 * A served per-token row's modalities decide whether it syncs, so a row without readable ones fails the
 * run before any write rather than dropping a live model's file. Other rows are never synced.
 */
function metadata(model: PricingModel) {
  if (model.quota_type !== 0) return { inputModalities: [], outputModalities: [] };
  try {
    return Metadata.parse(JSON.parse(model.metadata ?? ""));
  } catch (error) {
    throw new Error(`UnoRouter returned unreadable metadata for ${model.model_name}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** A served chat model billed per token: text in, text out only. */
export function isChatModel(model: UnoRouterModel) {
  return model.online
    && model.quota_type === 0
    && model.output.length === 1
    && model.output[0] === "text"
    && model.input.includes("text");
}

// Group ratios move often by small amounts, so prices are kept to 3 significant digits.
const round = (value: number) => Number(value.toPrecision(3));

/** A request on the default routing starts at the cheapest group, so its ratio sets the price customers pay. */
function cheapestRatio(groups: string[] | null | undefined, ratios: Record<string, number>) {
  const priced = (groups ?? []).map((group) => ratios[group] ?? 0).filter((ratio) => ratio > 0);
  return priced.length === 0 ? undefined : Math.min(...priced);
}

/** A host context noticeably below the lab's; one equal to the lab's up to rounding is inherited. */
function smallerLimit(host: number | null | undefined, lab: unknown) {
  if (host == null || typeof lab !== "number") return undefined;
  return host < lab * (1 - ROUNDING) ? host : undefined;
}

/** Both public endpoints, unauthenticated. */
export async function fetchUnoRouterModels(fetcher: typeof fetch = fetch) {
  const get = async (url: string) => {
    const response = await fetcher(url, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`UnoRouter request failed: ${url} ${response.status} ${response.statusText}`);
    return response.json() as Promise<unknown>;
  };
  const [catalog, pricing] = await Promise.all([get(CATALOG_ENDPOINT), get(PRICING_ENDPOINT)]);
  return { catalog, pricing };
}

export const unorouter = {
  id: "unorouter",
  name: "UnoRouter",
  modelsDir: "providers/unorouter/models",
  // The host doesn't publish per-model reasoning controls, so new files are written by hand. Served models
  // without a file are listed in the notices and open no issues.
  skipCreates: true,
  trackMissingModels: false,
  // The live lists can drop a served model for a few minutes, so a file missing from them is kept and
  // reported rather than removed.
  deleteMissing: false,
  fetchModels: () => fetchUnoRouterModels(),
  parseModels(raw) {
    const { catalog, pricing } = raw as { catalog: unknown; pricing: unknown };
    const served = new Map(CatalogResponse.parse(catalog).data.map((model) => [model.id, model]));
    const prices = PricingResponse.parse(pricing);
    return prices.data
      // Offline rows aren't served. Free rows ($0, `:free`) are out of scope and get no files. Both go before
      // their metadata is read, so a malformed one can't stop the run.
      .filter((model) => served.has(model.model_name) && model.online && model.model_ratio > 0 && !model.model_name.endsWith(":free"))
      .map((model) => {
        const meta = metadata(model);
        return {
          ...model,
          context_length: served.get(model.model_name)!.context_length,
          groupRatio: cheapestRatio(model.enable_groups, prices.group_ratio),
          tagList: model.tags.split(",").map((tag) => tag.trim()).filter(Boolean),
          input: meta.inputModalities,
          output: meta.outputModalities,
        };
      });
  },
  sourceID(model) {
    // Out-of-scope rows, rows without a priced group (sourceNotices lists them) and `or-` routes (to another host's copy of a model) are not reported.
    return !isChatModel(model) || model.groupRatio === undefined || model.model_name.startsWith("or-") ? undefined : model.model_name;
  },
  sourceNotices(models) {
    const unpriced = models.filter((model) => isChatModel(model) && model.groupRatio === undefined).map((model) => model.model_name);
    return unpriced.length === 0 ? [] : [`UnoRouter models without a priced group, files left as authored: ${unpriced.join(", ")}`];
  },
  skippedNotice(ids) {
    return ids.length === 0 ? [] : [`UnoRouter models without a file (add by hand with researched controls): ${ids.join(", ")}`];
  },
  missingNotice(paths) {
    return paths.length === 0 ? [] : [`Kept, though absent from UnoRouter's lists or out of scope: ${paths.join(", ")}`];
  },
  translateModel(model, context) {
    const id = model.model_name;
    if (!isChatModel(model) || model.groupRatio === undefined || id.startsWith("or-")) return undefined;
    const existing = context.authored(id);
    const baseModel = existing?.base_model;
    if (existing === undefined || baseModel === undefined) return undefined;
    const lab = modelMetadata(baseModel) as { type?: string; reasoning?: boolean; limit?: { context?: number } };
    if ((lab.type ?? "chat") !== "chat") return undefined;
    // A bare `supported = true` without an "# Always on:" note is left as is and waits for researched controls.
    if (lab.reasoning === true && !hasResearchedReasoning(context.v2?.(id), context.header?.(id))) {
      throw new MissingReasoningOptionsError(id, "UnoRouter's catalog doesn't state this model's reasoning controls, research and author them");
    }

    const input = model.model_ratio * RATIO_USD * model.groupRatio;
    const cacheRead = model.cache_ratio == null ? undefined : round(input * model.cache_ratio);
    const cacheWrite = model.create_cache_ratio == null ? undefined : round(input * model.create_cache_ratio);
    const contextLimit = smallerLimit(model.context_length, lab.limit?.context);
    // Output caps stay as authored: the host lists the lab's own cap.
    const outputLimit = existing.limit?.output;
    const limit = contextLimit === undefined && outputLimit === undefined
      ? undefined
      : { context: contextLimit, output: outputLimit };
    // The host tags retired models "Deprecated" while they still serve.
    const deprecated = model.tagList.includes("Deprecated");
    const built = factorBaseModel(baseModel, {
      name: existing.name,
      family: existing.family,
      // An authored `supported = false` (a host that strips reasoning) stays, rather than the lab's value.
      reasoning: existing.reasoning,
      status: deprecated ? "deprecated" : existing.status === "deprecated" ? undefined : existing.status,
      cost: {
        input: round(input),
        output: round(input * model.completion_ratio),
        // A cache ratio of 0 means none is quoted.
        cache_read: cacheRead || undefined,
        cache_write: cacheWrite || undefined,
      },
      ...(limit === undefined ? {} : { limit }),
    }, contextLimit === undefined ? undefined : { context: contextLimit });

    const v2Set: Record<string, unknown> = { "capabilities.cache": cacheKind(Boolean(cacheRead || cacheWrite)) };
    // Input formats are curated. A file's modalities override is kept verbatim.
    const modalities = context.v2?.(id)?.modalities;
    if (modalities !== undefined) {
      (built as { modalities?: unknown }).modalities = context.existing(id)?.modalities;
      v2Set.modalities = modalities;
    }
    return { id, model: built, v2Set };
  },
} satisfies SyncProvider<UnoRouterModel>;
