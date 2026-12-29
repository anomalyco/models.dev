import { z } from "zod";

import type { SyncedModel, SyncProvider } from "../index.js";
import { MissingReasoningOptionsError } from "../missing-reasoning-options.js";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { buildOpenRouterModel, modelMetadata, rawLabModel, resolveModelMetadataBaseModel, type OpenRouterModel } from "./openrouter.js";

// TrustedRouter serves OpenRouter's model ids and catalog shape, so models
// translate through the OpenRouter builder and resolve the same lab bases.
const API_ENDPOINT = "https://api.trustedrouter.com/v1/models";
const ROUTE_PREFIX = "trustedrouter/";

const Efforts = z.array(z.enum(["max", "xhigh", "high", "medium", "low", "minimal", "none"]));

export const TrustedRouterModel = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  created: z.number(),
  // Embedding, video and decision rows can omit token context and prices.
  context_length: z.number().int().positive().nullish(),
  architecture: z.object({
    input_modalities: z.array(z.string()),
    output_modalities: z.array(z.string()),
  }).passthrough(),
  pricing: z.object({
    prompt: z.string().optional(),
    completion: z.string().optional(),
    input_cache_read: z.string().optional(),
    input_cache_write: z.string().optional(),
  }).passthrough(),
  top_provider: z.object({
    context_length: z.number().nullable(),
    max_completion_tokens: z.number().nullable(),
  }).passthrough(),
  supported_parameters: z.array(z.string()),
  // Published only where OpenRouter has reasoning metadata for the id and every
  // route honors reasoning controls. Absent does not mean "no caller control":
  // it means TrustedRouter states nothing. An empty list means on/off only.
  reasoning: z.object({
    mandatory: z.boolean(),
    supported_efforts: Efforts.nullable().optional(),
    // OpenRouter's flag for a thinking-token budget (reasoning.max_tokens). The
    // catalog does not publish it (2026-12-19); it is read when it does.
    supports_max_tokens: z.boolean().optional(),
  }).passthrough().optional(),
  trustedrouter: z.object({
    route_kind: z.string().nullish(),
    internal_only: z.boolean().nullish(),
    configuration_hidden: z.boolean().nullish(),
    synthetic_monitor: z.boolean().nullish(),
    // The row's default route, which names its entry in `media.pricing.routes`.
    provider: z.string().nullish(),
    // Present on rows also served by a media endpoint; read by mediaImages,
    // leniently, so an unexpected shape never fails the catalog.
    media: z.unknown(),
  }).passthrough().nullish(),
}).passthrough();

// The public catalog lists about 1,000 rows (2026-12-18). Absence deletes a
// generated file, so a response under 300 rows is treated as truncated, not
// as a mass retirement (the NEAR AI sync guards the same way).
export const MIN_LIVE_MODELS = 300;

export const TrustedRouterResponse = z.object({
  data: z.array(TrustedRouterModel).min(1, "TrustedRouter returned an empty catalog; refusing to remove local models"),
}).passthrough().refine(
  (response) => new Set(response.data.map((model) => model.id)).size === response.data.length,
  "TrustedRouter returned duplicate model IDs",
);

export type TrustedRouterModel = z.infer<typeof TrustedRouterModel>;

// Public, tool-capable text models. Internal, hidden and monitor rows are not
// for customers.
function publicChatModel(model: TrustedRouterModel) {
  return publicChatRow(model) && !incompleteRow(model);
}

function publicChatRow(model: TrustedRouterModel) {
  const meta = model.trustedrouter;
  if (meta?.internal_only || meta?.configuration_hidden || meta?.synthetic_monitor) return false;
  return model.supported_parameters.includes("tools")
    && model.architecture.input_modalities.includes("text")
    && model.architecture.output_modalities.includes("text");
}

// A row the catalog still lists but without a context length or a token price.
// That is missing metadata, not a retirement, so it never deletes a file.
function incompleteRow(model: TrustedRouterModel) {
  return model.context_length == null || model.pricing.prompt === undefined || model.pricing.completion === undefined;
}

function toOpenRouterShape(model: TrustedRouterModel, baseModel: string, budget = false): OpenRouterModel {
  // The catalog publishes no output cap, so the lab's output limit stands.
  const labOutput = (modelMetadata(baseModel).limit as { output?: number } | undefined)?.output ?? null;
  const reasoning = model.reasoning === undefined ? undefined : {
    mandatory: model.reasoning.mandatory,
    // OpenRouter reads null as every effort, and an empty list would publish an
    // empty effort control; TrustedRouter's empty or null list means on/off only.
    supported_efforts: model.reasoning.supported_efforts?.length ? model.reasoning.supported_efforts : undefined,
    // A budget is published only on the catalog's flag or a live probe.
    supports_max_tokens: budget || undefined,
  };
  return {
    id: model.id,
    name: displayName(model, baseModel),
    created: model.created,
    hugging_face_id: null,
    knowledge_cutoff: null,
    context_length: model.context_length!,
    architecture: {
      // Lab order (text first), so the MIME mapping below lines up with the v1 list.
      input_modalities: labDocumentedKinds(model.architecture.input_modalities, labMimeList(baseModel))
        .sort((a, b) => kindRank(a) - kindRank(b)),
      output_modalities: model.architecture.output_modalities,
    },
    pricing: {
      prompt: model.pricing.prompt!,
      completion: model.pricing.completion!,
      input_cache_read: model.pricing.input_cache_read,
      input_cache_write: model.pricing.input_cache_write,
    },
    top_provider: {
      context_length: model.top_provider.context_length,
      // A lab output cap never exceeds this row's context.
      max_completion_tokens:
        model.top_provider.max_completion_tokens ?? (labOutput === null ? null : Math.min(labOutput, model.context_length!)),
    },
    supported_parameters: supportedParameters(model, baseModel),
    reasoning,
  };
}

