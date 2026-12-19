import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";

import type { SyncProvider, SyncedV2Model } from "../index.js";
import { MissingReasoningOptionsError } from "../missing-reasoning-options.js";
import { resolveCanonicalBaseModel, resolveModelMetadataBaseModel } from "./openrouter.js";

const API_ENDPOINT = "https://gateway.amux.ai/v1/models";
const RESPONSES_ENDPOINT = "https://gateway.amux.ai/v1/responses";
const GEMINI_BASE_URL = "https://gateway.amux.ai/v1beta";
const ROOT = path.join(import.meta.dir, "..", "..", "..", "..", "..");
const MIN_MODELS = 20;

const AmuxVariant = z.record(z.unknown());
const AmuxPriceTier = z.object({
  value: z.union([z.string(), z.number()]),
  variant: AmuxVariant.optional(),
}).passthrough();
const AmuxPriceQuote = z.object({
  value: z.union([z.string(), z.number()]),
  unit: z.string(),
  currency: z.string(),
  variant: AmuxVariant.optional(),
  tiers: z.array(AmuxPriceTier).optional(),
}).passthrough();
const AmuxPricing = z.object({
  input_text: AmuxPriceQuote.optional(),
  output_text: AmuxPriceQuote.optional(),
  cache_read: AmuxPriceQuote.optional(),
  cache_write: AmuxPriceQuote.optional(),
  per_request: AmuxPriceQuote.optional(),
}).passthrough();
const AmuxProviderOffer = z.object({
  slug: z.string(),
  name: z.string().optional(),
  trust_tier: z.string().optional(),
  context_length: z.number().int().positive().nullable().optional(),
  max_output: z.number().int().positive().nullable().optional(),
  protocols: z.array(z.string()).default([]),
  pricing: AmuxPricing.optional(),
}).passthrough();

export const AmuxModel = z.object({
  id: z.string(),
  canonical_id: z.string().min(1),
  display_name: z.string().optional(),
  owned_by: z.string().optional(),
  model_type: z.string(),
  status: z.string().optional(),
  context_length: z.number().int().positive().nullable().optional(),
  max_output: z.number().int().positive().nullable().optional(),
  input_modalities: z.array(z.string()).optional(),
  output_modalities: z.array(z.string()).optional(),
  protocols: z.array(z.string()).optional(),
  capabilities: z.object({
    tools: z.boolean().optional(),
    reasoning: z.boolean().optional(),
    structuredOutput: z.boolean().optional(),
    streaming: z.boolean().optional(),
    vision: z.boolean().optional(),
    caching: z.boolean().optional(),
  }).passthrough().optional(),
  providers: z.array(AmuxProviderOffer).default([]),
  pricing: AmuxPricing.optional(),
}).passthrough();

export type AmuxModel = z.infer<typeof AmuxModel>;
type AmuxPriceQuote = z.infer<typeof AmuxPriceQuote>;
type AmuxPricing = z.infer<typeof AmuxPricing>;
type AmuxProviderOffer = z.infer<typeof AmuxProviderOffer>;

const SYNCED_TYPES = new Set(["chat", "decision"]);

// Vendor namespaces in Amux canonical IDs whose models.dev lab directory has a different slug.
const LAB_NAMESPACES: Record<string, string> = {
  "x-ai": "xai",
  "z-ai": "zhipuai",
  qwen: "alibaba",
  bytedance: "bytedance-seed",
  "typesafe-ai": "typesafe",
};

// Explicit base_model overrides where the lab model file uses a different slug.
const BASE_MODEL_ALIASES: Record<string, string> = {
  "typesafe-ai/jev": "typesafe/jev-latest",
};

// First-party provider directories whose slug differs from the lab directory in models/.
const FIRST_PARTY_PROVIDERS: Record<string, string[]> = {
  "bytedance-seed": ["volcengine"],
  tencent: ["tencent-tokenhub"],
};

// Verified always-on reasoning models that take no caller toggle or effort controls.
const ALWAYS_ON = new Set(["x-ai/grok-build-0.1"]);

