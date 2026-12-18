import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

import type { AuthoredModelV2, CacheCostV2, LabModelV2 } from "../../schema-v2.js";
import type { SyncProvider, SyncedV2Model } from "../index.js";
import { rawLabModel, resolveModelMetadataBaseModel } from "./openrouter.js";

const URL = "https://api.cheaperinference.com/public/models";
const CHAT = "/v1/chat/completions";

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
type Model = z.infer<typeof model>;

const catalog = z.object({
  models: z.array(z.object({
    id: z.string().min(1),
    model_type: z.string(),
    supported_endpoints: z.array(z.string()),
    is_visible: z.boolean(),
    zero_data_retention: z.literal(false),
    default_pricing_scope: scope.nullish(),
    pricing_scopes: z.array(z.object({ scope, tiers: z.unknown() })).optional(),
  }).passthrough()).min(1),
});

export async function fetchCheaperInferenceModels(fetcher: (url: string) => Promise<Response> = fetch) {
  const response = await fetcher(URL);
  if (!response.ok) throw new Error(`Cheaper Inference catalog returned HTTP ${response.status}`);
  return response.json();
}

function parseModels(raw: unknown) {
  const ids = new Set<string>();
  const rows = catalog.parse(raw).models
    .filter(row => row.is_visible && row.model_type === "text" && row.supported_endpoints.includes(CHAT))
    .filter(({ default_pricing_scope: quote }) => !quote || (
      quote.protocol === "chat_completions" && quote.serviceTier === "standard"
      && quote.pricingVariant === "default" && !quote.zdr
    ))
    .map(row => {
      const id = row.id.toLowerCase();
      if (ids.has(id)) throw new Error(`Duplicate Cheaper Inference model: ${row.id}`);
      ids.add(id);
      const quotes = row.pricing_scopes?.filter(p => isDeepStrictEqual(p.scope, row.default_pricing_scope));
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
      return parsed;
    });
  if (!rows.length) throw new Error("Cheaper Inference returned no chat models");
  return rows;
}

const labs: Record<string, string> = {
  "z.ai": "zhipuai", moonshot: "moonshotai", "moonshot ai": "moonshotai",
  spacexai: "xai", "mistral ai": "mistral", "liquid ai": "liquid",
};

// Only a real lab file with the same ID (allowing punctuation differences)
// can seed a new file. Never strip a release date, -fast, -batch or -free.
function canonical(row: Model) {
  const name = row.provider_name?.toLowerCase();
  const lab = name && (labs[name] ?? name);
  const id = row.id.replace(/^claude-([a-z]+)-(\d+)\.(\d+)/, "claude-$1-$2-$3");
  const base = (lab && resolveModelMetadataBaseModel(`${lab}/${id}`)) || resolveModelMetadataBaseModel(id);
  if (base && base.split("/").at(-1)?.toLowerCase() === id.toLowerCase()) return base;
}