// The catalog's `name` is sometimes not a display name: an upstream route ID
// (`@cf/qwen/...`, `Qwen/Qwen2.5-72B-Instruct`), the bare model ID, or a name
// that ends with the serving host ("Kimi K3 Fast on Fireworks"). The host
// suffix and surrounding spaces are dropped, and an ID falls back to the lab's
// name, so the file inherits it instead of overriding it.
export function displayName(model: Pick<TrustedRouterModel, "id" | "name">, baseModel: string) {
  const name = model.name.replace(/^[^:]+:\s+/, "").trim().replace(/\s+on [A-Z][\w.-]*$/, "");
  if (!name.includes("/") && name !== model.id.split("/").slice(1).join("/")) return name;
  const lab = (modelMetadata(baseModel) as { name?: unknown }).name;
  return typeof lab === "string" ? lab : name;
}

const REASONING_PARAMETERS = ["reasoning", "include_reasoning", "reasoning_effort"];

// A model that publishes no reasoning controls and whose lab says it does not
// reason only passes `reasoning` through; it is not a reasoner.
function supportedParameters(model: TrustedRouterModel, baseModel: string) {
  return model.reasoning === undefined && labDoesNotReason(baseModel)
    ? model.supported_parameters.filter((name) => !REASONING_PARAMETERS.includes(name))
    : model.supported_parameters;
}

// The OpenRouter builder reads a model as a reasoner when it takes either field.
function takesReasoning(model: TrustedRouterModel, baseModel: string) {
  const params = supportedParameters(model, baseModel);
  return params.includes("reasoning") || params.includes("include_reasoning");
}

// Why a reasoner's controls are not stated affirmatively, or undefined when they
// are. A row without a `reasoning` object states nothing. A mandatory object
// with no efforts is an always-on claim only when the row also refuses an
// effort; one that takes `reasoning_effort` (o3, Gemini 2.5 Pro) contradicts it.
export function unstatedReasoningControls(model: TrustedRouterModel, baseModel: string) {
  if (!takesReasoning(model, baseModel)) {
    // The OpenRouter builder would write a non-reasoner. A row that omits the
    // reasoning fields states nothing, so it never overrides a lab that reasons.
    return labReasons(baseModel)
      ? "TrustedRouter's row omits reasoning, but the lab model reasons; manual authoring is needed"
      : undefined;
  }
  if (model.reasoning === undefined) {
    return "TrustedRouter publishes no reasoning controls for this reasoning model; manual authoring is needed";
  }
  if (model.reasoning.mandatory && !model.reasoning.supported_efforts?.length
    && model.supported_parameters.includes("reasoning_effort")) {
    return "TrustedRouter lists no efforts but accepts reasoning_effort, so always-on is not established; manual authoring is needed";
  }
  // OpenAI's API takes reasoning_effort on every o-series model, so a mandatory
  // object with no efforts there (o3-pro) is a gap in the metadata, not always-on.
  if (model.reasoning.mandatory && !model.reasoning.supported_efforts?.length && /^openai\/o\d/.test(baseModel)) {
    return "TrustedRouter lists no efforts for this OpenAI o-series model, whose API takes reasoning_effort, so always-on is not established; manual authoring is needed";
  }
  return undefined;
}