// Wire-path comments required by models.dev whenever capabilities.reasoning.toggle = true.
// Amux AI uses direct same-protocol passthrough to upstream endpoints, preserving each lab's native toggle field.
const TOGGLE_WIRE_PATHS: Record<string, string> = {
  anthropic: "# Toggle: thinking.type = enabled|disabled",
  alibaba: "# Toggle: enable_thinking = true|false",
  deepseek: "# Toggle: thinking.type = enabled|disabled",
  zhipuai: "# Toggle: thinking.type = enabled|disabled",
  minimax: "# Toggle: thinking.type = adaptive|disabled",
  "bytedance-seed": "# Toggle: thinking.type = enabled|disabled",
};

const isSyncableModel = (model: AmuxModel) =>
  SYNCED_TYPES.has(model.model_type) && model.providers.some((offer) => offer.protocols.length > 0);

const isOpenAIGpt5Plus = (base: string) => /^openai\/gpt-([5-9]|\d{2,})(?:[.-]|$)/.test(base);

export const amuxai = {
  id: "amuxai",
  name: "Amux AI",
  modelsDir: "providers/amuxai/models",
  authoritativeHeaders: true,
  inheritPredecessorCapabilities: false,
  sourceID: (model) => (isSyncableModel(model) ? model.canonical_id : undefined),
  missingModelID: (model) => (isSyncableModel(model) ? model.canonical_id : undefined),
  fetchModels: async () => {
    const response = await fetch(API_ENDPOINT);
    if (!response.ok) {
      throw new Error(`Amux AI catalog request failed with HTTP ${response.status}`);
    }
    return response.json();
  },
  parseModels: (raw) => {
    const data = z.object({ data: z.array(AmuxModel) }).parse(raw).data;
    // A degraded catalog response would otherwise mark every Amux AI file for deletion.
    if (data.length < MIN_MODELS) {
      throw new Error(
        `Amux AI catalog listed ${data.length} models (fewer than ${MIN_MODELS}); refusing to treat it as complete`,
      );
    }
    const seen = new Set<string>();
    for (const model of data) {
      const normalized = model.canonical_id.toLowerCase();
      if (seen.has(normalized)) {
        throw new Error(`Amux AI catalog contains duplicate canonical_id: ${model.canonical_id}`);
      }
      seen.add(normalized);
    }
    return data;
  },
  translateModel: (model, context) => buildAmuxModel(model, context.catalogRoot),
} satisfies SyncProvider<AmuxModel>;

const labIndexCache = new Map<string, Map<string, string>>();
function labModelIndex(catalogRoot: string) {
  let index = labIndexCache.get(catalogRoot);
  if (index === undefined) {
    index = new Map<string, string>();
    const modelsDir = path.join(catalogRoot, "models");
    if (existsSync(modelsDir)) {
      for (const file of readdirSync(modelsDir, { recursive: true }) as string[]) {
        if (!file.endsWith(".toml")) continue;
        const id = file.split(path.sep).join("/").slice(0, -5);
        index.set(id.toLowerCase(), id);
      }
    }
    labIndexCache.set(catalogRoot, index);
  }
  return index;
}

export function resolveAmuxBaseModel(canonicalId: string, catalogRoot = ROOT): string | undefined {
  const index = labModelIndex(catalogRoot);
  const aliased = BASE_MODEL_ALIASES[canonicalId];
  if (aliased !== undefined) {
    return index.get(aliased.toLowerCase()) ?? (existsSync(path.join(catalogRoot, "models", `${aliased}.toml`)) ? aliased : undefined);
  }
  const slash = canonicalId.indexOf("/");
  if (slash <= 0 || slash === canonicalId.length - 1) return undefined;
  const vendor = canonicalId.slice(0, slash);
  const slug = canonicalId.slice(slash + 1);
  const lab = LAB_NAMESPACES[vendor] ?? vendor;
  const direct = index.get(`${lab}/${slug}`.toLowerCase());
  if (direct !== undefined) return direct;

  if (catalogRoot === ROOT) {
    const dotted = slug.replace(/(\d)-(\d)(?=$|-|[a-z])/g, "$1.$2");
    return resolveCanonicalBaseModel(`${lab}/${slug}`)
      ?? [slug, dotted, `${slug}-it`, `${dotted}-it`, `${slug}-instruct`, `${dotted}-instruct`]
        .map((candidate) => resolveModelMetadataBaseModel(candidate))
        .find((match) => match !== undefined);
  }
  return undefined;
}