// Some labs serve a dated model under a moving alias. Only take controls
// from that alias while its file still points at precisely this lab model.
function controls(base: string, root: string) {
  const [lab, id] = base.split("/");
  if (!lab || !id) return;
  const candidates = [id];
  if (lab === "deepseek") candidates.push("deepseek-flash", "deepseek-v4-flash", "deepseek-v4-pro");
  for (const candidate of candidates) {
    const file = path.join(root, "providers", lab, "models", `${candidate}.toml`);
    if (!existsSync(file)) continue;
    const source = readFileSync(file, "utf8");
    const peer = Bun.TOML.parse(source) as Partial<AuthoredModelV2>;
    if ((peer.base_model ?? `${lab}/${candidate}`) !== base) continue;
    const reasoning = peer.capabilities?.reasoning;
    if (!reasoning?.supported) continue;
    // A native toggle or budget needs a corresponding wire control on
    // this relay. Leave unfamiliar ones for a reviewed, hand-authored file.
    const toggle = lab === "alibaba" ? "enable_thinking = true|false"
      : lab === "anthropic" ? source.match(/^# Toggle: (thinking\.type = [a-z|]+)/m)?.[1]
      : ["deepseek", "zhipuai", "moonshotai"].includes(lab) ? "thinking.type = enabled|disabled"
      : undefined;
    if (reasoning.toggle && !toggle) continue;
    if (reasoning.budget && !["anthropic", "alibaba"].includes(lab)) continue;
    const field = peer.api?.["chat-completions"]?.compatibility?.reasoning_field;
    return {
      reasoning, field,
      header: `# Reasoning controls: providers/${lab}/models/${candidate}.toml\n`
        + (reasoning.toggle ? `# Toggle: ${toggle}\n` : ""),
    };
  }
}

function newEntry(row: Model, base: string, lab: LabModelV2, root: string): SyncedV2Model | undefined {
  const capabilities: NonNullable<AuthoredModelV2["capabilities"]> = {};
  let header = `# Prices and context: ${URL} (default quote, USD per million tokens).\n`;
  let api: AuthoredModelV2["api"];
  if (lab.capabilities.reasoning.supported) {
    if (!row.supports_reasoning && !row.features.includes("reasoning")) {
      capabilities.reasoning = { supported: false };
    } else {
      const info = controls(base, root);
      if (!info) return;
      capabilities.reasoning = info.reasoning;
      header += info.header;
      if (info.field) api = { "chat-completions": { compatibility: { reasoning_field: info.field } } };
    }
  }
  if (row.features.includes("structured-output")) capabilities.structured_output = true;
  const implicit = row.features.includes("implicit-caching");
  const explicit = row.features.includes("explicit-caching");
  if (implicit || explicit) capabilities.cache = { ...(implicit && { implicit: true }), ...(explicit && { explicit: true }) };
  return {
    id: row.id,
    header,
    v2: {
      schema: 2, base_model: base,
      ...(lab.v2_only && { v2_only: true }),
      ...(Object.keys(capabilities).length && { capabilities }),
      ...(api && { api }),
    },
  };
}

// Only base token prices and the plain long-context band belong to this
// source. Keep hand-authored service tiers, cache TTLs and other modalities.
function prices(row: Model, previous: AuthoredModelV2["cost"]) {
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
  const keep = ({ when }: { when: object }) => !("context" in when && Object.keys(when).length === 1);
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
      if (minContext > (row.context_length ?? Infinity)) continue;
      const when = { context: { gt: minContext - 1 } };
      inputs.push({
        when, price: rates.input_tokens,
        cache: cache(undefined, rates.cache_read_tokens ?? null, rates.cache_write_5m_tokens ?? null, rates.cache_write_1h_tokens),
      });
      outputs.push({ when, price: rates.output_tokens });
    }
  } else if (plain && gt !== null && gt < (row.context_length ?? Infinity)) {
    const when = { context: { gt } };
    if (aboveInput !== null) inputs.push({
      when, price: aboveInput,
      cache: cache(undefined, band?.cache_read_input_per_million ?? null, band?.cache_write_input_per_million ?? null),
    });
    if (aboveOutput !== null) outputs.push({ when, price: aboveOutput });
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
  const context = row.context_length ?? previous?.context ?? lab.context;
  if (context !== lab.context) limit.context = context;
  else delete limit.context;
  // The feed sometimes echoes context as maximum output. Keep the lab
  // cap unless the host imposes a lower one; never exceed served context.
  const output = Math.min(context ?? Infinity, lab.output ?? Infinity, row.max_output_tokens ?? previous?.output ?? Infinity);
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
  skippedNotice: ids => ids.length ? [`No verified chat lab or controls for: ${ids.join(", ")}`] : [],
  missingNotice: files => files.length ? [`Kept files absent from the current quote: ${files.join(", ")}`] : [],
  translateModel(row, context): SyncedV2Model | undefined {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(row.id)) return;
    const old = context.v2?.(row.id);
    const base = old ? old.base_model : canonical(row);
    if (typeof base !== "string") return;
    const lab = rawLabModel(base) as LabModelV2 | undefined;
    if (!lab || (lab.type ?? "chat") !== "chat" || !lab.modalities.output.includes("text")) return;
    const entry = old ? { id: row.id, v2: old } : newEntry(row, base, lab, context.catalogRoot ?? ".");
    if (!entry) return;
    const current = entry.v2 as Partial<AuthoredModelV2>;
    return {
      ...entry,
      v2: {
        ...entry.v2,
        cost: prices(row, current.cost),
        limit: limits(row, lab.limit, current.limit),
      },
    };
  },
} satisfies SyncProvider<Model>;