// Live probes of POST https://api.trustedrouter.com/v1/chat/completions, the
// evidence AGENTS.md asks for where the catalog states nothing (or contradicts
// itself) about reasoning. Each model got a request with no reasoning fields,
// reasoning.enabled = false, reasoning.enabled = true, every reasoning.effort the
// lab or same-id peers list, and an invalid effort ("banana"), and reasoning was
// read from usage.completion_tokens_details.reasoning_tokens and the returned
// reasoning text. The object below stands in for the row's `reasoning` object:
// - toggle: reasoning.enabled = false returned no reasoning while the default or
//   reasoning.enabled = true returned it. Efforts are not published where the
//   invalid effort was accepted too and token use did not follow the level.
// - efforts: the provider validated reasoning.effort (the invalid value came back
//   400/422 naming the accepted values), so the field reaches it; `none` is listed
//   only where it returned no reasoning.
// - always-on (mandatory, no efforts): reasoning came back on every request,
//   reasoning.enabled = false was ignored or rejected, and an invalid effort was
//   accepted with no change in reasoning, so the caller has no toggle or effort
//   (a thinking-token budget is probed separately, in PROBED_BUDGET).
// Models whose probes were inconclusive or failed to route stay held back. A
// probe applies only while the row is unstated or contradictory: when the
// catalog states well-formed controls, they are used instead.
export const PROBED = "2026-11-24";
type Effort = z.infer<typeof Efforts>[number];
export interface ProbedReasoning {
  mandatory: boolean;
  supported_efforts?: Effort[];
  /** What the probe showed, for the file header. */
  note: string;
}
const TOGGLE = (route: string): ProbedReasoning => ({
  mandatory: false,
  note: `reasoning.enabled = false returned no reasoning and reasoning.enabled = true returned reasoning (routed to ${route}); `
    + "efforts are not published: an invalid effort was accepted and reasoning did not follow the level",
});
const ALWAYS_ON = (route: string, off = "reasoning.enabled = false still returned reasoning"): ProbedReasoning => ({
  mandatory: true,
  note: `Always-on: reasoning came back on every request (routed to ${route}); ${off}, and an invalid effort was accepted with no change`,
});
export const PROBED_REASONING: Record<string, ProbedReasoning> = {
  "deepseek/deepseek-v3.1": TOGGLE("deepinfra"),
  "deepseek/deepseek-v4-flash-0731-fast": TOGGLE("venice"),
  "deepseek/deepseek-v4-pro-0423": TOGGLE("deepinfra"),
  "deepseek/deepseek-v4.1-flash-fast": TOGGLE("baseten"),
  "moonshotai/kimi-k3-fast": TOGGLE("fireworks"),
  "nvidia/nemotron-3.5-super-vl-120b-a12b": TOGGLE("baseten"),
  "qwen/qwen3-omni-30b-a3b-thinking": TOGGLE("novita"),
  "qwen/qwen3-vl-plus": TOGGLE("novita"),
  "qwen/qwen3.5-flash": TOGGLE("atlas-cloud"),
  "qwen/qwen3.5-plus": TOGGLE("atlas-cloud"),
  "qwen/qwen3.7-plus": TOGGLE("atlas-cloud"),
  "z-ai/glm-5.2-fast": TOGGLE("baseten"),
  "z-ai/glm-5.3-fast": TOGGLE("baseten"),
  "openai/o3": {
    mandatory: true,
    supported_efforts: ["high", "medium", "low"],
    note: "reasoning.enabled = false returned 400 (\"this model cannot turn reasoning off\"); low, medium and high were accepted and an "
      + "invalid effort returned OpenAI's 400 listing the accepted values (routed to openai; this route reports no reasoning token count)",
  },
  "mistralai/mistral-large-4": {
    mandatory: true,
    supported_efforts: ["high", "medium", "low"],
    note: "low, medium and high were accepted with reasoning returned; none and an invalid effort returned Mistral's 422 listing "
      + "high, low and medium, and reasoning.enabled = false was rejected (routed to mistral)",
  },
  "inception/mercury-3": {
    mandatory: false,
    supported_efforts: ["high", "medium", "low", "none"],
    note: "none returned no reasoning and low, medium and high returned reasoning; an invalid effort returned Inception's 400 "
      + "listing instant, low, medium and high; reasoning.enabled = false was ignored, so there is no separate toggle (routed to inception)",
  },
  "qwen/qwen3.6-flash": {
    mandatory: false,
    supported_efforts: ["xhigh", "high", "medium", "low", "minimal", "none"],
    note: "none and minimal returned no reasoning and low to xhigh returned reasoning; an invalid effort and max returned Alibaba's 400 "
      + "listing none, minimal, low, medium, high and xhigh; reasoning.enabled = false was ignored, so there is no separate toggle (routed to alibaba)",
  },
  "qwen/qwen3.7-flash": {
    mandatory: false,
    supported_efforts: ["xhigh", "high", "medium", "low", "minimal", "none"],
    note: "none and minimal returned no reasoning and low to xhigh returned reasoning; an invalid effort and max returned Alibaba's 400 "
      + "listing none, minimal, low, medium, high and xhigh; reasoning.enabled = false was ignored, so there is no separate toggle (routed to alibaba)",
  },
  "aion-labs/aion-2.0": ALWAYS_ON("aion-labs"),
  "aion-labs/aion-3.0": ALWAYS_ON("aion-labs"),
  "aion-labs/aion-3.0-mini": ALWAYS_ON("aion-labs"),
  "deepseek/deepseek-v4.1-flash-1017-fast": ALWAYS_ON("nebius", "reasoning.enabled = false and effort none still returned reasoning"),
  "google/gemini-2.5-pro": ALWAYS_ON("google-vertex"),
  "minimax/minimax-m2": ALWAYS_ON("amazon-bedrock"),
  "moonshotai/kimi-k2-thinking": ALWAYS_ON("amazon-bedrock and novita"),
  "moonshotai/kimi-k2.7-code": ALWAYS_ON("azure"),
  "moonshotai/kimi-k2.7-code-highspeed": ALWAYS_ON("kimi", "reasoning.enabled = false and effort none returned 400 (\"only type=enabled is allowed for this model\")"),
  "openai/gpt-oss-safeguard-120b": ALWAYS_ON("tinfoil"),
  "qwen/qwen3.6-35b-a3b": ALWAYS_ON("parasail"),
  "stepfun/step-3.5-flash-2603": ALWAYS_ON("stepfun"),
  "zai-org/glm-4.5-air": ALWAYS_ON("novita"),
  "zai-org/glm-4.5v": ALWAYS_ON("novita"),
  "zai-org/glm-4.6": ALWAYS_ON("novita", "reasoning.enabled = false and effort none still returned reasoning"),
  "zai-org/glm-4.6v": ALWAYS_ON("novita"),
  "zai-org/glm-4.7": ALWAYS_ON("novita"),
  "zai-org/glm-5": ALWAYS_ON("novita", "reasoning.enabled = false and effort none still returned reasoning"),
};