export function buildAmuxModel(model: AmuxModel, catalogRoot = ROOT): SyncedV2Model | undefined {
  if (!SYNCED_TYPES.has(model.model_type)) return undefined;

  // Exclude unroutable provider entries whose protocol list is empty.
  const activeProviders = model.providers.filter((offer) => offer.protocols.length > 0);
  if (activeProviders.length === 0) return undefined;

  const base = resolveAmuxBaseModel(model.canonical_id, catalogRoot);
  if (base === undefined) return undefined;

  const lab = base.split("/")[0]!;
  const labFile = readToml(path.join(catalogRoot, "models", `${base}.toml`));
  const firstParty = labCapabilities(base, catalogRoot);
  const activeProtocols = new Set(activeProviders.flatMap((offer) => offer.protocols));

  const amuxContext = minPositive(activeProviders.map((offer) => offer.context_length)) ?? positiveInt(model.context_length);
  const amuxOutput = minPositive(activeProviders.map((offer) => offer.max_output)) ?? positiveInt(model.max_output);
  const resolvedContext = amuxContext !== undefined ? capped(amuxContext, labFile?.limit?.context) : labFile?.limit?.context;
  let resolvedOutput = amuxOutput !== undefined ? capped(amuxOutput, labFile?.limit?.output) : labFile?.limit?.output;

  const isDecision = model.model_type === "decision";
  if (!isDecision && typeof resolvedContext === "number" && typeof resolvedOutput === "number" && resolvedOutput > resolvedContext) {
    resolvedOutput = resolvedContext;
  }

  const limit = clean({
    context: typeof resolvedContext === "number" && resolvedContext !== labFile?.limit?.context ? resolvedContext : undefined,
    output: !isDecision && typeof resolvedOutput === "number" && resolvedOutput !== labFile?.limit?.output ? resolvedOutput : undefined,
  }) as Record<string, number>;
  const omit = limit.context !== undefined && typeof labFile?.limit?.input === "number" && labFile.limit.input > limit.context
    ? ["limit.input"]
    : undefined;

  const referenceTtls: string[] | undefined = firstParty?.cache?.explicit?.ttl ?? firstParty?.cache?.implicit?.ttl;
  const price = amuxCost(activeProviders, model.pricing, typeof resolvedContext === "number" ? resolvedContext : undefined, referenceTtls);
  const status = model.status === "deprecated" ? "deprecated" : undefined;

  if (isDecision) {
    if (!activeProtocols.has("typesafe_systemone")) return undefined;
    const systemone = {
      sdk: {
        aisdk: "@ai-sdk/typesafe-ai",
        opencodeai: "@opencode/ai/providers/typesafe-ai/decisions",
      },
    };
    const sampling = Object.fromEntries(
      ["temperature", "top_p", "top_k"]
        .filter((key) => labFile?.capabilities?.[key] === true)
        .map((key) => [key, false]),
    );
    const labInputs: string[] = labFile?.modalities?.input ?? [];
    const textOnlyInput = model.input_modalities?.length === 1 && model.input_modalities[0] === "text" && labInputs.some((m) => m !== "text");
    const modalities = textOnlyInput
      ? { input: ["text"], output: labFile?.modalities?.output ?? ["decision"] }
      : undefined;
    const header = [
      textOnlyInput ? `# Modalities: Amux AI lists ${model.canonical_id} input as text only (${API_ENDPOINT}).` : undefined,
      Object.keys(limit).length > 0 ? limitHeader(amuxContext, undefined) : undefined,
    ].filter(Boolean).join("\n");

    const doc = clean({
      schema: 2,
      base_model: base,
      base_model_omit: omit,
      status,
      modalities,
      capabilities: clean({ structured_output: true, ...sampling }),
      limit,
      api: { systemone },
      cost: price,
    });
    return { id: model.canonical_id, v2: doc, ...(header ? { header } : {}) };
  }

  // Chat models: resolve reasoning, cache, tools (override-only), structured_output, and primary native API.
  const thinks = labFile?.capabilities?.reasoning?.supported === true || model.capabilities?.reasoning === true;
  const reasoning = thinks ? amuxReasoning(model.canonical_id, lab, firstParty?.reasoning) : undefined;
  const api = selectChatApi(lab, activeProtocols, Boolean(reasoning?.supported));
  if (api === undefined && !activeProtocols.has("openai_chat")) return undefined;

  const amuxTools = model.capabilities?.tools;
  const tools = typeof amuxTools === "boolean" && amuxTools !== labFile?.capabilities?.tools?.supported
    ? { supported: amuxTools }
    : undefined;

  const inputCacheCost = price?.text?.input?.cache;
  const cache = inputCacheCost !== undefined
    ? amuxCacheCapability(firstParty?.cache, inputCacheCost)
    : undefined;

  const capabilities = clean({
    tools,
    reasoning,
    structured_output: typeof model.capabilities?.structuredOutput === "boolean" ? model.capabilities.structuredOutput : undefined,
    cache,
  });

  const headerLines: string[] = [];
  if (reasoning?.toggle === true) {
    const wireComment = TOGGLE_WIRE_PATHS[lab];
    if (wireComment === undefined) {
      throw new MissingReasoningOptionsError(
        model.canonical_id,
        `Amux AI model ${model.canonical_id} has toggle reasoning without a verified wire path for lab ${lab}`,
      );
    }
    headerLines.push(wireComment);
  }
  if (ALWAYS_ON.has(model.canonical_id) && reasoning?.supported === true && !hasReasoningControls(reasoning)) {
    headerLines.push("# Reasoning: always on; matches peer consensus with no caller effort or toggle controls.");
  }
  if (isOpenAIGpt5Plus(base)) {
    headerLines.push(
      `# Freeform: custom-tool grammar enforcement (text/lark/regex) has not been live-probed across all active routes on ${RESPONSES_ENDPOINT}; omitted until verified.`,
    );
  }
  if (
    inputCacheCost?.write !== undefined
    && cache?.explicit === undefined
    && cache?.implicit?.ttl === undefined
  ) {
    headerLines.push(
      `# Cache: implicit caching per the lab's documentation; cache_write rate is published as-is from ${API_ENDPOINT}.`,
    );
  }
  if (Object.keys(limit).length > 0) {
    headerLines.push(limitHeader(limit.context !== undefined ? amuxContext : undefined, limit.output !== undefined ? amuxOutput : undefined));
  }

  const doc = clean({
    schema: 2,
    base_model: base,
    base_model_omit: omit,
    status,
    capabilities,
    limit,
    api,
    cost: price,
  });
  const header = headerLines.join("\n");
  return { id: model.canonical_id, v2: doc, ...(header ? { header } : {}) };
}

