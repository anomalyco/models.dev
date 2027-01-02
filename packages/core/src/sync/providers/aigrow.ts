import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

import { providerModelToV2 } from "../../model-file-v2.js";
import type { CostV2 } from "../../schema-v2.js";
import { modelV2ToV1 } from "../../translate.js";
import type { SyncProvider, SyncedModel } from "../index.js";
import { findPredecessor } from "../inherit.js";
import { exactInputTypes, mimeKind } from "../mime.js";
import { MissingReasoningOptionsError } from "../missing-reasoning-options.js";
import { perTokenToPerMillion } from "./inceptron.js";
import { factorBaseModel, modelMetadata, rawLabModel, resolveModelMetadataBaseModel } from "./openrouter.js";

const API_ENDPOINT = "https://aigrow.gg/v1/models";
const PRICING_ENDPOINT = "https://aigrow.gg/v1/pricing";

const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

// AIGROW sells no free model, so a zero price is a broken answer.
const PerTokenPrice = z.string().regex(/^(0|[1-9]\d*)(\.\d+)?$/).refine((price) => Number(price) > 0, "a price must be above zero");

// USD per token, OpenRouter's dialect. The cache prices are absent on a model
// that bills repeated context as input.
const Prices = z.object({
  prompt: PerTokenPrice,
  completion: PerTokenPrice,
  input_cache_read: PerTokenPrice.optional(),
  input_cache_write: PerTokenPrice.optional(),
}).passthrough();

const ListedModel = z.object({
  id: z.string().max(100).regex(/^[a-z0-9][a-z0-9._-]*$/i),
  architecture: z.object({
    input_modalities: z.array(z.string()).min(1),
    output_modalities: z.array(z.string()).min(1),
  }).passthrough(),
}).passthrough();

export const AigrowModel = ListedModel.extend({
  context_length: z.number().int().positive(),
  pricing: Prices.extend({
    // A prompt above `min_prompt_tokens` bills whole at the entry's rates.
    overrides: z.array(Prices.extend({ min_prompt_tokens: z.number().int().positive() })).optional(),
  }),
  top_provider: z.object({ max_completion_tokens: z.number().int().positive() }).passthrough(),
  supported_parameters: z.array(z.string()).min(1),
  reasoning: z.object({
    mandatory: z.boolean(),
    supported_efforts: z.array(z.enum(EFFORTS)).min(1),
  }).passthrough().optional(),
});

// What the model list leaves out, from the price list: whether the model
// answers now, and the cache every prompt-cache write goes to.
const PricingRow = z.object({
  id: z.string(),
  available: z.boolean(),
  cache_write_ttl: z.enum(["5m", "1h"]),
}).passthrough();

export const AigrowResponse = z.object({
  data: z.array(ListedModel).min(1, "AIGROW returned an empty model list"),
  pricing: z.array(PricingRow),
}).passthrough();

export type AigrowModel = z.infer<typeof AigrowModel> & { status?: z.infer<typeof PricingRow> };

const PRICE_NOTE = `# Prices: USD a buyer pays per 1M tokens, synced from ${API_ENDPOINT}.`;
const CACHE_NOTE = `# Cache: synced from whether ${API_ENDPOINT} prices cache reads for this model.`;

// The TTLs a new Claude file lists. A host that writes to the 1-hour cache takes
// both and bills them alike; one that writes to the 5-minute cache has no other.
const CLAUDE_TTLS = { "5m": ["5m"], "1h": ["5m", "1h"] };
// Copied from providers/anthropic, the same on every Claude this host sells.
const CLAUDE_BREAKPOINTS = { max_breakpoints: 4, targets: ["tools", "system", "messages"], min_tokens: 512 };

// Claude answers on Anthropic Messages too; every other model on Chat
// Completions, the provider's default API: https://aigrow.gg/ai-api/guide
const CLAUDE_APIS = {
  messages: {
    base_url: "https://aigrow.gg/v1",
    sdk: { aisdk: "@ai-sdk/anthropic", opencodeai: "@opencode/ai/providers/anthropic-compatible" },
  },
  "chat-completions": {},
};