// reasoning.max_tokens is OpenRouter's thinking-token budget. The catalog's
// `reasoning` object has no budget field and the docs do not say which routes
// take one, so a budget is published only from the catalog's
// `supports_max_tokens` flag, should it appear, or from a live probe recorded
// here. Each probed model got the same prompt with no reasoning fields, with
// reasoning.max_tokens = 1024 and with reasoning.max_tokens = 8192, and
// usage.completion_tokens_details.reasoning_tokens was compared:
// - honored: reasoning tokens followed the budget, so `budget` is published,
//   without bounds (no host named any and none were probed). Claude Opus 4.6's
//   route reports no reasoning token count: there a budget returned reasoning
//   text where a request without one returned none, and the gateway sends the
//   value to Anthropic as thinking.budget_tokens;
// - not honored: reasoning ran past the budget or did not follow it, so the
//   file stays without a budget and its header records the result.
// One request per variant. A model in neither place publishes no budget and
// says nothing about one.
export const PROBED_BUDGET_DATE = "2026-12-19";
export interface ProbedBudget {
  honored: boolean;
  min?: number;
  max?: number;
  /** What the probe showed, for the file header. */
  note: string;
}
export const PROBED_BUDGET: Record<string, ProbedBudget> = {
  "google/gemini-2.5-pro": {
    honored: true,
    note: "reasoning_tokens were 4,856 with no reasoning fields, 692 with reasoning.max_tokens = 1024 and 6,446 with 8192 "
      + "(one request each); bounds were not probed",
  },
  "qwen/qwen3.8-flash": {
    honored: true,
    note: "reasoning_tokens were 2,212 with no reasoning fields, exactly 1,024 with reasoning.max_tokens = 1024 and 958 with 8192 "
      + "(one request each); bounds were not probed",
  },
  "anthropic/claude-opus-4.6": {
    honored: true,
    note: "this route reports no reasoning token count; no reasoning text came back with no reasoning fields, and reasoning text "
      + "well under the budget came back with reasoning.max_tokens = 1024 and 8192 (one request each); the gateway sends the value "
      + "to Anthropic as thinking.budget_tokens; bounds were not probed",
  },
  "qwen/qwen3.7-flash": {
    honored: false,
    note: "not honored: reasoning_tokens were 16,330 with no reasoning fields, 21,073 with reasoning.max_tokens = 1024 and 16,958 "
      + "with 8192 (one request each)",
  },
  "nvidia/nemotron-3-super-120b-a12b": {
    honored: false,
    note: "not honored: reasoning_tokens were 1,117 with no reasoning fields, 1,381 with reasoning.max_tokens = 1024 and 1,197 "
      + "with 8192 (one request each)",
  },
  "nvidia/nemotron-3-ultra-550b-a55b": {
    honored: false,
    note: "not honored as a budget: no reasoning came back with no reasoning fields; reasoning.max_tokens = 1024 turned reasoning on "
      + "and it ran to the request's output limit (1,824 reasoning_tokens), and 8192 returned 1,446 (one request each)",
  },
};

// The row with a probed `reasoning` object in place of the catalog's. A row
// that omitted the reasoning fields takes `reasoning`, as the probe showed.
export function withProbedReasoning(model: TrustedRouterModel, probe: ProbedReasoning): TrustedRouterModel {
  return {
    ...model,
    reasoning: { mandatory: probe.mandatory, supported_efforts: probe.supported_efforts },
    supported_parameters: model.supported_parameters.includes("reasoning")
      ? model.supported_parameters
      : [...model.supported_parameters, "reasoning"],
  };
}

// OpenAI GPT-5 and later (not gpt-oss). AGENTS.md asks every host file for these
// models to state which custom-tool (freeform) formats each API accepts, from host
// docs or a probe. TrustedRouter documents neither, so a model is left for hand
// authoring unless it is in FREEFORM_REJECTED below.
export const GPT5_FREEFORM_UNSTATED =
  "TrustedRouter documents no custom-tool (freeform) formats for this GPT-5+ model; manual authoring is needed";
// Probed on Chat Completions (the only API these files list) per AGENTS.md: one
// custom tool per format (text, regex ZZ[0-9]{3}, the same grammar in lark) with
// tool_choice "required". Each returned 501 not_supported_in_alpha on
// tools[0].type from the router, so `freeform` is left out. All 21 models below
// were probed, including openai/gpt-5-pro, which was priced at $15.825 per million
// input tokens. The pro models priced above $20 per million input tokens
// (openai/gpt-5.2-pro, gpt-5.4-pro and gpt-5.5-pro) were not probed: they are not
// in the set and stay held back.
export const FREEFORM_REJECTED = new Set([
  "openai/gpt-5", "openai/gpt-5-mini", "openai/gpt-5-nano", "openai/gpt-5-pro", "openai/gpt-5.1", "openai/gpt-5.2",
  "openai/gpt-5.3-codex", "openai/gpt-5.4", "openai/gpt-5.4-mini", "openai/gpt-5.4-nano", "openai/gpt-5.5",
  "openai/gpt-5.6-luna", "openai/gpt-5.6-sol", "openai/gpt-5.6-terra", "openai/gpt-6-astra", "openai/gpt-6-luna",
  "openai/gpt-6-sol", "openai/gpt-6.1-sol", "openai/gpt-6.1-terra", "openai/gpt-6.2-astra", "openai/gpt-6.2-sol",
]);
export function isGpt5Plus(baseModel: string) {
  const major = /^openai\/gpt-(\d+)/.exec(baseModel)?.[1];
  return major !== undefined && Number(major) >= 5;
}

// TrustedRouter's prompt-caching guide: providers cache prompt prefixes
// automatically, and Anthropic content-block cache_control is preserved.
// A row that prices cache reads caches; Anthropic models cache only with
// explicit markers, as on other relays.
const CACHE_DOCS = "https://trustedrouter.com/docs/prompt-caching";
export function trustedRouterCache(model: TrustedRouterModel, baseModel: string) {
  if (model.pricing.input_cache_read === undefined) return undefined;
  return baseModel.startsWith("anthropic/") ? { explicit: true } : { implicit: true };
}

