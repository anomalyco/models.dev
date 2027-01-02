import { readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";

import { ReasoningOption } from "../../schema.js";
import type { SyncProvider } from "../index.js";
import { exactInput } from "./keln.js";
import { factorBaseModel, modelMetadata, rawLabModel, resolveModelMetadataBaseModel } from "./openrouter.js";

const MODELS_DIR = path.join(import.meta.dirname, "..", "..", "..", "..", "..", "models");

/** The lab file's v2 input and output lists (MIME types); a side is undefined when the lab has none. */
function labModalities(modelID: string): { input?: string[]; output?: string[] } {
  const list = (value: unknown) =>
    Array.isArray(value) && value.every((item) => typeof item === "string") ? (value as string[]) : undefined;
  try {
    const lab = Bun.TOML.parse(readFileSync(path.join(MODELS_DIR, `${modelID}.toml`), "utf8")) as {
      modalities?: { input?: unknown; output?: unknown };
    };
    return { input: list(lab.modalities?.input), output: list(lab.modalities?.output) };
  } catch {
    return {};
  }
}

/** Hubris' kinds as the lab's exact MIME types; PDF is always `application/pdf`. */
function exactHubrisInput(kinds: string[], lab: string[]): string[] {
  return exactInput(kinds, lab).map((item) => (item === "pdf" ? "application/pdf" : item));
}

// Hubris publishes its catalogue at its OpenAI-compatible models endpoint. Prices are rubles per
// million tokens; the same response carries the Bank of Russia rate Hubris publishes (`fx`), and every
// USD price here is the ruble price divided by that rate. The rate only moves when the Bank of Russia
// rate moves by more than 2 %, so a rate change rewrites every file at most a few times a year.
const API_ENDPOINT = "https://api.hubris.pro/v1/models";
const REASONING_DOCS = "https://hubris.pro/docs/features/reasoning";
// Fewer rows than this is a broken response, not a smaller catalogue: refuse to sync rather than delete.
export const MIN_LIVE_MODELS = 30;
// Facts Hubris states outside its catalogue row (live probes), keyed by Hubris model id.
export const MODEL_NOTES: Record<string, string> = {
  "amazon/ergo-1.0":
    "# No effort control published: AWS documents that effort values are accepted but do not change how much the model\n"
    + "# reasons (providers/amazon-bedrock/models/us.amazon.ergo-1.0.toml). Probed 2026-12-20 through Hubris on one prompt:\n"
    + "# reasoning.effort low used 1,460 reasoning tokens and high 905.\n",
  "openai/gpt-oss-safeguard-20b":
    "# The catalogue row lists no efforts for this model; the levels are the gpt-oss reasoning levels every relay of this model\n"
    + "# publishes. Probed 2026-12-13: reasoning.effort low and high both return 200.\n",
  "perplexity/sonar-deep-research":
    "# The catalogue row lists no efforts for this model; the levels are Perplexity's reasoning_effort (providers/perplexity).\n"
    + "# Probed 2026-12-13 on one prompt: effort low used 11,622 completion tokens, high hit the 12,000 max_tokens cap.\n",
  "perplexity/sonar-reasoning-pro":
    "# The catalogue row lists no efforts for this model; the levels are Perplexity's reasoning_effort for it\n"
    + "# (providers/perplexity/models/sonar-reasoning-pro.toml). Probed 2026-12-20: reasoning.effort low and high both\n"
    + "# return 200; Perplexity reports no reasoning tokens for this model, so the probe cannot show the effect.\n",
  "deepseek/deepseek-r1-0528":
    "# No effort control published: DeepSeek documents none for R1; probed 2026-12-13, reasoning.effort low used 2,400\n"
    + "# reasoning tokens and high 1,632 on the same prompt.\n",
  "rekaai/reka-flash-3":
    "# No effort control published: probed 2026-12-13, reasoning.effort low used 1,606 reasoning tokens and high 1,379 on the\n"
    + "# same prompt.\n",
  "aion-labs/aion-2.0":
    "# No effort control published: probed 2026-12-13, reasoning.effort low used 274 reasoning tokens and high 241 on the same\n"
    + "# prompt.\n",
  "aion-labs/aion-3.0-mini":
    "# No effort control published: probed 2026-12-13, reasoning.effort low used 270 reasoning tokens and high 221 on the same\n"
    + "# prompt.\n",
  "aion-labs/aion-3.0":
    "# No effort control published: probed 2026-12-13, reasoning.effort low used 161 reasoning tokens and high 247 on the same\n"
    + "# prompt; the peers that list one publish only a single level.\n",
  "moonshotai/kimi-k2.7-code":
    "# No effort control published: relays disagree (toggle, budget, effort ladders). Probed 2026-12-13 on one prompt:\n"
    + "# reasoning.effort low and high both reasoned to the 16,000 max_tokens cap, and effort none still reasoned.\n",
  "minimax/minimax-m2.7":
    "# No effort control published: probed 2026-12-13 on one prompt, reasoning.effort low and high both reasoned to the\n"
    + "# 16,000 max_tokens cap.\n",
  "minimax/minimax-m2.5":
    "# No effort control published: probed 2026-12-13 on one prompt, reasoning.effort low and high both reasoned to the\n"
    + "# 16,000 max_tokens cap.\n",
  "google/gemini-3-pro-image":
    "# The catalogue row lists no efforts for this model; the levels are Google's thinking levels for it\n"
    + "# (providers/google/models/gemini-3-pro-image.toml). Probed 2026-12-13: reasoning.effort low and high both return 200.\n",
  "google/gemini-3-pro-image-preview":
    "# The catalogue row lists no efforts for this model; the levels are Google's thinking levels for Gemini 3 Pro Image\n"
    + "# (providers/google/models/gemini-3-pro-image.toml). Probed 2026-12-13: reasoning.effort low and high both return 200.\n",
};
// Rows whose `reasoning` object misstates the model, keyed by Hubris model id.
export const REASONING_OVERRIDES: Record<string, { mandatory: boolean; supported_efforts: string[] }> = {
  "openai/gpt-oss-safeguard-20b": { mandatory: true, supported_efforts: ["low", "medium", "high"] },
  "perplexity/sonar-deep-research": { mandatory: true, supported_efforts: ["minimal", "low", "medium", "high"] },
  "perplexity/sonar-reasoning-pro": { mandatory: true, supported_efforts: ["minimal", "low", "medium", "high"] },
  "google/gemini-3-pro-image": { mandatory: true, supported_efforts: ["low", "high"] },
  "google/gemini-3-pro-image-preview": { mandatory: true, supported_efforts: ["low", "high"] },
};

const Price = z.number().nonnegative();

export const Fx = z.object({
  usd_rub: z.number().positive(),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  source: z.string(),
});

export const HubrisModel = z.object({
  id: z.string().min(1),
  owned_by: z.string(),
  // A zero limit in one row skips that row (translateModel) instead of failing the whole run.
  context_length: z.number().int().nonnegative(),
  input_modalities: z.array(z.string()),
  output_modalities: z.array(z.string()),
  supported_parameters: z.array(z.string()),
  max_completion_tokens: z.number().int().nonnegative().nullable(),
  reasoning: z.object({ mandatory: z.boolean(), supported_efforts: z.array(z.string()) }).optional(),
  pricing: z.object({
    unit: z.string(),
    input_rub_per_million: Price,
    output_rub_per_million: Price,
    currency: z.literal("RUB"),
    is_free: z.boolean(),
    input_cache_read_rub_per_million: Price.optional(),
    input_cache_write_rub_per_million: Price.optional(),
    input_cache_write_1h_rub_per_million: Price.optional(),
    web_search_rub_per_request: Price.optional(),
  }).passthrough(),
}).passthrough();

export const HubrisResponse = z.object({
  object: z.literal("list"),
  data: z.array(HubrisModel).min(MIN_LIVE_MODELS, `Hubris returned fewer than ${MIN_LIVE_MODELS} models; refusing to sync`),
  fx: Fx,
}).passthrough().refine(
  (response) => new Set(response.data.map((model) => model.id)).size === response.data.length,
  "Hubris returned duplicate model IDs",
);

export type HubrisModel = z.infer<typeof HubrisModel>;
export type HubrisFx = z.infer<typeof Fx>;
/** A catalogue row joined with the rate the response published. */
export type HubrisRow = HubrisModel & { fx: HubrisFx };

const MODALITY: Record<string, "text" | "image" | "audio" | "video" | "pdf"> = {
  text: "text",
  image: "image",
  audio: "audio",
  video: "video",
  file: "pdf",
};

/**
 * Whether the row's output cap is the 90%-of-context placeholder the catalogue fills in when it has no
 * real cap (943,718 of 1,048,576; 942,818 of GPT-4.1 Nano's 1,047,576, where the lab caps output at
 * 32,768), as `isPlaceholderOutputLimit` in the OpenRouter sync. It isn't a real limit.
 */
export function isPlaceholderOutput(output: number, context: number): boolean {
  return context > 0 && output === Math.floor((context * 9) / 10);
}

/** Rubles per million tokens -> USD at the published rate, 4 decimals; a paid price never rounds to 0. */
export function rubToUsd(rub: number, rate: number): number {
  if (rub <= 0) return 0;
  const usd = Math.round((rub / rate) * 10_000) / 10_000;
  return usd === 0 ? 0.0001 : usd;
}

const rub = (value: number) => String(value);

/** The row's reasoning object, or its correction when the catalogue misstates the model. */
const reasoningOf = (model: HubrisModel) => REASONING_OVERRIDES[model.id] ?? model.reasoning;

function reasoningControls(reasoning: HubrisModel["reasoning"]) {
  if (reasoning === undefined) return undefined;
  const efforts = reasoning.supported_efforts;
  if (efforts.length === 0) {
    return reasoning.mandatory
      ? { options: [], header: "# Always reasons; no request field switches it off.\n" }
      : { options: [{ type: "toggle" as const }], header: `# Toggle: reasoning_effort = "none" turns thinking off (${REASONING_DOCS}).\n` };
  }
  // Off is the same field's "none" level, not a separate control: it is published inside the effort list, never as a toggle.
  const values = reasoning.mandatory || efforts.includes("none") ? efforts : ["none", ...efforts];
  const effort = ReasoningOption.safeParse({ type: "effort", values });
  if (!effort.success) return undefined;
  const levels = `# Effort: top-level reasoning_effort or reasoning.effort = ${values.join("|")} (${REASONING_DOCS})`;
  if (reasoning.mandatory) return { options: [effort.data], header: `${levels}; always reasons, no off switch.\n` };
  return { options: [effort.data], header: `${levels}; "none" turns thinking off.\n` };
}

// Lines this module writes itself, and stale relay references of earlier hand-made files; every other
// line of an existing header is a fact from a live probe and is carried over unchanged.
const GENERATED_LINE = /^# (Generated by bun models:sync hubris|FX:|RUB\/MTok:|Web search:|Reasoning controls: as providers\/)/;
// The reasoning lines reasoningControls writes.
const REASONING_LINE = /^# (Always reasons;|Toggle:|Effort:)/;

/** The verified facts of an existing file's header, in order; undefined for a new file. */
export function carriedLines(existingHeader: string | undefined): string | undefined {
  if (existingHeader === undefined) return undefined;
  return existingHeader
    .split("\n")
    .filter((line) => line.startsWith("#") && !GENERATED_LINE.test(line))
    .map((line) => `${line}\n`)
    .join("");
}

/**
 * Deterministic leading comment: it is compared on every run, so it may only change with the data.
 * A new file gets the reasoning wire path from the feed; an existing file keeps its own lines (its
 * reasoning controls are kept as authored, so the wire path must stay with them).
 */
export function hubrisHeader(model: HubrisModel, fx: HubrisFx, carried?: string): string {
  const p = model.pricing;
  const note = MODEL_NOTES[model.id] ?? "";
  // An override replaces the file's reasoning line too: the file's controls are corrected with it.
  const overridden = REASONING_OVERRIDES[model.id] !== undefined;
  const kept = overridden && carried !== undefined
    ? carried.split("\n").filter((line) => line !== "" && !REASONING_LINE.test(line)).map((line) => `${line}\n`).join("")
    : carried;
  const reasoningLine = carried === undefined || overridden ? (reasoningControls(reasoningOf(model))?.header ?? "") : "";
  const parts = [`input ${rub(p.input_rub_per_million)}`, `output ${rub(p.output_rub_per_million)}`];
  if (p.input_cache_read_rub_per_million !== undefined) parts.push(`cache read ${rub(p.input_cache_read_rub_per_million)}`);
  if (p.input_cache_write_rub_per_million !== undefined) {
    parts.push(p.input_cache_write_1h_rub_per_million === undefined
      ? `cache write ${rub(p.input_cache_write_rub_per_million)}`
      : `cache write ${rub(p.input_cache_write_rub_per_million)} (5m) / ${rub(p.input_cache_write_1h_rub_per_million)} (1h)`);
  }
  return `# Generated by bun models:sync hubris from ${API_ENDPOINT}.\n`
    + `# FX: Hubris bills in RUB. USD/MTok below = RUB price / Bank of Russia official rate ${fx.usd_rub} RUB/USD (${fx.date}), `
    + "published as `fx` in that response, rounded to 4 decimals.\n"
    + `# RUB/MTok: ${parts.join(", ")}.\n`
    + (p.web_search_rub_per_request === undefined ? "" : `# Web search: ${rub(p.web_search_rub_per_request)} RUB per request.\n`)
    + reasoningLine
    + (kept ?? "")
    // A note already carried over from the file is not written twice.
    + (note === "" || kept?.includes(note) ? "" : note);
}

/** Entries that are never a file here: floating aliases and Hubris' own routes. */
function neverListed(model: HubrisModel): boolean {
  return model.id.startsWith("~") || model.id.startsWith("hubris/") || model.id.startsWith("route/");
}

function skipped(model: HubrisModel): boolean {
  return neverListed(model)
    || model.id.endsWith(":free")
    || model.pricing.is_free
    || model.pricing.unit !== "token"
    || !model.output_modalities.includes("text");
}

export const hubris = {
  id: "hubris",
  name: "Hubris",
  modelsDir: "providers/hubris/models",
  preserveBaseModels: false,
  preserveDescriptions: false,
  authoritativeHeaders: true,
  // A row that is present but skipped (no lab base, turned free, not priced per token) keeps its file
  // and opens no issue; only a model absent from the response loses its file.
  trackMissingModels: false,
  fetchModels: fetchHubrisModels,
  parseModels(raw) {
    const response = HubrisResponse.parse(raw);
    return response.data.map((model) => ({ ...model, fx: response.fx }));
  },
  sourceID(model) {
    return skipped(model) ? undefined : model.id;
  },
  missingModelID(model) {
    return neverListed(model) ? undefined : model.id;
  },
  skippedNotice(ids) {
    return ids.length === 0 ? [] : [`Hubris models without a lab base or published reasoning controls: ${ids.join(", ")}`];
  },
  translateModel(model, context) {
    if (skipped(model) || model.context_length === 0) return undefined;
    const authored = context.authored(model.id);
    const baseModel = authored?.base_model ?? resolveModelMetadataBaseModel(model.id);
    if (baseModel === undefined) return undefined;
    const base = modelMetadata(baseModel);
    const reasoning = reasoningOf(model);
    const controls = reasoningControls(reasoning);
    // An override corrects an existing file's controls as well; otherwise they stay as authored.
    const keptAuthored = REASONING_OVERRIDES[model.id] === undefined ? authored : undefined;
    // A new file needs controls it can publish; an existing file keeps its own, so its prices still update.
    if (!authored && ((reasoning !== undefined && controls === undefined) || (reasoning === undefined && base.reasoning === true))) {
      return undefined;
    }

    const input = [...new Set(model.input_modalities.flatMap((value) => MODALITY[value] ?? []))];
    if (!input.includes("text")) return undefined;
    // Text first, then whatever else the model returns (image and audio output models).
    const outputKinds = ["text" as const, ...new Set(model.output_modalities.flatMap((value) => {
      const kind = MODALITY[value];
      return kind === undefined || kind === "text" || kind === "pdf" ? [] : [kind];
    }))];
    const params = new Set(model.supported_parameters);
    const rate = model.fx.usd_rub;
    const p = model.pricing;
    // Output limit: the catalogue's real cap, else the lab's (inherited, or capped at this context), else
    // the context, as other aggregator syncs do.
    const labOutput = (base.limit as { output?: unknown } | undefined)?.output;
    const served = model.max_completion_tokens || undefined;
    const catalogOutput = served === undefined || isPlaceholderOutput(served, model.context_length) ? undefined : served;
    const output = catalogOutput ?? (typeof labOutput === "number"
      ? (labOutput > model.context_length ? model.context_length : undefined)
      : model.context_length);
    const limit = { context: model.context_length, ...(output === undefined ? {} : { output }) };
    const cacheWrite = p.input_cache_write_rub_per_million;
    const cacheWrite1h = p.input_cache_write_1h_rub_per_million;

    const translated = factorBaseModel(baseModel, {
      attachment: input.some((value) => value !== "text"),
      // Reasoning on an existing file stays as authored: a reasoning change blocks auto-merge of the whole sync.
      reasoning: keptAuthored ? keptAuthored.reasoning : reasoning !== undefined,
      reasoning_options: keptAuthored ? keptAuthored.reasoning_options : controls?.options,
      ...(params.size > 0 && { tool_call: params.has("tools") }),
      ...(params.has("structured_outputs") && { structured_output: true }),
      ...(params.size > 0 && !params.has("temperature") && { temperature: false }),
      ...(authored && { provider: authored.provider, interleaved: authored.interleaved }),
      cost: {
        input: rubToUsd(p.input_rub_per_million, rate),
        output: rubToUsd(p.output_rub_per_million, rate),
        cache_read: p.input_cache_read_rub_per_million === undefined ? undefined : rubToUsd(p.input_cache_read_rub_per_million, rate),
        cache_write: cacheWrite === undefined ? undefined : rubToUsd(cacheWrite, rate),
      },
      limit,
      modalities: { input, output: outputKinds },
    }, limit);

    const explicitTtl = cacheWrite1h === undefined ? ["5m"] : ["5m", "1h"];
    const cacheKind = baseModel.startsWith("anthropic/") && cacheWrite !== undefined
      ? { explicit: { ttl: explicitTtl } }
      : p.input_cache_read_rub_per_million !== undefined ? { implicit: true } : undefined;
    const lab = labModalities(baseModel);
    const rawLab = rawLabModel(baseModel);
    const labTopP = (rawLab?.capabilities as { top_p?: unknown } | undefined)?.top_p;
    const v2Set: Record<string, unknown> = {
      // A model the catalog keeps out of v1 is kept out on this host too, on new and existing files alike.
      ...(rawLab?.v2_only === true && { v2_only: true }),
      // top_p follows supported_parameters as temperature does; the lab's own false needs no override.
      "capabilities.top_p": params.size > 0 && !params.has("top_p") && labTopP !== false ? false : undefined,
      // Modalities that differ from the lab: the lab's exact MIME types for each kind Hubris lists.
      ...(translated.modalities !== undefined && lab.input !== undefined && { "modalities.input": exactHubrisInput(input, lab.input) }),
      ...(translated.modalities !== undefined && lab.output !== undefined && { "modalities.output": exactHubrisInput(outputKinds, lab.output) }),
      // An existing file keeps its declared cache kind (hand-verified breakpoints, markers).
      "capabilities.cache": (current: unknown) => current ?? cacheKind,
      ...(cacheWrite !== undefined && cacheWrite1h !== undefined && {
        "cost.text.input.cache.write": { "5m": rubToUsd(cacheWrite, rate), "1h": rubToUsd(cacheWrite1h, rate) },
      }),
      // Always set: a price the catalogue stops listing is removed, not left stale.
      "cost.web_search": (current: Record<string, unknown> | undefined) => p.web_search_rub_per_request === undefined
        ? undefined
        : { ...current, price: Math.round((p.web_search_rub_per_request * 1000 / rate) * 100) / 100 },
    };

    const carried = authored ? carriedLines(context.header?.(model.id) ?? "") : undefined;
    return { id: model.id, model: translated, header: hubrisHeader(model, model.fx, carried), v2Set };
  },
} satisfies SyncProvider<HubrisRow>;

export async function fetchHubrisModels(fetcher: typeof fetch = fetch) {
  const response = await fetcher(API_ENDPOINT, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) {
    throw new Error(`Hubris catalog request failed: ${response.status} ${response.statusText}`);
  }
  return HubrisResponse.parse(await response.json());
}