function selectChatApi(lab: string, protocols: Set<string>, reasoningSupported: boolean) {
  // Anthropic and MiniMax both use Messages as their native primary surface (Amux AI direct-passthroughs
  // POST /v1/messages to Anthropic and api.minimax.io/anthropic/v1/messages).
  if ((lab === "anthropic" || lab === "minimax") && protocols.has("anthropic_messages")) {
    return {
      messages: {
        sdk: {
          aisdk: "@ai-sdk/anthropic",
          opencodeai: "@opencode/ai/providers/anthropic-compatible",
        },
      },
    };
  }
  if (lab === "openai" && protocols.has("openai_responses")) {
    return {
      responses: {
        sdk: {
          aisdk: "@ai-sdk/openai",
          opencodeai: "@opencode/ai/providers/openai-compatible/responses",
        },
      },
    };
  }
  if (lab === "google" && protocols.has("gemini_generate")) {
    return {
      "generate-content": {
        base_url: GEMINI_BASE_URL,
        sdk: {
          aisdk: "@ai-sdk/google",
          opencodeai: "@opencode/ai/providers/google",
        },
      },
    };
  }
  if (protocols.has("openai_chat") && reasoningSupported) {
    return {
      "chat-completions": {
        compatibility: { reasoning_field: "reasoning_content" },
      },
    };
  }
  return undefined;
}