// A chat row that is also an image model carries `trustedrouter.media`: the
// media endpoint that serves it (`/v1/images`, POST {api}/images, the request
// path in TrustedRouter's OpenAPI document) and what that endpoint bills, per
// route, e.g. on google/gemini-nano-banana-3 (2026-12-20):
//   routes["google-ai-studio"] = [
//     { billable: "input_text", unit: "token", cost_usd: 1.5825e-06 },
//     { billable: "output_image", unit: "image", variant: "1k", cost_usd: 0.035448 },
//     { billable: "output_image", unit: "image", variant: "2k", cost_usd: 0.053172 }]
// It becomes an `[api.images]` table next to Chat Completions and a per-image
// `[cost.image.output]`:
// - Route: the row's own `trustedrouter.provider` when `routes` lists it, else
//   the only route listed. Several routes with none named by the row publish
//   no image price.
// - Price: the `output_image` entries, which must all be per image. The base
//   price is the entry without a variant, else the one whose variant is the
//   `resolution` parameter's default, else a lone entry when the block states
//   no default. Every other variant becomes an override keyed on `resolution`,
//   spelled as the parameter's enum spells it ("2K") and in the enum's order;
//   a variant that repeats another or the base (in any letter case) is not
//   keyable.
// - `input_text` restates the row's prompt price and is not read. Other
//   billables are not mapped.
// Anything else (another endpoint, another currency, a per-token or unkeyable
// image entry, a shape this does not parse) is left out and reported in a
// notice; the chat file is written as it would be without the block. Rows
// that are not chat rows are out of scope and never reach this.
const MediaPrice = z.object({
  billable: z.string(),
  unit: z.string(),
  variant: z.string().nullish(),
  cost_usd: z.number().nonnegative(),
}).passthrough();
const Media = z.object({
  endpoint: z.string(),
  parameters: z.object({
    resolution: z.object({ values: z.array(z.string()).nullish(), default: z.string().nullish() }).passthrough().nullish(),
  }).passthrough().nullish(),
  pricing: z.object({
    currency: z.string(),
    routes: z.record(z.string(), z.array(MediaPrice)),
  }).passthrough().nullish(),
}).passthrough();
const IMAGES_ENDPOINT = "/v1/images";
const IMAGES_API = {
  "chat-completions": {},
  // TrustedRouter posts image requests to {api}/images, not OpenAI's /images/generations.
  images: { path: "/images", sdk: { opencodeai: "@opencode/ai/providers/openai-compatible/images" } },
};
// The file's API tables once the row no longer names the images endpoint: the
// images table goes, and with it the empty Chat Completions table written next
// to it, which only restates the provider's default API.
function withoutImagesApi(current: unknown) {
  if (current === null || typeof current !== "object" || !("images" in current)) return current;
  const { images: _, ...rest } = current as Record<string, unknown>;
  const [only, ...more] = Object.entries(rest);
  if (only === undefined) return undefined;
  const bare = more.length === 0 && only[0] === "chat-completions" && JSON.stringify(only[1]) === "{}";
  return bare ? undefined : rest;
}
export interface MediaImages {
  /** The file's API tables, when the block names the images endpoint. */
  api?: typeof IMAGES_API;
  /** `cost.image`, when the block states a per-image output price this can key. */
  cost?: { output: { unit: "image"; price: number; overrides?: { when: { resolution: { equals: string } }; price: number }[] } };
  route?: string;
  notices: string[];
}
export function mediaImages(model: TrustedRouterModel): MediaImages | undefined {
  const raw = model.trustedrouter?.media;
  if (raw == null) return undefined;
  const skipped = (reason: string, api?: typeof IMAGES_API): MediaImages =>
    ({ api, notices: [`${model.id}: trustedrouter.media ${api ? "prices" : "block"} not synced: ${reason}`] });
  const parsed = Media.safeParse(raw);
  if (!parsed.success) return skipped("the block is not in the shape this sync reads");
  const media = parsed.data;
  if (media.endpoint !== IMAGES_ENDPOINT) return skipped(`endpoint ${JSON.stringify(media.endpoint)} is not mapped`);
  const api = structuredClone(IMAGES_API);
  if (media.pricing == null) return skipped("it states no pricing", api);
  if (media.pricing.currency !== "USD") return skipped(`prices are in ${media.pricing.currency}, not USD`, api);
  const routes = Object.keys(media.pricing.routes).sort();
  const named = model.trustedrouter?.provider;
  const route = named != null && routes.includes(named) ? named : routes.length === 1 ? routes[0] : undefined;
  if (route === undefined) return skipped(`the row's route is not among the ${routes.length} priced routes`, api);
  const images = media.pricing.routes[route]!.filter((entry) => entry.billable === "output_image");
  if (images.length === 0) return skipped(`route ${route} states no output_image price`, api);
  if (images.some((entry) => entry.unit !== "image")) return skipped(`route ${route} prices output images in a unit other than per image`, api);
  const resolution = media.parameters?.resolution;
  const same = (a: string, b: string | null | undefined) => b != null && a.toLowerCase() === b.toLowerCase();
  const base = images.find((entry) => entry.variant == null)
    ?? images.find((entry) => same(entry.variant!, resolution?.default))
    // A lone price is the base only when no default says it is for another resolution.
    ?? (images.length === 1 && resolution?.default == null ? images[0] : undefined);
  if (base === undefined) return skipped(`route ${route} has no output_image price for the default resolution`, api);
  const overrides: NonNullable<NonNullable<MediaImages["cost"]>["output"]["overrides"]> = [];
  for (const entry of images) {
    if (entry === base) continue;
    const value = entry.variant == null ? undefined : resolution?.values?.find((name) => same(name, entry.variant));
    if (value === undefined || same(value, base.variant) || overrides.some((override) => override.when.resolution.equals === value)) {
      return skipped(`route ${route} has an output_image variant that is not one distinct resolution value`, api);
    }
    overrides.push({ when: { resolution: { equals: value } }, price: entry.cost_usd });
  }
  // Enum order, so a reordered pricing list does not rewrite the file.
  const order = (override: (typeof overrides)[number]) => resolution!.values!.indexOf(override.when.resolution.equals);
  overrides.sort((a, b) => order(a) - order(b));
  return {
    api,
    route,
    cost: { output: { unit: "image", price: base.cost_usd, ...(overrides.length === 0 ? {} : { overrides }) } },
    notices: [],
  };
}

