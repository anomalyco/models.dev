import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";

import type { SyncProvider, SyncedV2Model } from "../index.js";
import { keepAuthoredFlags } from "../inherit.js";

// Edgee's public model catalog: no key, the same response for every caller.
// Contract: https://www.edgee.ai/docs/api-reference/console-api-model-catalog
const API_ENDPOINT = "https://api.edgee.app/v1/models";
const ROOT = path.join(import.meta.dir, "..", "..", "..", "..", "..");
const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
const MIN_MODELS = 50;

const Tier = z.object({
  threshold_tokens: z.number().int().positive(),
  input_token_cost_per_million: z.number().nonnegative().optional(),
  output_token_cost_per_million: z.number().nonnegative().optional(),
  cached_input_token_cost_per_million: z.number().nonnegative().optional(),
  cache_creation_input_token_cost_per_million: z.number().nonnegative().optional(),
  cache_creation_5m_input_token_cost_per_million: z.number().nonnegative().optional(),
  cache_creation_1h_input_token_cost_per_million: z.number().nonnegative().optional(),
}).passthrough();
const Route = Tier.omit({ threshold_tokens: true }).extend({
  context_max_size: z.number().int().nonnegative(),
  max_output_tokens: z.number().int().positive().optional(),
  byok_required: z.boolean().optional(),
  // Required: an older catalog without it would make app-subscription routes look servable.
  passthrough_only: z.boolean(),
  pricing_tiers: z.array(Tier).optional(),
}).passthrough();
export const EdgeeModel = z.object({
  author_id: z.string().min(1),
  model_id: z.string().min(1),
  active: z.boolean(),
  status: z.literal("deprecated").optional(),
  reasoning_efforts: z.array(z.string()).optional(),
  input_modalities: z.array(z.string()),
  output_modalities: z.array(z.string()),
  providers: z.record(Route),
}).passthrough();

export type EdgeeModel = z.infer<typeof EdgeeModel>;
type Route = z.infer<typeof Route>;
type Tier = z.infer<typeof Tier>;

// Edgee author → models.dev lab, where they differ.
const LABS: Record<string, string> = { qwen: "alibaba", zai: "zhipuai" };
// The author's own API, when Edgee names the route differently from the author.
const FIRST_PARTY_ROUTES: Record<string, string[]> = {
  google: ["google_gemini"],
  qwen: ["alibaba_cloud"],
  moonshotai: ["moonshot"],
  nvidia: ["nvidia_nim"],
};
// Edgee IDs whose lab model has another name. Other hosts use the same parents for these IDs.
const BASE_MODEL_ALIASES: Record<string, string> = {
  "google/gemma-4-31b": "google/gemma-4-31b-it",
  "google/gemma-4-e2b": "google/gemma-4-E2B-it",
  "meta/llama-3-1-70b-instruct": "meta/llama-3.1-70b-instruct",
  "meta/llama-3-1-8b-instruct": "meta/llama-3.1-8b-instruct",
  "meta/llama-3-3-70b-instruct": "meta/llama-3.3-70b-instruct",
  "meta/llama-3.1-8b-instruct-turbo": "meta/llama-3.1-8b-instruct",
  "meta/llama-3.3-70b-instruct-turbo": "meta/llama-3.3-70b-instruct",
  "minimax/minimax-m3": "minimax/MiniMax-M3",
  "minimax/minimax-m4": "minimax/MiniMax-M4",
  "mistral/ministral-3-3b": "mistral/ministral-3-3b-instruct-2512",
  "mistral/ministral-3-8b": "mistral/ministral-3-8b-instruct-2512",
  "mistral/ministral-3-14b": "mistral/ministral-3-14b-instruct-2512",
  "mistral/mistral-large-3-675b-instruct": "mistral/mistral-large-2512",
  "mistral/mistral-medium-3.5-128b": "mistral/mistral-medium-2604",
  "nvidia/nemotron-nano-12b-v2": "nvidia/nemotron-nano-12b-v2-vl",
  "nvidia/nemotron-nano-3-30b": "nvidia/nemotron-3-nano-30b-a3b",
  "qwen/qwen2.5-7b-instruct-turbo": "alibaba/qwen2.5-7b-instruct",
  "xai/grok-4.20": "xai/grok-4.20-0309-reasoning",
  "xai/grok-4.20-non-reasoning": "xai/grok-4.20-0309-non-reasoning",
  "xai/grok-4.20-multi-agent": "xai/grok-4.20-multi-agent-0309",
};
// Not synced. Bedrock-alias IDs that duplicate a synced ID for the same lab model (`deepseek/v3.2` is
// `deepseek/deepseek-v3.2` on another route), Meta's Contributor variants (retired 2026-12-16), and
// models that have no lab file yet.
const NOT_SYNCED = new Set([
  "deepseek/v3.1", "deepseek/v3.2", "google/gemma-4-26b-a4b", "google/gemma-4-26b-a4b-it-maas",
  "mistral/ministral-3-3b-instruct", "mistral/ministral-3-8b-instruct", "mistral/ministral-3-14b-instruct",
  "nvidia/nemotron-super-3-120b", "qwen/qwen3-235b-a22b-2507", "qwen/qwen3-32b-dense",
  "qwen/qwen3-next-80b-a3b", "qwen/qwen3-vl-235b-a22b",
  "meta/muse-spark-1.2-contributor", "meta/muse-spark-1.3-contributor",
  "abliteration/abliterated-model", "abliteration/abliterated-model-large-flash",
  "abliteration/abliterated-model-large-v2", "zai/glm-4.5-airx", "zai/glm-4.5-x", "zai/glm-5.2-turbo",
  "meta/llama-3-8b-instruct", "meta/llama-3-70b-instruct",
]);