export function amuxReasoning(
  canonicalId: string,
  lab: string,
  reference: Record<string, any> | undefined,
): Record<string, any> {
  if (ALWAYS_ON.has(canonicalId)) {
    return { supported: true };
  }
  const toggle = reference?.toggle === true ? true : undefined;
  const rawEffort: string[] | undefined = Array.isArray(reference?.effort) ? reference.effort : undefined;
  // Never combine toggle = true with "none" in effort (models.dev audit rule).
  const effort = rawEffort !== undefined
    ? (toggle === true ? rawEffort.filter((level) => level !== "none") : [...rawEffort])
    : undefined;
  const budget = reference?.budget !== undefined && typeof reference.budget === "object"
    ? { ...reference.budget }
    : undefined;

  const resolved: Record<string, any> = { supported: true };
  if (toggle === true) resolved.toggle = true;
  if (effort !== undefined && effort.length > 0) resolved.effort = effort;
  // Preserve an empty budget object `{}` (e.g. Alibaba Qwen3.7 Max/Plus unbounded thinking_budget).
  if (budget !== undefined) resolved.budget = budget;

  if (!hasReasoningControls(resolved)) {
    throw new MissingReasoningOptionsError(
      canonicalId,
      `Amux AI reasoning model ${canonicalId} (lab ${lab}) has no verified reasoning controls`,
    );
  }
  return resolved;
}

function amuxCacheCapability(reference: unknown, inputCacheCost: Record<string, any>) {
  const hasWrite = inputCacheCost.write !== undefined || inputCacheCost.explicit !== undefined;
  if (reference === null || typeof reference !== "object") {
    return { implicit: true };
  }
  const ref = reference as Record<string, any>;
  if (hasWrite) {
    // Keep the lab's cache capability verbatim instead of fabricating `explicit = true` where the lab
    // documents implicit-only caching (e.g. Google Gemini 4).
    return structuredClone(ref);
  }
  const { explicit: _drop, ...implicitOnly } = ref;
  return Object.keys(implicitOnly).length > 0 ? structuredClone(implicitOnly) : { implicit: true };
}

interface ParsedEntry {
  price: number;
  variant: Record<string, unknown>;
}

function quoteEntries(quote: AmuxPriceQuote | undefined): ParsedEntry[] {
  if (quote === undefined) return [];
  if (quote.currency !== "USD") {
    throw new Error(`Unsupported Amux AI currency: ${quote.currency}`);
  }
  const rawEntries = quote.tiers !== undefined && quote.tiers.length > 0
    ? quote.tiers.map((tier) => ({ value: tier.value, variant: tier.variant ?? {} }))
    : [{ value: quote.value, variant: quote.variant ?? {} }];

  return rawEntries.map((entry) => ({
    price: convertPrice(entry.value, quote.unit),
    variant: entry.variant,
  }));
}

function convertPrice(raw: string | number, unit: string): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`Invalid Amux AI price: ${String(raw)}`);
  }
  if (unit === "token") return round(parsed * 1_000_000);
  if (unit === "request") return round(parsed * 1_000);
  throw new Error(`Unsupported Amux AI price unit: ${unit}`);
}

