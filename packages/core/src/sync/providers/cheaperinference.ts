import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

import type { AuthoredModelV2, CacheCostV2, LabModelV2 } from "../../schema-v2.js";
import type { SyncProvider, SyncedV2Model } from "../index.js";
import { rawLabModel, resolveModelMetadataBaseModel } from "./openrouter.js";
import { withBatchVariants } from "../batch.js";
import { chatBase } from "./cheaperinference-bases.js";
import { controls } from "./cheaperinference-controls.js";
import { mediaRow, translateMedia, type MediaRow } from "./cheaperinference-media.js";
import { audioBases } from "./cheaperinference-audio-bases.js";
import { imageBases } from "./cheaperinference-image-bases.js";
import { videoBases } from "./cheaperinference-video-bases.js";

const URL = "https://api.cheaperinference.com/public/models";
const CHAT = "/v1/chat/completions";
const RESPONSES = "/v1/responses";

// USD per million tokens, already discounted. Never coerce missing or empty
// strings to free, or use the reference_* (maker) or optional ZDR prices.
const rate = z.string().regex(/^\d+(?:\.\d+)?$/).transform(Number).pipe(z.number().finite().nonnegative());
// Scoped rates are per token, unlike the rounded top-level quote. Convert
// once in decimal, including the second and subsequent context breaks.
const perToken = z.string().regex(/^\d+(?:\.\d+)?$/).transform(value => Number(value + "e6"))
  .pipe(z.number().finite().nonnegative());
const scope = z.object({
  protocol: z.string(),
  serviceTier: z.string(),
  pricingVariant: z.string(),
  zdr: z.boolean(),
}).passthrough();
const contextTier = z.object({
  minContext: z.number().int().nonnegative(),
  rates: z.object({
    input_tokens: perToken,
    output_tokens: perToken,
    cache_read_tokens: perToken.nullish(),
    cache_write_5m_tokens: perToken.nullish(),
    cache_write_1h_tokens: perToken.nullish(),
  }),
});
const threshold = z.number().int().nonnegative();
const tier = z.object({
  input_token_price_threshold: threshold,
  applies_when: z.enum([
    "prompt_tokens_above_threshold",
    "prompt_tokens_above_threshold_and_supplier_charges_long_context_premium",
  ]),
  input_per_million: rate,
  output_per_million: rate,
  cache_read_input_per_million: rate.nullable(),
  cache_write_input_per_million: rate.nullable(),
});

const model = z.object({
  model_type: z.literal("text"),
  supported_endpoints: z.array(z.string()),
  reasoning_capability_mode: z.string().nullish(),
  id: z.string().min(1),
  provider_name: z.string().nullable(),
  features: z.array(z.string()),
  supports_reasoning: z.boolean(),
  context_length: z.number().int().positive().nullable(),
  max_output_tokens: z.number().int().positive().nullable(),
  input_per_million: rate,
  output_per_million: rate,
  cache_read_per_million: rate.nullable(),
  cache_write_per_million: rate.nullable(),
  input_token_price_threshold: threshold.nullable(),
  input_per_million_above_threshold: rate.nullable(),
  output_per_million_above_threshold: rate.nullable(),
  above_threshold: tier.nullish(),
  tiers: z.array(contextTier).optional(),
});
type TextQuote = z.infer<typeof model>;
type Model = TextQuote & { batch_variant?: TextQuote; batch_without_base?: boolean };
type CatalogRow = Model | MediaRow;

const catalog = z.object({
  models: z.array(z.object({
    id: z.string().min(1),
    model_type: z.string(),
    supported_endpoints: z.array(z.string()),
    is_visible: z.boolean(),
    zero_data_retention: z.boolean(),
    default_pricing_scope: scope.nullish(),
    pricing_scopes: z.array(z.object({ scope, tiers: z.unknown() })).optional(),
  }).passthrough()).min(1),
});

export async function fetchCheaperInferenceModels(fetcher: (url: string) => Promise<Response> = fetch) {
  const response = await fetcher(URL);
  if (!response.ok) throw new Error(`Cheaper Inference catalog returned HTTP ${response.status}`);
  return response.json();
}