// `{ implicit = true }` or `{ explicit = true }` alone: what this sync writes.
function bareCacheKind(value: unknown) {
  if (value === null || typeof value !== "object") return false;
  const entries = Object.entries(value);
  return entries.length === 1 && (entries[0]![0] === "implicit" || entries[0]![0] === "explicit") && entries[0]![1] === true;
}

export const trustedrouter = {
  id: "trustedrouter",
  name: "TrustedRouter",
  modelsDir: "providers/trustedrouter/models",
  // The header states each file's reasoning wire fields, so it follows the model.
  authoritativeHeaders: true,
  fetchModels: fetchTrustedRouterModels,
  parseModels(raw) {
    return TrustedRouterResponse.parse(raw).data;
  },
  sourceID(model) {
    return model.id.startsWith(ROUTE_PREFIX) || publicChatModel(model) ? model.id : undefined;
  },
  // A listed row without a context length or token prices is never created and
  // keeps an existing file as written. It is reported here, file or not, so a row
  // with no file is not skipped silently (sourceID leaves it out of the skip list,
  // whose reasons do not apply to it).
  sourceNotices(models) {
    const ids = models
      .filter((model) => !model.id.startsWith(ROUTE_PREFIX) && publicChatRow(model) && incompleteRow(model))
      .map((model) => model.id);
    return ids.length === 0 ? [] : [
      `${ids.length} TrustedRouter models are listed without a context length or token prices: no file is created from such a row, and an existing file is kept as written.`,
      `Incomplete remote IDs: ${ids.map((id) => `\`${id}\``).join(", ")}`,
    ];
  },
  // A public chat row with no lab base to inherit from is not written. Where a
  // file already exists for it (a standalone file for a model only this host
  // serves), the skip is not a retirement: the file is kept and one deduped
  // missing-model issue asks for the lab metadata. A row with no file opens no
  // issue: the catalog lists hundreds of models with no lab file, and they are
  // listed in skippedNotice.
  missingModelID(model, context) {
    if (model.id.startsWith(ROUTE_PREFIX) || !publicChatModel(model)) return undefined;
    const existing = context?.existing(model.id);
    if (existing === undefined) return undefined;
    return (existing.base_model ?? resolveModelMetadataBaseModel(model.id) ?? openRouterBaseModel(model.id)) === undefined
      ? model.id
      : undefined;
  },
  skippedNotice(ids) {
    return ids.length === 0 ? [] : [
      `${ids.length} TrustedRouter models were skipped: no lab metadata in models/ to use as base_model, or a TrustedRouter route without an authored file.`,
      `Skipped remote IDs: ${ids.map((id) => `\`${id}\``).join(", ")}`,
    ];
  },
  translateModel(model, context) {
    // trustedrouter/* routes (auto, zdr, e2e, ...) are TrustedRouter's own
    // routing aliases with no lab identity: while listed, authored files are
    // kept as written and new routes are left for hand authoring. A route
    // the catalog stops listing is removed like any other model.
    if (model.id.startsWith(ROUTE_PREFIX)) {
      const authored = context.authored(model.id);
      return authored === undefined ? undefined : { id: model.id, model: authored as SyncedModel, keepHeader: true };
    }
    if (!publicChatRow(model)) return undefined;
    if (incompleteRow(model)) {
      // Still listed, so the model is served: an existing file is kept as
      // written, header included. No file is created from the row. Both cases
      // are reported in sourceNotices.
      const authored = context.authored(model.id);
      return authored === undefined ? undefined : { id: model.id, model: authored as SyncedModel, keepHeader: true };
    }
    const existing = context.existing(model.id);
    const baseModel = existing?.base_model ?? resolveModelMetadataBaseModel(model.id) ?? openRouterBaseModel(model.id);
    if (baseModel === undefined) return undefined;
    // Only controls written on this provider count. Resolved lab defaults
    // do not establish which controls the gateway actually accepts.
    const authored = context.authored(model.id);
    const controls = authored?.reasoning_options;
    const gpt5 = isGpt5Plus(baseModel);
    const manualGPT = gpt5 && !FREEFORM_REJECTED.has(model.id);
    if (manualGPT && (controls === undefined || !context.header?.(model.id)?.trim())) {
      throw new MissingReasoningOptionsError(model.id, GPT5_FREEFORM_UNSTATED);
    }
    const unstated = unstatedReasoningControls(model, baseModel);
    const probe = unstated === undefined ? undefined : PROBED_REASONING[model.id];
    const manualReasoning = unstated !== undefined && probe === undefined;
    if (manualReasoning && controls === undefined) throw new MissingReasoningOptionsError(model.id, unstated);
    const row = probe === undefined ? model : withProbedReasoning(model, probe);
    // The catalog's own flag wins; a probe stands in while it states nothing.
    const statedBudget = model.reasoning?.supports_max_tokens;
    const probedBudget = statedBudget === undefined && !manualReasoning && !manualGPT ? PROBED_BUDGET[model.id] : undefined;
    const budget = row.reasoning !== undefined && (statedBudget === true || probedBudget?.honored === true);
    const labInput = labMimeList(baseModel);
    const labOutputMime = labMimeList(baseModel, "output");
    const built = buildOpenRouterModel(toOpenRouterShape(row, baseModel, budget), existing, baseModel);
    if (probedBudget?.honored && (probedBudget.min !== undefined || probedBudget.max !== undefined)) {
      built.reasoning_options = built.reasoning_options?.map((option) => option.type === "budget_tokens"
        ? { ...option, ...(probedBudget.min === undefined ? {} : { min: probedBudget.min }), ...(probedBudget.max === undefined ? {} : { max: probedBudget.max }) }
        : option);
    }
    if (manualReasoning || manualGPT) {
      // Missing wire parameters would otherwise generate reasoning=false.
      // An explicit empty list means always-on, and is also authoritative.
      built.reasoning = authored?.reasoning ?? true;
      built.reasoning_options = controls;
    }
    const options = built.reasoning_options ?? [];
    const efforts = options.find((option) => option.type === "effort");
    const cache = trustedRouterCache(model, baseModel);
    const media = mediaImages(model);
    return {
      id: model.id,
      model: built,
      keepHeader: manualReasoning || manualGPT,
      notices: media?.notices.length ? media.notices : undefined,
      v2Set: {
        // The images endpoint and its per-image price follow the row's media
        // block, and go when the row stops stating them.
        api: media?.api ?? withoutImagesApi,
        "cost.image": media?.cost,
        // A model the lab keeps out of v1 is kept out on this host too. The flag
        // is only ever added: publishing a model to v1 is a maintainer's call,
        // so a file stays v2_only if its lab file later drops the flag.
        ...(rawLabModel(baseModel)?.v2_only === true ? { v2_only: true } : {}),
        // Input and output kinds map to the lab's exact MIME entries.
        modalities: (current: unknown) => labMimeModalities(current, labInput, labOutputMime),
        // The catalog says a model caches but not how in detail (TTLs, breakpoints),
        // so a file's cache kinds are kept and otherwise filled from the row. When
        // the row stops pricing cache reads, the bare kind this sync wrote goes
        // with the price and the header line; authored details are kept.
        "capabilities.cache": (current: unknown) => {
          if (cache !== undefined) return current !== null && typeof current === "object" ? current : cache;
          return bareCacheKind(current) ? undefined : current;
        },
      },
      header: "# Generated by bun models:sync trustedrouter from https://api.trustedrouter.com/v1/models.\n"
        + "# Prices are USD per million tokens; lab facts are inherited via base_model.\n"
        + (options.some((option) => option.type === "toggle") ? "# Toggle: reasoning.enabled = true|false\n" : "")
        + (efforts && "values" in efforts ? `# Effort: reasoning.effort = ${efforts.values.join("|")}\n` : "")
        + (options.some((option) => option.type === "budget_tokens") ? "# Budget: reasoning.max_tokens = <thinking tokens>\n" : "")
        + (probedBudget === undefined ? "" : probedBudget.honored
          ? `# Budget probed live ${PROBED_BUDGET_DATE} on POST https://api.trustedrouter.com/v1/chat/completions: ${probedBudget.note}.\n`
          : `# No budget: reasoning.max_tokens probed live ${PROBED_BUDGET_DATE} on POST https://api.trustedrouter.com/v1/chat/completions: ${probedBudget.note}.\n`)
        + (probe !== undefined
          ? `# Reasoning probed live ${PROBED} on POST https://api.trustedrouter.com/v1/chat/completions: ${probe.note}.\n`
          : model.reasoning === undefined || manualReasoning ? "" :
          "# Reasoning controls are TrustedRouter's published `reasoning` object (OpenRouter's request shape): OpenRouter's\n"
          + "# efforts for the model, narrowed to what the gateway honors on every route (https://trustedrouter.com/docs).\n")
        + (probe === undefined && !manualReasoning && model.reasoning?.mandatory && options.length === 0 && takesReasoning(model, baseModel)
          ? "# Always-on: the object marks reasoning mandatory with no efforts, and the row does not take reasoning_effort.\n"
          : "")
        + (gpt5 && !manualGPT
          ? `# tools.freeform left out: Chat Completions, the only API listed, rejects custom tools. Text, regex ZZ[0-9]{3} and lark custom tools each returned 501 not_supported_in_alpha on tools[0].type (live ${PROBED} on this model).\n`
          : "")
        + (media?.api === undefined ? "" :
          `# Images: POST https://api.trustedrouter.com${IMAGES_ENDPOINT}, from the row's trustedrouter.media block.\n`
          + (media.cost === undefined ? ""
            : `# cost.image.output is that block's per-image price on the ${media.route} route.\n`
              + "# cost.text.output is the row's pricing.completion as published, the only output token price the catalog states;\n"
              + "# the media block prices output per image and states no text output price.\n"))
        + (cache === undefined ? "" : "explicit" in cache
          ? `# Cache: explicit; Anthropic cache_control breakpoints pass through to the provider (${CACHE_DOCS}).\n`
          : `# Cache: implicit; the selected provider caches prompt prefixes automatically (${CACHE_DOCS}).\n`)
        + "# Mid-conversation: system_updates, effort_updates and tools.updates are unset; TrustedRouter documents none of them.\n",
    };
  },
} satisfies SyncProvider<TrustedRouterModel>;