function minContextOf(variant: Record<string, unknown>): number {
  const raw = variant.minContext;
  if (raw === undefined || raw === null) return 0;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function tierPriceAt(
  entries: ParsedEntry[],
  threshold: number,
  matches: (variant: Record<string, unknown>) => boolean,
): number | undefined {
  let bestContext = -1;
  let bestPrice: number | undefined;
  for (const entry of entries) {
    if (!matches(entry.variant)) continue;
    const ctx = minContextOf(entry.variant);
    if (ctx > threshold) continue;
    if (ctx > bestContext || (ctx === bestContext && (bestPrice === undefined || entry.price > bestPrice))) {
      bestContext = ctx;
      bestPrice = entry.price;
    }
  }
  return bestPrice;
}

// Conservative upper-bound pricing across active routable providers: Amux AI routes by priority/weight across
// multiple upstream providers (official and value tiers), so taking the highest price per component at each
// context band gives a safe upper bound. Amux's pricing bands apply strictly above `minContext` (`gt`).
export function amuxCost(
  activeProviders: AmuxProviderOffer[],
  fallbackPricing: AmuxPricing | undefined,
  resolvedContext: number | undefined,
  referenceTtls?: string[],
): Record<string, any> | undefined {
  const pricingList = activeProviders
    .map((offer) => offer.pricing)
    .filter((pricing): pricing is AmuxPricing => pricing?.input_text !== undefined && pricing?.output_text !== undefined);
  if (pricingList.length === 0 && fallbackPricing?.input_text !== undefined && fallbackPricing?.output_text !== undefined) {
    pricingList.push(fallbackPricing);
  }
  if (pricingList.length === 0) return undefined;

  const parsedProviders = pricingList.map((pricing) => ({
    input: quoteEntries(pricing.input_text),
    output: quoteEntries(pricing.output_text),
    cacheRead: quoteEntries(pricing.cache_read),
    cacheWrite: quoteEntries(pricing.cache_write),
    perRequest: quoteEntries(pricing.per_request),
  }));

  const usesCacheTypeSplit = parsedProviders.some((p) =>
    p.cacheRead.some((e) => e.variant.cacheType === "implicit" || e.variant.cacheType === "explicit"),
  );

  const thresholdSet = new Set<number>();
  for (const provider of parsedProviders) {
    for (const list of [provider.input, provider.output, provider.cacheRead, provider.cacheWrite]) {
      for (const entry of list) {
        const ctx = minContextOf(entry.variant);
        if (ctx > 0 && (resolvedContext === undefined || ctx < resolvedContext)) {
          thresholdSet.add(ctx);
        }
      }
    }
  }
  const thresholds = [...thresholdSet].sort((a, b) => a - b);

  const bandAt = (threshold: number) => {
    const input = maxDefined(parsedProviders.map((p) => tierPriceAt(p.input, threshold, () => true)));
    const output = maxDefined(parsedProviders.map((p) => tierPriceAt(p.output, threshold, () => true)));
    if (input === undefined || output === undefined) return undefined;

    let cache: Record<string, any> | undefined;
    if (usesCacheTypeSplit) {
      const implicitRead = maxDefined(
        parsedProviders.map((p) => tierPriceAt(p.cacheRead, threshold, (v) => v.cacheType === "implicit")),
      );
      const explicitRead = maxDefined(
        parsedProviders.map((p) => tierPriceAt(p.cacheRead, threshold, (v) => v.cacheType === "explicit")),
      );
      const explicitWrite = maxDefined(
        parsedProviders.map((p) => tierPriceAt(p.cacheWrite, threshold, (v) => v.ttl === undefined)),
      );
      const explicitObj = clean({ read: explicitRead, write: explicitWrite });
      cache = clean({ read: implicitRead, explicit: explicitObj });
    } else {
      const read = maxDefined(parsedProviders.map((p) => tierPriceAt(p.cacheRead, threshold, () => true)));
      const ttlKeys = new Set<string>();
      for (const p of parsedProviders) {
        for (const e of p.cacheWrite) {
          if (typeof e.variant.ttl === "string") ttlKeys.add(e.variant.ttl);
        }
      }
      let write: number | Record<string, number> | undefined;
      if (ttlKeys.size > 0) {
        const orderedTtls = orderTtls([...ttlKeys], referenceTtls);
        const byTtl: Record<string, number> = {};
        for (const ttl of orderedTtls) {
          const price = maxDefined(
            parsedProviders.map((p) => tierPriceAt(p.cacheWrite, threshold, (v) => v.ttl === ttl)),
          );
          if (price !== undefined) byTtl[ttl] = price;
        }
        if (Object.keys(byTtl).length > 0) write = byTtl;
      } else {
        const plainWrite = maxDefined(
          parsedProviders.map((p) => tierPriceAt(p.cacheWrite, threshold, (v) => v.ttl === undefined)),
        );
        if (plainWrite !== undefined) {
          write = referenceTtls !== undefined && referenceTtls.length > 0
            ? { [referenceTtls[0]!]: plainWrite }
            : plainWrite;
        }
      }
      cache = clean({ read, write });
    }

    return {
      input,
      output,
      cache: cache && Object.keys(cache).length > 0 ? cache : undefined,
    };
  };

  const baseBand = bandAt(0);
  if (baseBand === undefined) return undefined;

  const inputOverrides: Record<string, any>[] = [];
  const outputOverrides: Record<string, any>[] = [];
  let prevInputSig = JSON.stringify({ price: baseBand.input, cache: baseBand.cache });
  let prevOutputPrice = baseBand.output;

  for (const threshold of thresholds) {
    const band = bandAt(threshold);
    if (band === undefined) continue;
    const inputSig = JSON.stringify({ price: band.input, cache: band.cache });
    if (inputSig !== prevInputSig) {
      inputOverrides.push(clean({
        when: { context: { gt: threshold } },
        price: band.input,
        cache: band.cache,
      }));
      prevInputSig = inputSig;
    }
    if (band.output !== prevOutputPrice) {
      outputOverrides.push({
        when: { context: { gt: threshold } },
        price: band.output,
      });
      prevOutputPrice = band.output;
    }
  }

  const webSearchPrice = maxDefined(
    parsedProviders.flatMap((p) =>
      p.perRequest.filter((e) => e.variant.feature === "web_search").map((e) => e.price),
    ),
  );

  return clean({
    text: {
      input: clean({
        price: baseBand.input,
        cache: baseBand.cache,
        overrides: inputOverrides.length > 0 ? inputOverrides : undefined,
      }),
      output: clean({
        price: baseBand.output,
        overrides: outputOverrides.length > 0 ? outputOverrides : undefined,
      }),
    },
    web_search: webSearchPrice !== undefined ? { price: webSearchPrice } : undefined,
  });
}

function orderTtls(keys: string[], referenceTtls?: string[]): string[] {
  const preferred = referenceTtls && referenceTtls.length > 0 ? referenceTtls : ["5m", "30m", "1h", "12h", "24h"];
  const rank = (ttl: string) => {
    const idx = preferred.indexOf(ttl);
    return idx === -1 ? Number.MAX_SAFE_INTEGER : idx;
  };
  return [...keys].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

// Look up reference reasoning and cache capabilities from the first-party provider file (by exact path or
// matching base_model), else mapped first-party provider directory (volcengine for bytedance-seed,
// tencent-tokenhub for tencent), else majority peer consensus.
interface PeerCache {
  peerCapabilities: Map<string, Record<string, any>>;
  providerFiles: Map<string, { file: string; toml: Record<string, any> }[]>;
}
const peerCacheByRoot = new Map<string, PeerCache>();

function getPeerCache(catalogRoot: string): PeerCache {
  let cached = peerCacheByRoot.get(catalogRoot);
  if (cached !== undefined) return cached;

  const peerCapabilities = new Map<string, Record<string, any>>();
  const providerFiles = new Map<string, { file: string; toml: Record<string, any> }[]>();
  const dir = path.join(catalogRoot, "providers");
  if (existsSync(dir)) {
    const files = (readdirSync(dir, { recursive: true }) as string[])
      .map((file) => file.split(path.sep).join("/"))
      .filter((file) => file.endsWith(".toml") && file.includes("/models/") && !file.startsWith("amuxai/"));

    const allPeers: { file: string; toml: Record<string, any> }[] = [];
    for (const file of files) {
      const toml = readToml(path.join(dir, file));
      if (typeof toml?.base_model !== "string") continue;
      const providerSlug = file.split("/")[0]!;
      const list = providerFiles.get(providerSlug) ?? [];
      list.push({ file, toml });
      providerFiles.set(providerSlug, list);
      if (toml.capabilities?.reasoning !== undefined) {
        allPeers.push({ file, toml });
      }
    }

    const votes = new Map<string, number>();
    const voteKey = (toml: Record<string, any>) => `${toml.base_model} ${JSON.stringify(toml.capabilities.reasoning)}`;
    for (const { toml } of allPeers) votes.set(voteKey(toml), (votes.get(voteKey(toml)) ?? 0) + 1);
    const agreed = (toml: Record<string, any>) => hasReasoningControls(toml.capabilities?.reasoning) && votes.get(voteKey(toml))! >= 2;

    // Prefer majority-agreed reasoning controls over a single relay's normalized schema (e.g. DeepSeek V4.1
    // Flash majority toggle + low/high/max matches AGENTS.md over OpenRouter's normalized none/low/high/max).
    allPeers.sort((a, b) =>
      Number(b.toml.capabilities.reasoning.supported === true) - Number(a.toml.capabilities.reasoning.supported === true)
      || Number(agreed(b.toml)) - Number(agreed(a.toml))
      || votes.get(voteKey(b.toml))! - votes.get(voteKey(a.toml))!
      || Number(b.file.startsWith("openrouter/")) - Number(a.file.startsWith("openrouter/"))
      || a.file.localeCompare(b.file),
    );
    for (const { toml } of allPeers) {
      if (!peerCapabilities.has(toml.base_model)) {
        peerCapabilities.set(toml.base_model, toml.capabilities);
      }
    }
  }

  cached = { peerCapabilities, providerFiles };
  peerCacheByRoot.set(catalogRoot, cached);
  return cached;
}

function labCapabilities(base: string, catalogRoot: string): Record<string, any> | undefined {
  const [lab, ...rest] = base.split("/");
  const own = readToml(path.join(catalogRoot, "providers", lab!, "models", `${rest.join("/")}.toml`))?.capabilities;
  if (own !== undefined) return own;

  const { peerCapabilities, providerFiles } = getPeerCache(catalogRoot);
  for (const providerSlug of [lab!, ...(FIRST_PARTY_PROVIDERS[lab!] ?? [])]) {
    const matches = (providerFiles.get(providerSlug) ?? [])
      .filter(({ toml }) => toml.base_model === base && toml.capabilities !== undefined)
      .sort((a, b) =>
        Number(hasReasoningControls(b.toml.capabilities?.reasoning)) - Number(hasReasoningControls(a.toml.capabilities?.reasoning))
        || b.file.localeCompare(a.file),
      );
    if (matches[0] !== undefined) return matches[0].toml.capabilities;
  }

  return peerCapabilities.get(base);
}

function hasReasoningControls(reasoning: Record<string, any> | undefined): boolean {
  if (reasoning === undefined) return false;
  return reasoning.toggle === true
    || (Array.isArray(reasoning.effort) && reasoning.effort.length > 0)
    || reasoning.budget !== undefined;
}

function limitHeader(context?: number, output?: number): string {
  const parts = [
    context !== undefined ? `context_length ${context}` : undefined,
    output !== undefined ? `max_output ${output}` : undefined,
  ].filter(Boolean);
  return `# Limit: ${parts.join(", ")} at ${API_ENDPOINT}, capped at the lab's`;
}

function readToml(file: string): Record<string, any> | undefined {
  return existsSync(file) ? (Bun.TOML.parse(readFileSync(file, "utf8")) as Record<string, any>) : undefined;
}

function positiveInt(value: number | null | undefined): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

function minPositive(values: Array<number | null | undefined>): number | undefined {
  const valid = values.filter((v): v is number => typeof v === "number" && Number.isInteger(v) && v > 0);
  return valid.length > 0 ? Math.min(...valid) : undefined;
}

function maxDefined(values: Array<number | undefined>): number | undefined {
  const valid = values.filter((v): v is number => v !== undefined);
  return valid.length > 0 ? Math.max(...valid) : undefined;
}

function capped(value: number, lab: unknown): number {
  return typeof lab === "number" ? Math.min(value, lab) : value;
}

function round(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

function clean<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(
    Object.entries(value).filter(
      ([, item]) =>
        item !== undefined
        && !(typeof item === "object" && item !== null && !Array.isArray(item) && Object.keys(item).length === 0),
    ),
  ) as T;
}