function parseModels(raw: unknown): CatalogRow[] {
  const ids = new Set<string>();
  const text: TextQuote[] = [];
  const media: MediaRow[] = [];
  for (const row of catalog.parse(raw).models) {
    if (!row.is_visible || row.zero_data_retention) continue;
    const quote = row.default_pricing_scope;
    if (quote?.zdr) continue;
    if (row.model_type === "text") {
      const chat = row.supported_endpoints.includes(CHAT);
      const responses = row.supported_endpoints.includes(RESPONSES);
      if (!chat && !responses) continue;
      if (quote && (quote.protocol !== (chat ? "chat_completions" : "responses")
        || quote.pricingVariant !== "default"
        || quote.serviceTier !== (row.id.endsWith("-batch") ? "batch" : "standard"))) continue;
      if (row.id.endsWith("-batch") && !quote) continue;
      const quotes = row.pricing_scopes?.filter(p => isDeepStrictEqual(p.scope, quote));
      if (quotes && quotes.length !== 1) throw new Error(`Missing or ambiguous default quote: ${row.id}`);
      const parsed = model.parse({ ...row, tiers: quotes?.[0]?.tiers });
      if (parsed.tiers) {
        parsed.tiers.sort((a, b) => a.minContext - b.minContext);
        const starts = new Set(parsed.tiers.map(t => t.minContext));
        if (!starts.has(0) || starts.size !== parsed.tiers.length) throw new Error(`Invalid pricing tiers: ${row.id}`);
      }
      if (parsed.above_threshold && parsed.above_threshold.input_token_price_threshold !== parsed.input_token_price_threshold) {
        throw new Error(`Conflicting Cheaper Inference thresholds: ${row.id}`);
      }
      text.push(parsed);
    } else {
      // Keep forward compatibility with new API families lacking a catalog protocol.
      if (!mediaRow.shape.model_type.safeParse(row.model_type).success || quote?.serviceTier !== "standard") continue;
      media.push(mediaRow.parse(row));
    }
    const id = row.id.toLowerCase();
    if (ids.has(id)) throw new Error(`Duplicate Cheaper Inference model: ${row.id}`);
    ids.add(id);
  }
  if (!text.some(r => !r.id.endsWith("-batch")) && !media.length) throw new Error("Cheaper Inference returned no chat or media models");
  return [...withBatchVariants(text, "-batch"), ...media];
}

const aliases: Record<string, string> = { ...audioBases, ...imageBases, ...videoBases };
function canonical(row: CatalogRow) {
  if (row.model_type === "text") return chatBase(row);
  if (Object.hasOwn(aliases, row.id)) return aliases[row.id];
  // The resolver only accepts a bare ID when it is unambiguous across labs.
  return resolveModelMetadataBaseModel(row.id);
}

function variantName(id: string, labName: string) {
  const labels: Record<string, string> = {
    "beam": "Beam (alias)",
    "venice-uncensored-1.2": "Venice Uncensored 1.2",
    "venice-flux-1.1-pro": "FLUX1.1 Pro (Venice Pro)",
    "venice-minimax-h3-enhanced": "MiniMax H3 Enhanced (Venice)",
    "qwen-3-30b": "Qwen3 30B",
    "qwen3-coder-30b-a3b": "Qwen3 Coder 30B A3B",
    "qwen3-vl-instruct": "Qwen3 VL Instruct",
    "nvidia-nemotron-3.5-lightning-30b-a3b": "NVIDIA Nemotron 3.5 Lightning 30B A3B",
    "gpt-5.1-thinking-fast": "GPT-5.1 Thinking Fast",
  };
  if (Object.hasOwn(labels, id)) return labels[id];
  if (id.startsWith("venice-")) return labName + " (Venice)";
  if (id.startsWith("uncensored-")) return labName + " (Uncensored)";
  if (id.startsWith("e2ee-")) return labName + " (E2EE)";
  const variant = id.match(/-(ultrafast|fast|uncensored|abliterated|free|contributor|thinking|heretic|pro|preview|distilled)$/)?.[1];
  if (variant && !labName.toLowerCase().endsWith(variant)) return labName + " (" + variant[0]!.toUpperCase() + variant.slice(1) + ")";
}