const idOf = (model: EdgeeModel) => `${model.author_id}/${model.model_id}`;

export const edgee = {
  id: "edgee",
  name: "Edgee",
  modelsDir: "providers/edgee/models",
  authoritativeHeaders: true,
  // The catalog states no mid-conversation or tool details; keepAuthoredFlags keeps hand-set ones.
  inheritPredecessorCapabilities: false,
  sourceID: idOf,
  missingModelID: (model) => (NOT_SYNCED.has(idOf(model)) || !servable(model) ? undefined : idOf(model)),
  fetchModels: () => fetch(API_ENDPOINT).then((response) => {
    if (!response.ok) throw new Error(`Edgee catalog request failed: ${response.status} ${response.statusText}`);
    return response.json();
  }),
  parseModels: (raw) => {
    const data = z.array(EdgeeModel).parse(raw);
    // A degraded catalog response would otherwise mark every Edgee file for deletion.
    if (data.length < MIN_MODELS) throw new Error(`Edgee catalog listed ${data.length} models (fewer than ${MIN_MODELS}); refusing to treat it as complete`);
    return data;
  },
  translateModel: (model, context) => {
    const id = idOf(model);
    const current = context.v2?.(id);
    const built = buildEdgeeModel(model, typeof current?.base_model === "string" ? current.base_model : undefined);
    if (built === undefined) return undefined;
    const { doc, header } = keepAuthoredFlags(built.v2, current, built.header, context.header?.(id));
    return { ...built, v2: doc, ...(header === "" ? {} : { header }) };
  },
} satisfies SyncProvider<EdgeeModel>;

/** Routes Edgee itself serves: not limited to a caller's own subscription or credential. */
export function eligibleRoutes(model: EdgeeModel): [string, Route][] {
  return Object.entries(model.providers)
    .filter(([, route]) => !route.passthrough_only && !route.byok_required && route.context_max_size > 0);
}

const servable = (model: EdgeeModel) => model.active && model.output_modalities.includes("text") && eligibleRoutes(model).length > 0;

/**
 * The route whose prices and limits a model publishes: the author's own API when Edgee has it,
 * else the cheapest eligible route by input plus output price (ties by route name).
 */
export function selectEdgeeRoute(model: EdgeeModel): { name: string; route: Route; firstParty: boolean } | undefined {
  const routes = eligibleRoutes(model);
  for (const name of [model.author_id, ...(FIRST_PARTY_ROUTES[model.author_id] ?? [])]) {
    const own = routes.find(([route]) => route === name);
    if (own) return { name, route: own[1], firstParty: true };
  }
  const total = (route: Route) => (route.input_token_cost_per_million ?? 0) + (route.output_token_cost_per_million ?? 0);
  const cheapest = routes.sort(([a, x], [b, y]) => total(x) - total(y)
    || (x.input_token_cost_per_million ?? 0) - (y.input_token_cost_per_million ?? 0) || a.localeCompare(b))[0];
  return cheapest && { name: cheapest[0], route: cheapest[1], firstParty: false };
}

export function resolveEdgeeBaseModel(model: EdgeeModel): string | undefined {
  const alias = BASE_MODEL_ALIASES[idOf(model)];
  if (alias !== undefined) return alias;
  const lab = LABS[model.author_id] ?? model.author_id;
  const dir = path.join(ROOT, "models", lab);
  if (!existsSync(dir)) return undefined;
  const file = readdirSync(dir).find((name) => name.toLowerCase() === `${model.model_id.toLowerCase()}.toml`);
  return file && `${lab}/${file.slice(0, -".toml".length)}`;
}

