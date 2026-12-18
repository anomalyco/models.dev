import { z } from "zod";

import type { ExistingModel, SyncProvider, SyncedFullModel, SyncedModel } from "../index.js";
import { MissingReasoningOptionsError } from "../missing-reasoning-options.js";
import { weightsIndex, weightsMatch } from "../weights.js";
import { factorBaseModel, modelMetadata, resolveCanonicalBaseModel, resolveModelMetadataBaseModel } from "./openrouter.js";

// Public DeepInfra deploy catalog. Richer than the OpenAI-compatible
// `/v1/openai/models` endpoint: it exposes capability tags (tools,
// structured-output, multimodal, input-audio/video, reasoning), token pricing,
// the served context window, and deprecation state.
const API_ENDPOINT = "https://api.deepinfra.com/models/list?type=text-generation";

export const DeepInfraModel = z.object({
  model_name: z.string().min(1),
  type: z.string(),
  tags: z.array(z.string()).nullish(),
  pricing: z.object({
    type: z.string().nullish(),
    cents_per_input_token: z.number().nullish(),
    cents_per_output_token: z.number().nullish(),
    // Cache rates are multipliers applied to the input price, not absolute prices.
    rate_per_input_token_cached: z.number().nullish(),
    rate_per_input_token_cache_write: z.number().nullish(),
    // Prompt cache retention (`prompt_cache_options.ttl`): write rate per TTL,
    // as a multiplier on the input price, and the block size cached prefixes
    // are rounded down to.
    rate_per_explicit_cache_write_token: z.record(z.number()).nullish(),
    explicit_cache_granularity_tokens: z.number().int().positive().nullish(),
    // `service_tier` request field: price multipliers for the priority and flex tiers.
    rate_per_service_tier_priority: z.number().nullish(),
    rate_per_service_tier_flex: z.number().nullish(),
    // Free-text breakdown of context-based pricing tiers, when the model has them.
    full: z.string().nullish(),
    // A promotion as a fraction off every price above (0.25 = 25% off), and when it ends.
    discount: z.number().nullish(),
    discount_ends_at: z.union([z.number(), z.string()]).nullish(),
  }).passthrough().nullish(),
  // DeepInfra's `max_tokens` is the served context window, not a completion cap.
  max_tokens: z.number().int().positive().nullish(),
  // null when active; a unix timestamp (possibly in the future) when scheduled.
  deprecated: z.union([z.number(), z.string(), z.boolean()]).nullish(),
  // The model requests are forwarded to once the deprecation date passes.
  replaced_by: z.string().nullish(),
  private: z.number().nullish(),
}).passthrough();

export const DeepInfraResponse = z.array(DeepInfraModel);

export type DeepInfraModel = z.infer<typeof DeepInfraModel>;