// Same ids as OpenRouter: when the lab name doesn't resolve directly, reuse the
// base_model OpenRouter's entry for the id already points at.
const OPENROUTER_MODELS = path.resolve(import.meta.dir, "../../../../../providers/openrouter/models");
function openRouterBaseModel(id: string) {
  const file = path.resolve(OPENROUTER_MODELS, `${id}.toml`);
  // A remote ID never reads outside OpenRouter's directory.
  if (!file.startsWith(OPENROUTER_MODELS + path.sep) || !existsSync(file)) return undefined;
  const base = (Bun.TOML.parse(readFileSync(file, "utf8")) as { base_model?: unknown }).base_model;
  return typeof base === "string" ? base : undefined;
}


// The catalog lists generic input kinds (`image`, `pdf`, ...). Use the lab's
// exact MIME entries for each kind TrustedRouter serves, and inherit the lab's
// list when it is the same. A kind the lab does not document is dropped: the
// row alone is not evidence the model accepts it.
const KIND_PREFIX: Record<string, (mime: string) => boolean> = {
  text: (mime) => mime === "text",
  image: (mime) => mime.startsWith("image"),
  pdf: (mime) => mime === "pdf" || mime === "application/pdf",
  // OpenRouter's catalog shape spells document input `file`; it is PDF input,
  // as openrouter.ts's modalities() reads it.
  file: (mime) => mime === "pdf" || mime === "application/pdf",
  audio: (mime) => mime.startsWith("audio"),
  video: (mime) => mime.startsWith("video"),
};
export function labDocumentedKinds(kinds: string[], lab: string[] | undefined) {
  return lab === undefined ? [...kinds] : kinds.filter((kind) => lab.some((mime) => KIND_PREFIX[kind]?.(mime)));
}
// The kind of one input entry: a generic kind from the catalog, or a MIME type
// already written in the file (an update starts from the file's list).
function inputKind(value: string) {
  if (KIND_PREFIX[value] !== undefined) return value;
  return Object.keys(KIND_PREFIX).find((kind) => kind !== "file" && KIND_PREFIX[kind]!(value));
}
export function labMimeInput(current: unknown, lab: string[] | undefined) {
  if (!Array.isArray(current) || lab === undefined) return current;
  const kinds = current.flatMap((value) => {
    const kind = typeof value === "string" ? inputKind(value) : undefined;
    return kind === undefined ? [] : [kind];
  });
  const input = lab.filter((mime) => kinds.some((kind) => KIND_PREFIX[kind]?.(mime)));
  return input.length === lab.length && input.every((value, index) => value === lab[index]) ? undefined : input;
}