function newEntry(row: Model, base: string, lab: LabModelV2, root: string): SyncedV2Model | undefined {
  const capabilities: NonNullable<AuthoredModelV2["capabilities"]> = {};
  let header = `# Prices and context: ${URL} (default quote, USD per million tokens).\n`;
  let api: AuthoredModelV2["api"];
  if (lab.capabilities.reasoning.supported) {
    if (!row.supports_reasoning && !row.features.includes("reasoning")) {
      capabilities.reasoning = { supported: false };
    } else {
      const info = controls(base, root, row);
      if (!info) return;
      capabilities.reasoning = info.reasoning;
      header += info.header;
      if (info.field) api = { "chat-completions": { compatibility: { reasoning_field: info.field } } };
    }
  }
  if (!row.supported_endpoints.includes(CHAT)) {
    api = { responses: { sdk: { aisdk: "@ai-sdk/openai", opencodeai: "@opencode/ai/providers/openai-compatible/responses" } } };
  } else if (lab.type === "video") {
    // Omni accepts a chat request, even when its response is a video.
    api ??= { "chat-completions": {} };
  }
  if (row.features.includes("structured-output")) capabilities.structured_output = true;
  const implicit = row.features.includes("implicit-caching");
  const explicit = row.features.includes("explicit-caching");
  if (implicit || explicit) capabilities.cache = { ...(implicit && { implicit: true }), ...(explicit && { explicit: true }) };
  return {
    id: row.id,
    header,
    v2: {
      schema: 2, base_model: base, name: variantName(row.id, lab.name),
      ...((lab.v2_only || lab.type === "video") && { v2_only: true }),
      ...(Object.keys(capabilities).length && { capabilities }),
      ...(api && { api }),
    },
  };
}

// Only base token prices and the plain long-context band belong to this
// source. Keep hand-authored service tiers, cache TTLs and other modalities.
function prices(row: Model, previous: AuthoredModelV2["cost"], context: number): NonNullable<AuthoredModelV2["cost"]> {
  const input = previous?.text?.input;
  const output = previous?.text?.output;
  const explicit = row.features.includes("explicit-caching");
  const caching = explicit || row.features.includes("implicit-caching");
  function cache(old: CacheCostV2 | undefined, read: number | null, write: number | null, hour?: number | null) {
    const next = { ...old };
    if (caching && read !== null) next.read = read;
    else delete next.read;
    if (explicit && write !== null) {
      if (typeof next.write === "object" || hour != null) {
        const ttls = typeof next.write === "object" ? next.write : {};
        next.write = { ...ttls, "5m": write, ...(hour != null && { "1h": hour }) };
      } else next.write = write;
    } else if (typeof next.write !== "object") delete next.write;
    return Object.keys(next).length ? next : undefined;
  }
  const keep = ({ when }: { when: object }) => {
    const keys = Object.keys(when);
    return !(keys.every(k => k === "context" || k === "batch") && ("context" in when || "batch" in when));
  };
  const inputs = (input?.overrides ?? []).filter(keep);
  const outputs = (output?.overrides ?? []).filter(keep);
  const band = row.above_threshold;
  const gt = row.input_token_price_threshold;
  const aboveInput = band?.input_per_million ?? row.input_per_million_above_threshold;
  const aboveOutput = band?.output_per_million ?? row.output_per_million_above_threshold;
  // A contingent supplier surcharge is not a guaranteed token threshold.
  const plain = !band || band.applies_when === "prompt_tokens_above_threshold";
  if (plain && row.tiers && row.tiers.length > 1) {
    for (const { minContext, rates } of row.tiers.slice(1)) {
      if (minContext > context) continue;
      const when = { context: { gt: minContext - 1 } };
      inputs.push({
        when, price: rates.input_tokens,
        cache: cache(undefined, rates.cache_read_tokens ?? null, rates.cache_write_5m_tokens ?? null, rates.cache_write_1h_tokens),
      });
      outputs.push({ when, price: rates.output_tokens });
    }
  } else if (plain && gt !== null && gt < context) {
    const when = { context: { gt } };
    if (aboveInput !== null) inputs.push({
      when, price: aboveInput,
      cache: cache(undefined, band?.cache_read_input_per_million ?? null, band?.cache_write_input_per_million ?? null),
    });
    if (aboveOutput !== null) outputs.push({ when, price: aboveOutput });
  }
  // Batch and synchronous quotes move independently, even at different context
  // boundaries. Preserve the absolute batch prices as v2-only conditional rates.
  if (row.batch_variant) {
    const batch = prices(row.batch_variant, undefined, Math.min(context, row.batch_variant.context_length ?? Infinity)).text!;
    const condition = { batch: { equals: true } };
    const bi = batch.input!;
    const bo = batch.output!;
    inputs.push({ when: condition, price: bi.price, cache: bi.cache });
    outputs.push({ when: condition, price: bo.price });
    for (const tier of bi.overrides ?? []) inputs.push({ ...tier, when: { ...tier.when, ...condition } });
    for (const tier of bo.overrides ?? []) outputs.push({ ...tier, when: { ...tier.when, ...condition } });
  }
  return {
    ...previous,
    text: {
      input: {
        ...input, price: row.input_per_million,
        cache: cache(input?.cache, row.cache_read_per_million, row.cache_write_per_million, row.tiers?.[0]?.rates.cache_write_1h_tokens),
        overrides: inputs.length ? inputs : undefined,
      },
      output: { ...output, price: row.output_per_million, overrides: outputs.length ? outputs : undefined },
    },
  };
}