// DeepInfra resells some proprietary models via passthrough. We exclude those
// closed-weight families from this provider's catalog (open Google `gemma-*`
// models are kept — only `gemini-*` is dropped).
const EXCLUDED_PATTERNS = [/^anthropic\//, /^google\/gemini/];

function isExcluded(modelName: string) {
  return EXCLUDED_PATTERNS.some((pattern) => pattern.test(modelName));
}

export const deepinfra = {
  id: "deepinfra",
  name: "Deep Infra",
  modelsDir: "providers/deepinfra/models",
  // DeepInfra rotates served models frequently; never delete local TOMLs
  // automatically — surface them for manual lifecycle review instead.
  deleteMissing: false,
  // Deprecated and scheduled models are skipped on purpose, so only real gaps are reported.
  sourceID(model) {
    return isDeprecated(model) || isScheduled(model) ? undefined : model.model_name;
  },
  sourceNotices(models) {
    return models.filter((model) => isScheduled(model)).map((model) => {
      const date = new Date(deprecationTime(model)!).toISOString().slice(0, 10);
      const replacement = model.replaced_by ? ` (replaced by \`${model.replaced_by}\`)` : "";
      return `Deep Infra schedules \`${model.model_name}\` for deprecation on ${date}${replacement}; it's marked deprecated once that date passes.`;
    });
  },
  skippedNotice(ids) {
    if (ids.length === 0) return [];
    return [
      `${ids.length} Deep Infra models were not created:`,
      ...ids.map((id) => `\`${id}\`: ${skipReasons.get(id) ?? "skipped"}`),
    ];
  },
  missingNotice(all) {
    // Hand-maintained files for catalog models the sync doesn't manage (image,
    // speech, decision models, excluded passthroughs) aren't missing.
    const paths = all.filter((item) => !unmanagedIDs.has(item.replace(/\.toml$/, "")));
    if (paths.length === 0) return [];
    return [
      `${paths.length} local Deep Infra models were absent from the live API and were retained for manual lifecycle review.`,
      `Retained local paths: ${paths.map((item) => `\`${item}\``).join(", ")}`,
    ];
  },
  async fetchModels() {
    return fetchDeepInfraModels(process.env.DEEPINFRA_API_KEY);
  },
  parseModels(raw) {
    const models = DeepInfraResponse.parse(raw);
    const managed = models.filter((model) =>
      (model.type === "text-generation" || model.type === "embeddings")
      && !model.private
      && !isExcluded(model.model_name),
    );
    unmanagedIDs.clear();
    // A private row isn't public, so a local file for it still counts as missing.
    for (const model of models) {
      if (!managed.includes(model) && !model.private) unmanagedIDs.add(model.model_name);
    }
    return managed;
  },
  translateModel(model, context) {
    const id = model.model_name;
    // Embedding models are hand-authored v2 files: keep them as written, and
    // report models without a file as skipped instead of retained-but-missing.
    if (model.type === "embeddings") {
      const v2 = context.v2?.(id);
      if (v2 === undefined) return isDeprecated(model) ? undefined : skip(id, "no hand-authored embedding file");
      const { status, ...rest } = v2;
      if (isDeprecated(model)) return { id, v2: { ...rest, status: "deprecated" } };
      return { id, v2: status === "deprecated" ? rest : v2 };
    }
    const existing = context.existing(id);
    const baseModel = existing === undefined
      ? resolveDeepInfraBaseModel(id)
      : existing.base_model;

    const inputCost = perMillion(model.pricing?.cents_per_input_token);
    const outputCost = perMillion(model.pricing?.cents_per_output_token);

    // Don't introduce brand-new entries for models that are already deprecated
    // or scheduled to be; existing entries are kept and marked on the date.
    if (existing === undefined && (isDeprecated(model) || isScheduled(model))) return undefined;
    // A brand-new model we can neither inherit nor price has nothing to author.
    if (existing === undefined && baseModel === undefined) {
      return skip(id, "no `models/` lab file matches this ID; add one, or a full provider TOML");
    }
    if (
      existing === undefined
      && (inputCost === undefined || outputCost === undefined)
    ) return skip(id, "the catalog lists no token price");

    // The catalog has no reasoning_effort levels. A new reasoning model takes the
    // controls of the same model already served here under another ID (a
    // `-Turbo` or `-Ultra` deployment); otherwise they need researching first.
    let peer: { id: string; reasoning_options: NonNullable<ExistingModel["reasoning_options"]> } | undefined;
    if (existing === undefined && deepInfraReasons(model, baseModel)) {
      peer = reasoningPeer(id, baseModel, context.existing);
      if (peer === undefined) {
        throw new MissingReasoningOptionsError(id, "Deep Infra lists no reasoning controls and no peer on this host has them; author them before creating this model");
      }
    }

    const built = buildDeepInfraModel(
      model,
      existing ?? (peer === undefined ? undefined : { reasoning_options: peer.reasoning_options }),
      baseModel,
      context.authored(id),
    );
    return {
      id,
      model: built,
      header: peer === undefined ? undefined : peerHeader(peer),
      v2Set: deepInfraV2Set(model, built.cost, context.v2?.(id)),
    };
  },
} satisfies SyncProvider<DeepInfraModel>;

// v2 data the catalog states that v1 fields can't carry: service tiers and
// their price multipliers, prompt caching, and the per-TTL write prices of
// prompt cache retention. A path is only set when the catalog has a value or
// the file already has one to clear, so models without them stay untouched.
export function deepInfraV2Set(
  model: DeepInfraModel,
  cost: { input?: number; cache_read?: number; tiers?: unknown[] } | undefined,
  current: Record<string, unknown> | undefined,
) {
  const pricing = model.pricing;
  const tiers = (
    [
      ["priority", pricing?.rate_per_service_tier_priority],
      ["flex", pricing?.rate_per_service_tier_flex],
    ] as const
  ).filter((entry): entry is readonly ["priority" | "flex", number] => typeof entry[1] === "number" && entry[1] > 0);

  const retention = Object.entries(pricing?.rate_per_explicit_cache_write_token ?? {})
    .filter(([ttl, rate]) => /^\d+(ms|s|m|h|d)$/.test(ttl) && Number.isFinite(rate) && rate >= 0);
  if (retention.length > 0 && (cost?.tiers?.length ?? 0) > 0) {
    // Retention write prices are a multiple of the input price; with context
    // tiers they would differ per tier, which the catalog doesn't spell out.
    console.warn(`Deep Infra: ${model.model_name} has context tiers and cache retention; retention prices not written`);
  }
  const retentionPrices = retention.length > 0 && cost?.input !== undefined && (cost.tiers?.length ?? 0) === 0
    ? Object.fromEntries(retention.map(([ttl, rate]) => [ttl, round(cost.input! * rate)]))
    : undefined;

  const cached = cost?.cache_read !== undefined;
  const cache = cached
    ? {
        implicit: true,
        ...(retention.length > 0
          ? {
              explicit: {
                ttl: retention.map(([ttl]) => ttl),
                ...(pricing?.explicit_cache_granularity_tokens == null
                  ? {}
                  : { min_tokens: pricing.explicit_cache_granularity_tokens }),
              },
            }
          : {}),
      }
    : undefined;

  const values: Record<string, unknown> = {
    "capabilities.cache": cache,
    "capabilities.prompt_cache_key": cached ? true : undefined,
    "capabilities.service_tier": tiers.length > 0
      ? tiers.map(([tier]) => tier).sort()
      : undefined,
  };
  if (cost !== undefined) {
    values["cost.multipliers"] = tiers.length > 0
      ? tiers.map(([tier, factor]) => ({ when: { service_tier: { equals: tier } }, factor }))
      : undefined;
  }
  if (cached) {
    values["cost.text.input.cache.explicit"] = retentionPrices === undefined ? undefined : { write: retentionPrices };
  }

  const set = Object.fromEntries(
    Object.entries(values).filter(([path, value]) => value !== undefined || valueAt(current, path) !== undefined),
  );
  // With only retention prices, v1's cache_write is the first of them; the patch would otherwise also write it as a
  // separate plain write price.
  if (cached && retentionPrices !== undefined && pricing?.rate_per_input_token_cache_write == null) {
    set["cost.text.input.cache.write"] = undefined;
  }
  return Object.keys(set).length > 0 ? set : undefined;
}

function valueAt(doc: Record<string, unknown> | undefined, path: string) {
  return path.split(".").reduce<unknown>(
    (node, part) => (node !== null && typeof node === "object" ? (node as Record<string, unknown>)[part] : undefined),
    doc,
  );
}

export async function fetchDeepInfraModels(
  key: string | undefined,
  fetcher: typeof fetch = fetch,
) {
  const response = await fetcher(API_ENDPOINT, {
    headers: key === undefined ? undefined : { Authorization: `Bearer ${key}` },
  });
  if (!response.ok) {
    throw new Error(`Deep Infra models request failed: ${response.status} ${response.statusText}`);
  }
  return DeepInfraResponse.parse(await response.json());
}

function deepInfraReasons(model: DeepInfraModel, baseModel: string | undefined) {
  const tags = new Set(model.tags ?? []);
  if (tags.has("non-reasoning")) return false;
  if (tags.has("reasoning") || tags.has("can-disable-reasoning")) return true;
  return baseModel !== undefined && modelMetadata(baseModel).reasoning === true;
}

// Numeric values are unix (seconds) timestamps, past or scheduled. Deep Infra
// serves a model until its deprecation date and forwards requests to its
// replacement afterwards (https://docs.deepinfra.com/models.md#model-deprecation),
// so a scheduled date only counts once it has passed.
function deprecationTime(model: DeepInfraModel) {
  const deprecated = model.deprecated;
  if (typeof deprecated === "number") return deprecated * 1000;
  if (typeof deprecated !== "string" || deprecated.trim() === "") return undefined;
  const seconds = Number(deprecated);
  const time = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(deprecated);
  return Number.isNaN(time) ? undefined : time;
}

export function isDeprecated(model: DeepInfraModel, now = Date.now()) {
  const deprecated = model.deprecated;
  if (deprecated === undefined || deprecated === null || deprecated === false) {
    return false;
  }
  const time = deprecationTime(model);
  return time === undefined ? Boolean(deprecated) : time <= now;
}

function isScheduled(model: DeepInfraModel, now = Date.now()) {
  const time = deprecationTime(model);
  return time !== undefined && time > now;
}

const skipReasons = new Map<string, string>();

// Catalog models parseModels leaves out, so their local files count as listed.
const unmanagedIDs = new Set<string>();

function skip(id: string, reason: string) {
  skipReasons.set(id, reason);
  console.warn(`Deep Infra: skipped ${id}: ${reason}`);
  return undefined;
}

// The same lab model served under the plain ID, when this one is a speed or
// quantization variant of it.
function reasoningPeer(
  id: string,
  baseModel: string | undefined,
  existing: (id: string) => ExistingModel | undefined,
) {
  const peerID = id.replace(/-(turbo|ultra)$/i, "");
  if (peerID === id || baseModel === undefined) return undefined;
  const peer = existing(peerID);
  if (peer?.base_model !== baseModel || peer.reasoning_options === undefined || peer.reasoning_options.length === 0) {
    return undefined;
  }
  return { id: peerID, reasoning_options: peer.reasoning_options };
}

function peerHeader(peer: { id: string; reasoning_options: NonNullable<ExistingModel["reasoning_options"]> }) {
  const lines = [`# Reasoning controls copied from ${peer.id}, the same model on Deep Infra.`];
  for (const option of peer.reasoning_options) {
    if (option.type === "toggle") {
      lines.push(`# Toggle: reasoning.enabled = true|false (reasoning_effort = "none" also disables); https://docs.deepinfra.com/chat/reasoning`);
    }
    if (option.type === "effort") {
      lines.push(`# Effort: reasoning_effort = ${option.values.join("|")}; https://docs.deepinfra.com/chat/reasoning`);
    }
  }
  return lines.join("\n");
}

// DeepInfra prices in cents per token; the catalog uses USD per million tokens.
// cents/token * 1e6 tokens / 100 cents-per-dollar = cents/token * 10_000.
function perMillion(centsPerToken: number | null | undefined) {
  if (centsPerToken === undefined || centsPerToken === null) return undefined;
  if (!Number.isFinite(centsPerToken) || centsPerToken < 0) return undefined;
  return round(centsPerToken * 10_000);
}

function round(value: number) {
  return Math.round(value * 1_000_000) / 1_000_000;
}

// DeepInfra's API exposes cache pricing via `rate_per_input_token_cached`
// (a multiplier on the input price). When that rate is null the model has no
// cache pricing, so the (possibly stale) curated value is cleared.
function cacheCost(inputCost: number, rate: number | null | undefined) {
  return rate == null ? undefined : round(inputCost * rate);
}

function firstRetentionRate(model: DeepInfraModel) {
  return Object.entries(model.pricing?.rate_per_explicit_cache_write_token ?? {})
    .find(([ttl, rate]) => /^\d+(ms|s|m|h|d)$/.test(ttl) && Number.isFinite(rate) && rate >= 0)?.[1];
}

// The catalog lists regular prices next to a discount. A discount with no end
// date is the price people pay, so it's recorded; a dated promotion isn't.
function discountFactor(model: DeepInfraModel) {
  const discount = model.pricing?.discount;
  if (discount == null || !(discount > 0 && discount < 1) || model.pricing?.discount_ends_at != null) return 1;
  return 1 - discount;
}

function buildCost(
  model: DeepInfraModel,
  existing: ExistingModel | undefined,
): SyncedFullModel["cost"] | undefined {
  const factor = discountFactor(model);
  const listInput = perMillion(model.pricing?.cents_per_input_token);
  const listOutput = perMillion(model.pricing?.cents_per_output_token);
  const inputCost = listInput === undefined ? undefined : round(listInput * factor);
  const outputCost = listOutput === undefined ? undefined : round(listOutput * factor);
  // No usable API price — leave the curated cost untouched.
  if (inputCost === undefined || outputCost === undefined) return existing?.cost;

  const cacheWriteRate = model.pricing?.rate_per_input_token_cache_write;
  const tiered = parseTieredPricing(model.pricing?.full);

  if (tiered !== undefined) {
    const base = tiered.base;
    return {
      input: round(base.input * factor),
      output: round(base.output * factor),
      reasoning: existing?.cost?.reasoning,
      cache_read: base.cache_read === undefined ? undefined : round(base.cache_read * factor),
      cache_write: cacheWriteRate == null ? undefined : round(base.input * factor * cacheWriteRate),
      tiers: tiered.tiers.map((tier) => ({
        tier: { type: "context" as const, size: tier.size },
        input: round(tier.input * factor),
        output: round(tier.output * factor),
        cache_read: tier.cache_read === undefined ? undefined : round(tier.cache_read * factor),
      })),
    };
  }

  return {
    input: inputCost,
    output: outputCost,
    reasoning: existing?.cost?.reasoning,
    cache_read: cacheCost(inputCost, model.pricing?.rate_per_input_token_cached),
    // v1 reads the first retention's write price, so a model priced only by retention reports that one.
    cache_write: cacheCost(inputCost, cacheWriteRate) ?? cacheCost(inputCost, firstRetentionRate(model)),
    // API pricing is flat (or its tier string was unparseable): clear any stale
    // curated tiers rather than leaving obsolete thresholds active.
    tiers: undefined,
  };
}

interface ParsedSegment {
  input: number;
  output: number;
  cache_read: number | undefined;
  bound: number | undefined;
}

// Parses DeepInfra's free-text tiered-pricing string, e.g.
//   "$1.2 in $6 out $0.24 cached <= 32K, $2.4 in $12 out $0.48 cached <= 128K, $3 in $15 out $0.6 cached > 128K"
// into a base cost (cheapest tier) plus context tiers keyed by the lower bound
// at which each higher tier starts. Returns undefined for flat pricing or any
// string that does not match the expected shape (caller falls back to the flat
// per-token price), so a format change degrades gracefully instead of mispricing.
function parseTieredPricing(full: string | null | undefined) {
  if (full == null || !/[\d.]\s*[KM]\b/i.test(full)) return undefined;
  const segments = full.split(",").map((segment) => segment.trim()).filter(Boolean);
  if (segments.length < 2) return undefined;

  const parsed: ParsedSegment[] = [];
  for (const segment of segments) {
    // The bound (`<= 32K` / `> 128K`) is optional: the final tier is often
    // unbounded (e.g. ByteDance/Seed-2.0-code "$1 in $6 out $0.20 cached").
    const match = segment.match(
      /^\$\s*([\d.]+)\s+in\s+\$\s*([\d.]+)\s+out(?:\s+\$\s*([\d.]+)\s+cached)?(?:\s+(?:<=|>)\s*([\d.]+)\s*([KM]))?\s*$/i,
    );
    if (match === null) {
      console.warn(`Deep Infra: unrecognized tiered pricing, using flat price: ${full}`);
      return undefined;
    }
    const cached = match[3];
    const size = match[4];
    parsed.push({
      input: Number(match[1]),
      output: Number(match[2]),
      cache_read: cached === undefined ? undefined : Number(cached),
      bound: size === undefined
        ? undefined
        : Math.round(Number(size) * (match[5]!.toUpperCase() === "M" ? 1_000_000 : 1_000)),
    });
  }

  // Every segment except the last must carry a bound — the next tier starts at
  // the previous segment's upper bound, so a missing interior bound is unparseable.
  if (parsed.slice(0, -1).some((segment) => segment.bound === undefined)) {
    console.warn(`Deep Infra: tiered pricing missing interior bound, using flat price: ${full}`);
    return undefined;
  }

  const tiers = parsed.slice(1).map((segment, index) => ({
    size: parsed[index]!.bound!,
    input: segment.input,
    output: segment.output,
    cache_read: segment.cache_read,
  }));
  for (let index = 1; index < tiers.length; index++) {
    if (tiers[index]!.size <= tiers[index - 1]!.size) return undefined;
  }

  return { base: parsed[0]!, tiers };
}

export function buildDeepInfraModel(
  model: DeepInfraModel,
  existing: ExistingModel | undefined,
  baseModel = existing === undefined ? resolveDeepInfraBaseModel(model.model_name) : existing.base_model,
  authored?: ExistingModel,
): SyncedModel {
  const tags = new Set(model.tags ?? []);

  // Capabilities are derived from the live tags (authoritative), falling back to
  // curated values only where no tag expresses the capability.
  // Capability tags only ever turn a feature ON (DeepInfra's tagging is
  // incomplete — e.g. reasoning models without a reasoning tag), with the sole
  // exception of the explicit `non-reasoning` tag. When no tag speaks to a
  // capability we leave it unset so it inherits the canonical `models/` metadata
  // (base_model entries) or keeps the curated value (full definitions), rather
  // than clobbering it with a `false`/default.
  const reasoning = tags.has("reasoning") || tags.has("can-disable-reasoning")
    ? true
    : tags.has("non-reasoning")
      ? false
      : existing?.reasoning;
  const toolCall = tags.has("tools") ? true : existing?.tool_call;
  // `structured-output` marks dedicated structured output (JSON schema); the
  // generic `json` tag only means JSON mode, so it does not count here.
  const structuredOutput = tags.has("structured-output") || tags.has("structured_output")
    ? true
    : existing?.structured_output;
  // `can-disable-reasoning` means a reasoning on/off toggle exists. Surface that
  // as an explicit option, but never override curated options (e.g. effort scales).
  const reasoningOptions = existing?.reasoning_options
    ?? (tags.has("can-disable-reasoning") ? [{ type: "toggle" as const }] : undefined);

  // Modalities are model-intrinsic. Merge the tag-derived inputs into existing
  // values for full definitions (never dropping curated extras like video); for
  // new base_model entries leave them unset so they inherit from metadata.
  const derivedModalities: Modality[] = [];
  if (tags.has("multimodal")) derivedModalities.push("image");
  if (tags.has("input-audio")) derivedModalities.push("audio");
  if (tags.has("input-video")) derivedModalities.push("video");
  const unsupportedModalities = UNSUPPORTED_MODALITIES[model.model_name];
  const inputModalities = existing?.modalities?.input !== undefined || derivedModalities.length > 0
    ? mergeModalities(existing?.modalities?.input, derivedModalities)
        .filter((value) => !unsupportedModalities?.has(value))
    : undefined;
  const modalities = inputModalities === undefined
    ? undefined
    : { input: inputModalities, output: existing?.modalities?.output ?? ["text"] };
  const attachment = inputModalities === undefined
    ? existing?.attachment
    : inputModalities.some((value) => value !== "text");

  const cost = buildCost(model, existing);

  // Only the context window is sourced from the API; the curated input/output
  // limits stay authoritative (the API exposes no real completion cap).
  const limit = {
    context: model.max_tokens ?? existing?.limit?.context,
    input: existing?.limit?.input,
    output: existing?.limit?.output,
  } as SyncedFullModel["limit"];

  const deprecated = isDeprecated(model);
  const status = deprecated
    ? "deprecated"
    : existing?.status === "deprecated"
      ? undefined
      : existing?.status;

  // Model facts (family, dates, knowledge, open weights) belong to the lab file
  // that a base_model entry inherits; only standalone definitions carry them.
  const facts = baseModel === undefined ? existing : undefined;
  const values: Partial<SyncedFullModel> = {
    // For base_model entries the display name is inherited from `models/`
    // unless the file names the model differently; deriveName is only a
    // fallback for standalone full definitions.
    name: existing?.name ?? (baseModel !== undefined ? undefined : deriveName(model.model_name)),
    description: existing?.description,
    family: facts?.family,
    release_date: facts?.release_date,
    last_updated: facts?.last_updated,
    attachment,
    reasoning,
    reasoning_options: reasoningOptions,
    // No tag expresses temperature support, so always inherit/preserve it.
    temperature: existing?.temperature,
    tool_call: toolCall,
    structured_output: structuredOutput,
    // A base_model file may keep its own knowledge cutoff (e.g. an unsourced
    // host value where the lab states none); the sync never adds one.
    knowledge: baseModel === undefined ? existing?.knowledge : authored?.knowledge,
    // open_weights is a model-intrinsic fact: always inherit it from `models/`
    // for base_model entries (so proprietary passthrough models like Claude keep
    // open_weights=false), and only carry it on standalone full definitions.
    open_weights: facts?.open_weights,
    status,
    interleaved: existing?.interleaved,
    cost,
    limit,
    modalities,
  };

  if (baseModel !== undefined) {
    if (limit.context === undefined) {
      throw new Error(`Deep Infra model ${model.model_name} is missing a context length required for sync`);
    }
    // Everything except context / cost / capability flags is inherited from the
    // `models/` metadata.
    const factored = factorBaseModel(baseModel, values, limit, existing?.base_model_omit);
    // A file that authors its own modalities (a narrower MIME list than the lab
    // file, e.g. Deep Infra's jpg/png/webp) keeps them even when their generic
    // kinds match the lab file; otherwise the patch drops the override.
    if (authored?.modalities !== undefined && modalities !== undefined && factored.modalities === undefined) {
      return { ...factored, modalities };
    }
    return factored;
  }

  const required = z.object({
    name: z.string(),
    description: z.string(),
    release_date: z.string(),
    last_updated: z.string(),
    open_weights: z.boolean(),
    cost: z.object({ input: z.number(), output: z.number() }),
    limit: z.object({ context: z.number(), output: z.number() }),
  }).safeParse(values);
  if (!required.success) {
    throw new Error(`Deep Infra model ${model.model_name} has incomplete local metadata required for sync`);
  }
  return values as SyncedFullModel;
}

// DeepInfra uses Hugging Face style `org/model` IDs. Map the org prefix to the
// catalog's canonical metadata namespace so new models can inherit via
// `base_model` whenever a `models/` entry already exists.
const DEEPINFRA_PREFIXES: Record<string, string> = {
  ByteDance: "bytedance-seed",
  "deepseek-ai": "deepseek",
  "ibm-granite": "ibm",
  inclusionAI: "inclusionai",
  "meta-llama": "meta",
  "meta-models": "meta",
  google: "google",
  microsoft: "microsoft",
  MiniMaxAI: "minimax",
  mistralai: "mistralai",
  moonshotai: "moonshotai",
  nvidia: "nvidia",
  openai: "openai",
  Qwen: "qwen",
  Sao10K: "sao10k",
  XiaomiMiMo: "xiaomi",
  "zai-org": "zai",
};

// Deep Infra spellings that differ from the lab file's name. They are tried
// alone and then together, and a candidate counts only when a lab file matches
// it exactly.
const NAME_VARIANTS: Array<(name: string) => string> = [
  // nvidia/NVIDIA-Nemotron-3-Super-120B-A12B -> nemotron-3-super-120b-a12b
  (name) => name.replace(/^NVIDIA-/i, ""),
  // meta-llama/Meta-Llama-3.1-8B-Instruct -> llama-3.1-8b-instruct
  (name) => name.replace(/^Meta-(?=Llama-)/i, ""),
  // Speed and quantization deployments of the same model.
  (name) => name.replace(/-(turbo|ultra)$/i, ""),
  // YYMM release suffixes: Mistral-Small-3.2-24B-Instruct-2506 -> mistral-small-3.2-24b-instruct
  (name) => name.replace(/-Instruct-2[3-9](?:0[1-9]|1[0-2])$/i, "-Instruct"),
  // Mistral-Nemo-Instruct-2407 -> mistral-nemo
  (name) => name.replace(/-Instruct-2[3-9](?:0[1-9]|1[0-2])$/i, ""),
  // ByteDance/Seed-1.8 -> seed-1-8
  (name) => name.replace(/^Seed-(\d+)\.(\d+)$/i, "Seed-$1-$2"),
];

function nameCandidates(name: string) {
  const candidates = [name];
  for (let size = 1; size <= NAME_VARIANTS.length; size++) {
    for (const variants of combinations(NAME_VARIANTS, size)) {
      candidates.push(variants.reduce((value, variant) => variant(value), name));
    }
  }
  return [...new Set(candidates)];
}

function combinations<T>(items: T[], size: number): T[][] {
  if (size === 0) return [[]];
  return items.flatMap((item, index) =>
    combinations(items.slice(index + 1), size - 1).map((rest) => [item, ...rest]));
}

// Deep Infra IDs that neither a lab file name nor its weights repo matches.
const BASE_MODEL_ALIASES: Record<string, string> = {
  // Deep Infra drops the size from the repo name: its model page describes the
  // 120B MoE with 12B active (https://api.deepinfra.com/models/nvidia/NVIDIA-Nemotron-3.5-Super-VL).
  "nvidia/NVIDIA-Nemotron-3.5-Super-VL": "nvidia/nemotron-3.5-super-vl-120b-a12b",
};

export function resolveDeepInfraBaseModel(id: string, weights = weightsIndex()) {
  const alias = BASE_MODEL_ALIASES[id];
  if (alias !== undefined) return alias;
  const [prefix, ...parts] = id.split("/");
  if (prefix === undefined || parts.length === 0) return undefined;
  const canonicalPrefix = DEEPINFRA_PREFIXES[prefix];
  const candidates = nameCandidates(parts.join("/"));
  if (canonicalPrefix === undefined) {
    const match = resolveCanonicalBaseModel(id);
    if (match !== undefined) return match;
  } else {
    for (const name of candidates) {
      const match = resolveModelMetadataBaseModel(`${canonicalPrefix}/${name.toLowerCase()}`);
      if (match !== undefined) return match;
    }
  }
  // Deep Infra IDs are Hugging Face repos, so a lab file listing that repo as its
  // weights is the model (Sao10K/L3.1-70B-Euryale-v2.2 -> sao10k/l3.1-euryale-70b).
  for (const name of candidates) {
    const match = weightsMatch(`${prefix}/${name}`, weights);
    if (match !== undefined) return match;
  }
  return undefined;
}

function deriveName(id: string) {
  const modelPart = id.split("/").at(-1) ?? id;
  return modelPart.replace(/[-_]+/g, " ").trim();
}

type Modality = "text" | "audio" | "image" | "video" | "pdf";

const ALLOWED_MODALITIES = new Set<Modality>(["text", "audio", "image", "video", "pdf"]);

// DeepInfra tags google/gemma-4-31B-it `input-audio`, but its model page limits
// audio input to the E2B and E4B variants. The -turbo and -Ultra deployments
// aren't tagged (checked 2026-11-24).
const UNSUPPORTED_MODALITIES: Record<string, Set<Modality>> = {
  "google/gemma-4-31B-it": new Set(["audio"]),
};

function mergeModalities(existing: string[] | undefined, add: Modality[]): Modality[] {
  const result = new Set<Modality>(["text"]);
  for (const value of existing ?? []) {
    const lowered = value.toLowerCase();
    if (ALLOWED_MODALITIES.has(lowered as Modality)) result.add(lowered as Modality);
  }
  for (const value of add) result.add(value);
  return [...result];
}