// Both lists of a file's [modalities] table, mapped with labMimeInput. A list that
// matches the lab is written out in full while the other list differs (the table
// needs both); when both match, the table is left out and the lab's is inherited.
export function labMimeModalities(current: unknown, labInput: string[] | undefined, labOutput: string[] | undefined) {
  if (current === null || typeof current !== "object") return current;
  const table = current as { input?: unknown; output?: unknown };
  const input = labMimeInput(table.input, labInput);
  const output = labMimeInput(table.output, labOutput);
  if (input === undefined && output === undefined) return undefined;
  return { ...table, input: input ?? labInput ?? table.input, output: output ?? labOutput ?? table.output };
}

const KIND_ORDER = ["text", "image", "pdf", "audio", "video"];
function kindRank(kind: string) {
  const index = KIND_ORDER.indexOf(kind === "file" ? "pdf" : kind);
  return index === -1 ? KIND_ORDER.length : index;
}

// The lab file's own input or output list, with MIME types (modelMetadata gives v1 kinds).
const LAB_MODELS = path.join(import.meta.dir, "../../../../../models");
function labMimeList(baseModel: string, direction: "input" | "output" = "input") {
  const file = path.join(LAB_MODELS, `${baseModel}.toml`);
  if (!existsSync(file)) return undefined;
  const lab = Bun.TOML.parse(readFileSync(file, "utf8")) as { modalities?: { input?: unknown; output?: unknown } };
  const list = lab.modalities?.[direction];
  return Array.isArray(list) && list.every((value) => typeof value === "string") ? list as string[] : undefined;
}

export async function fetchTrustedRouterModels(fetcher: typeof fetch = fetch) {
  // The catalog is public; no key is sent.
  const response = await fetcher(API_ENDPOINT, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) {
    throw new Error(`TrustedRouter catalog request failed: ${response.status} ${response.statusText}`);
  }
  const parsed = TrustedRouterResponse.parse(await response.json());
  if (parsed.data.length < MIN_LIVE_MODELS) {
    throw new Error(
      `TrustedRouter returned ${parsed.data.length} models, below the ${MIN_LIVE_MODELS} needed to`
        + ` distinguish a retirement from a truncated response`,
    );
  }
  return parsed;
}

function labDoesNotReason(baseModel: string) {
  return (modelMetadata(baseModel) as { reasoning?: unknown }).reasoning === false;
}

function labReasons(baseModel: string) {
  return (modelMetadata(baseModel) as { reasoning?: unknown }).reasoning === true;
}