function limits(row: Model, lab: LabModelV2["limit"], previous: AuthoredModelV2["limit"]) {
  const limit = { ...previous };
  // The host can narrow a lab window. An optimistic feed value must never
  // expand it, including when refreshing a previously committed override.
  const context = Math.min(row.context_length ?? previous?.context ?? Infinity, lab.context || Infinity);
  if (Number.isFinite(context) && context !== lab.context) limit.context = context;
  else delete limit.context;
  // The feed sometimes echoes context as maximum output. Keep the lab
  // cap unless the host imposes a lower one; never exceed served context.
  const output = Math.min(context, lab.output ?? Infinity, row.max_output_tokens ?? previous?.output ?? Infinity);
  if (Number.isFinite(output) && output !== lab.output) limit.output = output;
  else delete limit.output;
  if (context && lab.input && lab.input > context) limit.input = Math.min(context, previous?.input ?? Infinity);
  return Object.keys(limit).length ? limit : undefined;
}

export const cheaperinference = {
  id: "cheaperinference",
  name: "Cheaper Inference",
  modelsDir: "providers/cheaperinference/models",
  // Supply can disappear for a single poll. Missing IDs are not retirements.
  deleteMissing: false,
  trackMissingModels: false,
  inheritPredecessorCapabilities: false,
  fetchModels: () => fetchCheaperInferenceModels(),
  parseModels,
  sourceID: row => row.id,
  skippedNotice: ids => ids.length ? [`No verified base, controls or protocol for: ${ids.join(", ")}`] : [],
  missingNotice: files => files.length ? [`Kept files absent from the current quote: ${files.join(", ")}`] : [],
  translateModel(row, context): SyncedV2Model | undefined {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(row.id)) return;
    if (row.model_type === "text" && row.batch_without_base) return;
    const old = context.v2?.(row.id);
    // Opaque media aliases use the full provider definition. A catalog price
    // alone is not evidence for mapping them to a particular set of weights.
    if (old && !old.base_model && row.model_type !== "text" && old.type === row.model_type) {
      return translateMedia(row, undefined, old as LabModelV2, old);
    }
    const base = old ? old.base_model : canonical(row);
    if (typeof base !== "string") return;
    const lab = rawLabModel(base) as LabModelV2 | undefined;
    if (!lab) return;
    if (row.model_type !== "text") {
      const result = translateMedia(row, base, lab, old);
      const name = variantName(row.id, lab.name);
      if (result && name && !old?.name && !result.v2.name) result.v2.name = name;
      return result;
    }
    if ((lab.type ?? "chat") !== "chat" && !(lab.type === "video" && row.id.startsWith("gemini-omni-"))) return;
    const entry = old ? { id: row.id, v2: old } : newEntry(row, base, lab, context.catalogRoot ?? ".");
    if (!entry) return;
    const current = entry.v2 as Partial<AuthoredModelV2>;
    const capabilities = { ...current.capabilities };
    if (row.batch_variant) capabilities.batch = true;
    else delete capabilities.batch;
    const limit = limits(row, lab.limit, current.limit);
    return {
      ...entry,
      v2: {
        ...entry.v2,
        capabilities: Object.keys(capabilities).length ? capabilities : undefined,
        cost: prices(row, current.cost, limit?.context ?? (lab.limit.context || Infinity)),
        limit,
      },
    };
  },
} satisfies SyncProvider<CatalogRow>;