export function buildEdgeeModel(model: EdgeeModel, existingBase?: string): SyncedV2Model | undefined {
  if (NOT_SYNCED.has(idOf(model)) || !servable(model)) return undefined;
  const base = existingBase ?? resolveEdgeeBaseModel(model);
  const selected = selectEdgeeRoute(model);
  if (base === undefined || selected === undefined) return undefined;
  const labFile = readToml(path.join(ROOT, "models", `${base}.toml`));
  if (labFile === undefined) return undefined;
  const { route, firstParty } = selected;

  const header = [`# Price, context and output: Edgee model catalog ${API_ENDPOINT}, ${firstParty ? `${model.author_id} route` : "lowest-priced route"}`];
  const capabilities: Record<string, unknown> = {};
  const efforts = EFFORTS.filter((level) => model.reasoning_efforts?.includes(level));
  if (labFile.capabilities?.reasoning?.supported === true) {
    capabilities.reasoning = efforts.length > 0 ? { supported: true, effort: efforts } : { supported: true };
    if (efforts.length > 0) header.push(`# Effort: reasoning_effort = ${efforts.join("|")} (Edgee catalog reasoning_efforts)`);
  }
  if ((route.cached_input_token_cost_per_million ?? 0) > 0) capabilities.cache = { implicit: true };

  const context = route.context_max_size;
  const output = Math.min(route.max_output_tokens ?? labFile.limit?.output ?? context, context);
  const limit = clean({
    context: context === labFile.limit?.context ? undefined : context,
    output: output === labFile.limit?.output ? undefined : output,
  });
  const omit = typeof labFile.limit?.input === "number" && labFile.limit.input > context ? ["limit.input"] : undefined;

  // Retirement: Edgee's catalog status (set once the retirement day has passed), or the lab's API marking it deprecated when that is the route served.
  const [lab, ...name] = base.split("/");
  const labHost = firstParty ? readToml(path.join(ROOT, "providers", lab!, "models", `${name.join("/")}.toml`)) : undefined;
  const status = model.status === "deprecated" || labHost?.status === "deprecated" ? "deprecated" : undefined;

  const v2 = clean({
    schema: 2,
    base_model: base,
    base_model_omit: omit,
    status,
    capabilities: clean(capabilities),
    cost: cost(route),
    limit,
    modalities: narrowedInput(model.input_modalities, labFile),
  });
  return { id: idOf(model), v2, header: header.join("\n") };
}

function cost(route: Route) {
  const tiers = (route.pricing_tiers ?? []).toSorted((a, b) => a.threshold_tokens - b.threshold_tokens);
  const input = (rates: Tier | Route, fallback?: Route) => clean({
    price: round(rates.input_token_cost_per_million ?? fallback?.input_token_cost_per_million ?? 0),
    cache: cache(rates, fallback),
  });
  const when = (tier: Tier) => ({ context: { gt: tier.threshold_tokens } });
  return {
    text: {
      input: clean({
        ...input(route),
        overrides: tiers.length === 0 ? undefined : tiers.map((tier) => ({ when: when(tier), ...input(tier, route) })),
      }),
      output: clean({
        price: round(route.output_token_cost_per_million ?? 0),
        overrides: tiers.length === 0 ? undefined : tiers.map((tier) => ({
          when: when(tier),
          price: round(tier.output_token_cost_per_million ?? route.output_token_cost_per_million ?? 0),
        })),
      }),
    },
  };
}

// A tier's omitted rates keep the route's base rate.
function cache(rates: Tier | Route, fallback?: Route) {
  const rate = (key: keyof Tier & keyof Route) => {
    const value = (rates[key] as number | undefined) || (fallback?.[key] as number | undefined);
    return value ? round(value) : undefined;
  };
  const read = rate("cached_input_token_cost_per_million");
  const fiveMinutes = rate("cache_creation_5m_input_token_cost_per_million");
  const oneHour = rate("cache_creation_1h_input_token_cost_per_million");
  const single = rate("cache_creation_input_token_cost_per_million") ?? fiveMinutes;
  const write = fiveMinutes && oneHour ? { "5m": fiveMinutes, "1h": oneHour } : single;
  return clean({ read, write });
}

// Edgee lists coarse kinds (text, image, video). When a route takes fewer than the lab file, keep the lab's
// MIME types for the kinds Edgee accepts.
function narrowedInput(edgee: string[], labFile: Record<string, any>) {
  const kind = (type: string) => (type.startsWith("application/") ? "pdf" : type.split("/")[0]!);
  const labInput: string[] = labFile.modalities?.input ?? ["text"];
  const accepted = new Set(edgee);
  if (labInput.every((type) => accepted.has(kind(type)))) return undefined;
  return { input: labInput.filter((type) => accepted.has(kind(type))), output: labFile.modalities?.output ?? ["text"] };
}

// The catalog's per-million floats carry binary noise (0.7020000000000001).
const round = (value: number) => Math.round(value * 1e6) / 1e6;

function readToml(file: string): Record<string, any> | undefined {
  return existsSync(file) ? Bun.TOML.parse(readFileSync(file, "utf8")) as any : undefined;
}
function clean<T extends Record<string, unknown>>(value: T) {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined
    && !(typeof item === "object" && item !== null && !Array.isArray(item) && Object.keys(item).length === 0))) as T;
}