export const aigrow = {
  id: "aigrow",
  name: "AIGROW",
  modelsDir: "providers/aigrow/models",
  // One bad answer must not remove reviewed files: a model that leaves the list
  // is kept and reported, and a human removes it.
  deleteMissing: false,
  // translateModel returns each file's own header, less the lines a sync made stale.
  authoritativeHeaders: true,
  sourceID(model) {
    return model.id;
  },
  missingModelID(model) {
    // An unavailable model needs no issue: a later sync creates it once it answers.
    return model.status?.available ? model.id : undefined;
  },
  skippedNotice(ids) {
    return ids.length === 0 ? [] : [`AIGROW models not created (no lab file under models/, or not available in ${PRICING_ENDPOINT}): ${ids.join(", ")}`];
  },
  missingNotice(paths) {
    return paths.length === 0 ? [] : [`AIGROW files with no text model in the list (image models are hand-authored), kept for review: ${paths.join(", ")}`];
  },
  async fetchModels() {
    const [list, prices] = await Promise.all([API_ENDPOINT, PRICING_ENDPOINT].map(async (endpoint) => {
      const response = await fetch(endpoint, { signal: AbortSignal.timeout(30_000) });
      if (!response.ok) throw new Error(`AIGROW request to ${endpoint} failed: ${response.status} ${response.statusText}`);
      return response.json() as Promise<Record<string, unknown>>;
    }));
    return { ...list, pricing: prices!.models };
  },
  parseModels(raw) {
    // Image models have no v1 entry and a price shape of their own, so their files stay hand-authored.
    const { data, pricing } = AigrowResponse.parse(raw);
    const status = new Map(pricing.map((row) => [row.id, row]));
    return data
      .filter((model) => model.architecture.output_modalities.includes("text"))
      .map((model) => ({ ...AigrowModel.parse(model), status: status.get(model.id) }));
  },
  translateModel(model, context) {
    const authored = context.authored(model.id);
    const doc = context.v2?.(model.id);
    if (authored === undefined || doc === undefined) return createModel(model, this.modelsDir);

    // An existing file's limits, inputs, reasoning controls and flags come from
    // probes its header records, so only what the list prices is synced.
    const cost = textCost(model.pricing, doc.cost as CostV2 | undefined);
    const current = (doc.capabilities as { cache?: unknown } | undefined)?.cache;
    const cache = cacheKinds(model, current);
    let header = context.header?.(model.id) ?? "";
    if (!isDeepStrictEqual(cost, doc.cost)) header = header.replace(/^# Prices:.*$/m, PRICE_NOTE);
    if (!isDeepStrictEqual(cache, current)) header = header.replace(/^# Cache:.*$/m, CACHE_NOTE);
    const v1 = modelV2ToV1({ ...doc, cost, id: model.id }) as { cost?: unknown };
    return {
      id: model.id,
      model: { ...authored, cost: v1.cost } as SyncedModel,
      header,
      v2Set: { cost, "capabilities.cache": cache },
    };
  },
} satisfies SyncProvider<AigrowModel>;

function createModel(model: AigrowModel, modelsDir: string) {
  if (!model.status?.available) return undefined;
  const baseModel = resolveModelMetadataBaseModel(model.id)
    // Lab files spell Claude versions with dashes.
    ?? resolveModelMetadataBaseModel(model.id.replaceAll(".", "-"));
  if (baseModel === undefined) return undefined;
  const claude = baseModel.startsWith("anthropic/");

  const efforts = [...(model.reasoning?.supported_efforts ?? [])].sort((a, b) => EFFORTS.indexOf(a) - EFFORTS.indexOf(b));
  const reasons = modelMetadata(baseModel).reasoning === true;
  if (reasons && efforts.length === 0) {
    throw new MissingReasoningOptionsError(model.id, "AIGROW lists no reasoning levels for it");
  }
  // Which request field switches it off is not in the list.
  if (reasons && model.reasoning?.mandatory === false && !efforts.includes("none")) {
    throw new MissingReasoningOptionsError(model.id, "reasoning can be switched off, but not by an effort level; author the toggle by hand");
  }

  const accepts = (parameter: string) => model.supported_parameters.includes(parameter);
  const limit = { context: model.context_length, output: model.top_provider.max_completion_tokens };
  const v2 = providerModelToV2(factorBaseModel(baseModel, {
    tool_call: accepts("tools"),
    structured_output: accepts("structured_outputs"),
    reasoning_options: reasons ? [{ type: "effort", values: efforts }] : undefined,
    limit,
  }, limit)) as Record<string, any>;
  // OpenRouter's dialect calls a PDF `file`.
  const input = model.architecture.input_modalities.map((kind) => kind === "file" ? "pdf" : kind);
  const labInput = (rawLabModel(baseModel)?.modalities as { input: string[] }).input;
  if (!isDeepStrictEqual(new Set(input), new Set(labInput.map(mimeKind)))) {
    v2.modalities = { input: exactInputTypes(baseModel)(input), output: ["text"] };
  }
  // A model the lab keeps out of v1 stays out on this host too.
  if (rawLabModel(baseModel)?.v2_only === true) v2.v2_only = true;
  // Claude's cache is stated here and not left to the runner, which would copy the previous Claude's TTLs. Any other
  // model takes the previous model's, minimum included, or states the bare kind when there is none to copy.
  const ttl = CLAUDE_TTLS[model.status.cache_write_ttl];
  const cached = model.pricing.input_cache_read !== undefined;
  if (!cached) v2.capabilities = { ...v2.capabilities, cache: false };
  else if (claude) v2.capabilities = { ...v2.capabilities, cache: { explicit: { ttl, ...CLAUDE_BREAKPOINTS } } };
  else if (!inheritsCache(v2, modelsDir)) v2.capabilities = { ...v2.capabilities, cache: { implicit: true } };
  if (claude) v2.api = CLAUDE_APIS;
  v2.cost = textCost(model.pricing, undefined, claude ? ttl : undefined);
  return {
    id: model.id,
    v2,
    header: [
      `# Created by bun models:sync aigrow from ${API_ENDPOINT}.`,
      PRICE_NOTE,
      ...(claude && cached ? [`# Cache: every write goes to the ${ttl.at(-1)} cache, from the price list's cache_write_ttl; breakpoints, targets and minimum as on this host's other Claude files.`] : []),
      ...(reasons ? [`# Effort: ${claude ? "output_config.effort (Messages) and " : ""}reasoning_effort = ${efforts.join("|")}.`] : []),
    ].join("\n") + "\n",
  };
}

/** Whether the runner finds a previous model in the new file's family with cache kinds to copy. */
function inheritsCache(doc: Record<string, any>, modelsDir: string) {
  const files = readdirSync(modelsDir)
    .filter((file) => file.endsWith(".toml"))
    .map((file) => [file, Bun.TOML.parse(readFileSync(path.join(modelsDir, file), "utf8"))] as [string, Record<string, any>]);
  const bases = [doc, ...files.map(([, file]) => file)].flatMap((file) => typeof file.base_model === "string" ? [file.base_model] : []);
  const labs = Object.fromEntries(bases.map((base) => [base, modelMetadata(base)]));
  const cache = (findPredecessor(doc, files, labs, "chat-completions")?.doc.capabilities as { cache?: unknown } | undefined)?.cache;
  return cache !== null && typeof cache === "object";
}

/** The file's cache kinds, kept while the list prices cache reads; `false` once it does not. */
function cacheKinds(model: AigrowModel, current: unknown) {
  if (model.pricing.input_cache_read === undefined) return false;
  return current !== null && typeof current === "object" ? current : { implicit: true };
}

/** The cost table with every text price from the list. A cache write has one price whatever its TTL. */
function textCost(pricing: AigrowModel["pricing"], current?: CostV2, ttls?: string[]): CostV2 {
  const written = current?.text?.input?.cache?.write;
  if (written !== null && typeof written === "object") ttls = Object.keys(written);
  const input = (prices: z.infer<typeof Prices>) => {
    const price = perTokenToPerMillion(prices.prompt);
    if (prices.input_cache_read === undefined) return { price };
    const write = prices.input_cache_write === undefined ? undefined : perTokenToPerMillion(prices.input_cache_write);
    return {
      price,
      cache: {
        read: perTokenToPerMillion(prices.input_cache_read),
        ...(write !== undefined && { write: ttls === undefined ? write : Object.fromEntries(ttls.map((ttl) => [ttl, write])) }),
      },
    };
  };
  const output = (prices: z.infer<typeof Prices>) => ({ price: perTokenToPerMillion(prices.completion) });
  const withOverrides = <Side>(side: (prices: z.infer<typeof Prices>) => Side) => ({
    ...side(pricing),
    ...(pricing.overrides !== undefined && {
      overrides: pricing.overrides.map((tier) => ({ when: { context: { gt: tier.min_prompt_tokens } }, ...side(tier) })),
    }),
  });
  return { ...current, text: { input: withOverrides(input), output: withOverrides(output) } } as CostV2;
}
