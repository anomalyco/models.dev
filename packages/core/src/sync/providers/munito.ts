import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";

import type { ExistingModel, SyncedFullModel, SyncedModel, SyncProvider, SyncedV2Model } from "../index.js";
import { MissingReasoningOptionsError } from "../missing-reasoning-options.js";
import { factorBaseModel } from "./openrouter.js";

// Munito's public OpenRouter-format feed is authoritative for prices, limits, input formats
// and reasoning levels. It has one row per model per service tier (no `service_tier` means
// standard). The regional host's feed uses the same wire IDs with regional prices; the global
// feed also lists `@eu` aliases, which this provider deliberately does not catalogue.
// Munito's model pages document the maximum output as 90% of the context on large-context
// models (e.g. 943,718 on the 1M models), so the feed's max_length is a documented cap.
// https://docs.munito.ai/models, https://docs.munito.ai/service-tiers,
// https://docs.munito.ai/features/reasoning, https://docs.munito.ai/models/perplexity-ai-pplx-decider-v1-3
const FEEDS = {
  munito: "https://api.munito.ai/inference/v1/models/openrouter",
  "munito-eu": "https://api.eu.munito.ai/inference/v1/models/openrouter",
} as const;

// The OpenRouter-format feed omits embeddings, OCR and other non-chat models. The plain
// /models endpoints list every served ID but only as {id, object, created, owned_by},
// so they can only flag uncatalogued IDs for a maintainer to research. Each host checks
// only its own inventory: the two inventories happen to match today, but may diverge.
// https://docs.munito.ai/models, https://docs.munito.ai/document-ai
const INVENTORY_FEEDS = {
  munito: "https://api.munito.ai/inference/v1/models?view=all",
  "munito-eu": "https://api.eu.munito.ai/inference/v1/models?view=all",
} as const;

const INFERENCE_BASES = {
  munito: { v1: "https://api.munito.ai/inference/v1", root: "https://api.munito.ai/inference" },
  "munito-eu": { v1: "https://api.eu.munito.ai/inference/v1", root: "https://api.eu.munito.ai/inference" },
} as const;

// Model IDs are the feed's wire IDs; every one is made by another lab and has a lab file.
// A new ID without an entry here is reported as a missing model instead of being guessed.
// The locally catalogued IDs absent from both feeds and inventories (qwen3.8-27b and
// kolibri-1, both retired) are retained with `status = "deprecated"` for v1 compatibility.
// Gemma 4 12B is audio-only on this host (https://docs.munito.ai/features/vision).
// Qwen4 35B-A3B is text-only on this host although the lab is a VLM; its model page
// lists Input: text (https://docs.munito.ai/models/qwen-qwen4-35b-a3b).
const BASE_MODELS: Record<string, string> = {
  "deepseek-ai/deepseek-v4-flash": "deepseek/deepseek-v4-flash-0731",
  "deepseek-ai/deepseek-v4.1-flash-1017": "deepseek/deepseek-v4.1-flash-1017",
  "deepseek-ai/deepseek-v4.1-flash-1214": "deepseek/deepseek-v4.1-flash-1214",
  "google/gemma-4-12b": "google/gemma-4-12b-it",
  "munito/deepseek-v4.1-flash-1017-abliterated": "deepseek/deepseek-v4.1-flash-1017",
  "perplexity-ai/pplx-decider-v1.3": "perplexity/pplx-decider-v1.3",
  "qwen/qwen4-35b-a3b": "alibaba/qwen4-35b-a3b",
  "thinkingmachines/inkling-2-mini": "thinkingmachines/inkling-2-mini",
  "zai-org/glm-5.3-flash": "zhipuai/glm-5.3-flash",
};

const DECISION_MODELS = new Set(["perplexity-ai/pplx-decider-v1.3"]);
// Beta status: the Qwen4 preview comes from its model page and the changelog; the
// feed has no lifecycle field. Applies to both hosts. (1017 left preview on
// 2026-11-10; 1214 left preview on 2026-12-22.)
const BETA_MODELS = new Set(["qwen/qwen4-35b-a3b"]);
// Deprecated status the feed does not carry (https://docs.munito.ai/changelog,
// https://docs.munito.ai/deprecations):
// - DeepSeek-V4-Flash deprecated 2026-12-12, aliasing V4.1-Flash-1214 from
//   2026-12-26 and billing at the old prices until 2027-01-08;
// - GLM-5.3-Flash deprecated 2026-12-15, aliasing V4.1-Flash-1214 from
//   2026-12-29 and billing at the old prices until 2027-01-11;
// - DeepSeek-V4.1-Flash-1017, Inkling 2 Mini and Gemma 4 12B deprecated
//   2026-12-22, aliasing V4.1-Flash-1214 from 2027-01-05 and billing at their
//   old prices until 2027-01-18.
const DEPRECATED_MODELS = new Set([
  "deepseek-ai/deepseek-v4-flash",
  "zai-org/glm-5.3-flash",
  "deepseek-ai/deepseek-v4.1-flash-1017",
  "thinkingmachines/inkling-2-mini",
  "google/gemma-4-12b",
]);
// A forced tool_choice answers 400 on Gemma 4 12B (https://docs.munito.ai/changelog,
// 2026-10-24); every other choice form works.
const TOOL_CHOICE: Record<string, string[]> = {
  "google/gemma-4-12b": ["auto", "none", "required"],
};
const REGIONAL_ALIAS = /@(eu|us)$/;
const RESPONSES_SDK = { aisdk: "@ai-sdk/openai", opencodeai: "@opencode/ai/providers/openai-compatible/responses" };
const MESSAGES_SDK = { aisdk: "@ai-sdk/anthropic", opencodeai: "@opencode/ai/providers/anthropic-compatible" };
// APIs a model page documents that the feed does not carry; sync re-emits the sdk
// entries on recreated files (existing files already have them, and sync keeps
// hand-authored fields it does not own). Dotted paths so a merge keeps any other
// fields under the same API table.
const DOCUMENTED_APIS: Record<string, string[]> = {
  "deepseek-ai/deepseek-v4.1-flash-1017": ["responses", "messages"],
  "deepseek-ai/deepseek-v4.1-flash-1214": ["responses", "messages"],
  "munito/deepseek-v4.1-flash-1017-abliterated": ["responses", "messages"],
  "qwen/qwen4-35b-a3b": ["responses", "messages"],
};
// Host facts from the model page that a recreated file must keep in the header;
// description overrides live in HOST_DESCRIPTIONS.
const MODEL_PAGE_NOTES: Record<string, string[]> = {
  "deepseek-ai/deepseek-v4.1-flash-1017": [
    "# Input formats: https://docs.munito.ai/features/vision",
    "# The model page (https://docs.munito.ai/models/deepseek-ai-deepseek-v4-1-flash-1017) documents Responses and",
    "# Anthropic Messages, which the feed does not carry.",
    "# Deprecated 2026-12-22 (https://docs.munito.ai/changelog); from 2027-01-05 the ID aliases",
    "# DeepSeek-V4.1-Flash-1214 and bills at these prices until 2027-01-18.",
  ],
  "deepseek-ai/deepseek-v4.1-flash-1214": [
    "# Input formats: https://docs.munito.ai/features/vision",
    "# The model page (https://docs.munito.ai/models/deepseek-ai-deepseek-v4-1-flash-1214) documents Responses and",
    "# Anthropic Messages and the 943,718-token maximum output, which the feed does not carry.",
  ],
  "munito/deepseek-v4.1-flash-1017-abliterated": [
    "# Input formats: https://docs.munito.ai/features/vision",
    "# The model page (https://docs.munito.ai/models/munito-deepseek-v4-1-flash-1017-abliterated) documents Responses and",
    "# Anthropic Messages, the 943,718-token maximum output, and paid-tier-only GA access",
    "# (open to all orgs with credits since 2026-12-21: https://docs.munito.ai/changelog).",
  ],
  "qwen/qwen4-35b-a3b": [
    "# The model page (https://docs.munito.ai/models/qwen-qwen4-35b-a3b) documents Responses and",
    "# Anthropic Messages, text-only input (the lab is a VLM, but this route takes text), the",
    "# 943,718-token maximum output, and the preview status the feed does not carry.",
  ],
  "deepseek-ai/deepseek-v4-flash": [
    "# Deprecated 2026-12-12 (https://docs.munito.ai/changelog); from 2026-12-26 the ID aliases",
    "# DeepSeek-V4.1-Flash-1214 and bills at these prices until 2027-01-08.",
  ],
  "zai-org/glm-5.3-flash": [
    "# Deprecated 2026-12-15 (https://docs.munito.ai/changelog); from 2026-12-29 the ID aliases",
    "# DeepSeek-V4.1-Flash-1214 and bills at these prices until 2027-01-11; video and clear_thinking then fail.",
  ],
  "thinkingmachines/inkling-2-mini": [
    "# Deprecated 2026-12-22 (https://docs.munito.ai/changelog); from 2027-01-05 the ID aliases",
    "# DeepSeek-V4.1-Flash-1214 and bills at these prices until 2027-01-18.",
  ],
  "google/gemma-4-12b": [
    "# Images are not accepted on this route; audio-only input (https://docs.munito.ai/features/vision).",
    "# A forced tool_choice answers 400 on this route (https://docs.munito.ai/changelog, 2026-10-24).",
    "# Deprecated 2026-12-22 (https://docs.munito.ai/changelog); from 2027-01-05 the ID aliases",
    "# DeepSeek-V4.1-Flash-1214 and bills at these prices until 2027-01-18.",
  ],
};
const HOST_NAMES: Record<string, string> = {
  "munito/deepseek-v4.1-flash-1017-abliterated": "DeepSeek V4.1 Flash 1017 Abliterated",
};
const HOST_DESCRIPTIONS: Record<string, string> = {
  "munito/deepseek-v4.1-flash-1017-abliterated": "Abliterated variant of DeepSeek V4.1 Flash 1017 with refusal behavior removed for security and research work",
  "qwen/qwen4-35b-a3b": "Qwen 4 small MoE (35B total, 3B active) with tool calling and reasoning; text-only on this host",
};
const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
const TIERS = ["flex", "priority"] as const;

// Munito's vision docs list more image and video formats than the OpenRouter-format
// feed reports for these models (https://docs.munito.ai/features/vision). Keep the
// documented list so sync does not silently narrow the host's input formats.
const DOCUMENTED_FORMATS: Record<string, string[]> = {
  "zai-org/glm-5.3-flash": [
    "image/jpeg", "image/png", "image/webp", "image/gif", "image/bmp", "image/tiff", "image/avif",
    "video/mp4", "video/webm", "video/quicktime", "video/x-matroska", "video/x-msvideo",
  ],
  "deepseek-ai/deepseek-v4.1-flash-1017": [
    "image/jpeg", "image/png", "image/webp", "image/gif", "image/bmp", "image/tiff", "image/avif",
  ],
  "deepseek-ai/deepseek-v4.1-flash-1214": [
    "image/jpeg", "image/png", "image/webp", "image/gif", "image/bmp", "image/tiff", "image/avif",
  ],
  "munito/deepseek-v4.1-flash-1017-abliterated": [
    "image/jpeg", "image/png", "image/webp", "image/gif", "image/bmp", "image/tiff", "image/avif",
  ],
};
const MODELS_DIR = path.resolve(import.meta.dir, "../../../../../models");
const CATALOG_ROOT = path.resolve(import.meta.dir, "../../../../../");
const PROVIDERS_DIR = path.join(MODELS_DIR, "..", "providers");

const Price = z.object({
  type: z.enum(["prompt", "cached_prompt", "completion"]),
  unit: z.literal("token"),
  cost_usd: z.string(),
});

const SupportedInputs = z.object({
  max_context_length: z.object({ value: z.number().positive() }).optional(),
  max_length: z.object({ value: z.number().positive() }).optional(),
  formats: z.object({ values: z.array(z.string()) }).passthrough().optional(),
}).passthrough();

const Parameters = z.object({
  reasoning: z.unknown().optional(),
  reasoning_effort: z.object({ values: z.array(z.string()) }).passthrough().optional(),
  max_tokens: z.object({ max: z.number() }).passthrough().optional(),
  tools: z.unknown().optional(),
  structured_outputs: z.unknown().optional(),
}).passthrough();

const Modality = z.object({
  type: z.enum(["text", "image", "video", "audio"]),
  supported_inputs: SupportedInputs.optional(),
  supported_parameters: Parameters.optional(),
  pricing: z.array(Price).optional(),
}).passthrough();

const Row = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  service_tier: z.enum(TIERS).optional(),
  input_modalities: z.array(Modality),
  output_modalities: z.array(Modality),
  passthrough_parameters: z.object({
    chat_template_kwargs: z.object({ properties: z.record(z.unknown()) }).passthrough(),
  }).passthrough().optional(),
}).passthrough();

const Feed = z.object({ data: z.array(Row) }).passthrough();

const Inventory = z.object({
  data: z.array(z.object({ id: z.string().min(1), object: z.literal("model") }).passthrough()),
}).passthrough();

// Inventory-only rows carry no metadata; they are reported as missing models, never created.
interface InventoryRow {
  id: string;
  inventory: true;
}

type SourceModel = MunitoModel | InventoryRow;

interface Prices {
  input: number;
  cached: number | undefined;
  output: number;
}

interface MunitoModel {
  id: string;
  name: string;
  standard: z.infer<typeof Row>;
  tiers: Partial<Record<(typeof TIERS)[number], Prices>>;
  prices: Prices;
}

function priceUSD(price: z.infer<typeof Price>) {
  return Math.round(Number(price.cost_usd) * 1e12) / 1e6;
}

function pricesOf(row: z.infer<typeof Row>): Prices {
  // The first prompt/completion price across all modalities is the text price; Munito
  // prices every modality at the same rate today (https://docs.munito.ai/pricing).
  const input = row.input_modalities.flatMap((modality) => modality.pricing ?? []).find((price) => price.type === "prompt");
  const cached = row.input_modalities.flatMap((modality) => modality.pricing ?? []).find((price) => price.type === "cached_prompt");
  const output = row.output_modalities.flatMap((modality) => modality.pricing ?? []).find((price) => price.type === "completion");
  if (input === undefined || output === undefined) {
    throw new Error(`Munito model ${row.id} has no prompt/completion price in the feed`);
  }
  // Munito bills a cache hit at the normal input price on models without a separate
  // cached_prompt row (Gemma 4 and the decision model): https://docs.munito.ai/models.
  return {
    input: priceUSD(input),
    cached: priceUSD(cached ?? input),
    output: priceUSD(output),
  };
}

function groupModels(raw: unknown): MunitoModel[] {
  // A service tier can be listed before its standard row, so base prices come from the
  // standard row only. A model with tier rows but no standard row has no base price to
  // factor against and is skipped; the inventory feed still reports it as missing.
  // A row without a usable price is skipped with a warning instead of failing the run.
  const standard = new Map<string, z.infer<typeof Row>>();
  const tiers = new Map<string, Partial<Record<(typeof TIERS)[number], Prices>>>();
  for (const row of Feed.parse(raw).data) {
    try {
      if (row.service_tier === undefined) standard.set(row.id, row);
      else {
        const group = tiers.get(row.id) ?? {};
        group[row.service_tier] = pricesOf(row);
        tiers.set(row.id, group);
      }
    } catch (error) {
      console.warn(`Munito row ${row.id} (${row.service_tier ?? "standard"}) skipped: ${error instanceof Error ? error.message : error}`);
    }
  }
  const models: MunitoModel[] = [];
  for (const [id, row] of standard) {
    try {
      models.push({ id, name: row.name, standard: row, tiers: tiers.get(id) ?? {}, prices: pricesOf(row) });
    } catch (error) {
      console.warn(`Munito model ${id} skipped: ${error instanceof Error ? error.message : error}`);
    }
  }
  return models;
}

async function fetchInventory(url: string): Promise<unknown | undefined> {
  try {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
    return await response.json();
  } catch (error) {
    // A changed or unavailable inventory is advisory: the feed still syncs.
    console.warn(`Munito inventory ${url} unavailable: ${error}`);
    return undefined;
  }
}

function catalogued(host: string, id: string) {
  return existsSync(path.join(PROVIDERS_DIR, host, "models", `${id}.toml`));
}

function inventoryRows(raw: unknown, known: Set<string>): InventoryRow[] {
  const rows: InventoryRow[] = [];
  for (const payload of (raw as { inventory?: unknown[] }).inventory ?? []) {
    let data: Array<{ id: string }>;
    // A changed inventory schema is advisory; warn and keep the other payloads.
    try {
      data = Inventory.parse(payload).data;
    } catch (error) {
      console.warn(`Munito inventory payload skipped: ${error instanceof Error ? error.message : error}`);
      continue;
    }
    for (const row of data) {
      if (known.has(row.id) || REGIONAL_ALIAS.test(row.id)) continue;
      known.add(row.id);
      rows.push({ id: row.id, inventory: true });
    }
  }
  return rows;
}

function costOf(prices: Prices) {
  return {
    input: prices.input,
    ...(prices.cached === undefined ? {} : { cache_read: prices.cached }),
    output: prices.output,
  };
}

function modalitiesOf(row: z.infer<typeof Row>) {
  const kinds = ["text", ...row.input_modalities
    .filter((modality) => modality.type !== "text")
    .map((modality) => modality.type)];
  return { input: [...new Set(kinds)], output: ["text"] } as SyncedFullModel["modalities"];
}

// v1 carries only the generic kinds; the feed's exact formats go into the v2 file.
// A modality without MIME formats keeps its generic kind, so v2 never claims less than v1.
function exactModalitiesOf(model: MunitoModel) {
  const formatsByKind = new Map<string, string[]>();
  for (const modality of model.standard.input_modalities) {
    if (modality.type === "text") continue;
    const formats = (modality.supported_inputs?.formats?.values ?? [])
      .filter((format) => /^(image|audio|video)\//.test(format));
    const list = formatsByKind.get(modality.type) ?? [];
    list.push(...formats);
    formatsByKind.set(modality.type, list);
  }
  const kinds = DOCUMENTED_FORMATS[model.id]
    ?? [...formatsByKind.entries()].flatMap(([kind, formats]) => (formats.length > 0 ? formats : [kind]));
  return { input: ["text", ...new Set(kinds)], output: ["text"] };
}

function labModalities(base: string, root: string) {
  try {
    const raw = Bun.TOML.parse(readFileSync(path.join(root, "models", `${base}.toml`), "utf8")) as {
      modalities?: { input?: string[]; output?: string[] };
    };
    return raw.modalities;
  } catch {
    return undefined;
  }
}

function labLimit(base: string, root: string) {
  try {
    const raw = Bun.TOML.parse(readFileSync(path.join(root, "models", `${base}.toml`), "utf8")) as {
      limit?: { context?: number; output?: number };
    };
    return raw.limit;
  } catch {
    return undefined;
  }
}

// The feed and the lab can list the same formats in a different order; that is
// not a host override, so a reordered list must not re-emit [modalities].
function sameSet(a: string[] | undefined, b: string[] | undefined) {
  if (a === undefined || b === undefined || a.length !== b.length) return false;
  const sortedA = [...a].sort();
  const sortedB = [...b].sort();
  return sortedA.every((value, index) => value === sortedB[index]);
}

function limitsOf(row: z.infer<typeof Row>) {
  const context = row.input_modalities.find((modality) => modality.type === "text")?.supported_inputs?.max_context_length?.value;
  const output = row.output_modalities[0]?.supported_inputs?.max_length?.value
    ?? row.output_modalities[0]?.supported_parameters?.max_tokens?.max;
  if (context === undefined || output === undefined) {
    throw new Error(`Munito model ${row.id} has no context/output limit in the feed`);
  }
  return { context, output };
}

interface Reasoning {
  supported: boolean;
  options: SyncedFullModel["reasoning_options"];
  toggle?: string;
}

function reasoningOf(model: MunitoModel): Reasoning {
  const params = model.standard.output_modalities[0]?.supported_parameters;
  if (params?.reasoning === undefined) return { supported: false, options: undefined };
  const efforts = params.reasoning_effort?.values
    .filter((value: string) => EFFORTS.includes(value))
    .sort((a: string, b: string) => EFFORTS.indexOf(a) - EFFORTS.indexOf(b)) ?? [];
  // Inkling 2 Mini and GLM 5.3 Flash list no `none` off level: the docs say `none`
  // runs the lowest level, and GLM's clear_thinking passthrough is not a thinking
  // switch (https://docs.munito.ai/features/reasoning). A feed row whose efforts
  // include `none` already carries its own off level, so no toggle is authored here.
  if (efforts.length > 0) {
    return { supported: true, options: [{ type: "effort", values: efforts }] as SyncedFullModel["reasoning_options"] };
  }
  // Gemma 4 has no effort levels: the documented off switch is the same model ID with
  // chat_template_kwargs.enable_thinking true/false (https://docs.munito.ai/features/reasoning).
  const properties = model.standard.passthrough_parameters?.chat_template_kwargs.properties ?? {};
  const toggle = Object.keys(properties).find((key) => key === "enable_thinking" || key === "thinking");
  if (toggle === undefined) {
    // No derived control: fail closed so a researcher authors the controls instead of
    // publishing "always on, no caller control" from absent feed data.
    throw new MissingReasoningOptionsError(model.id, "Munito declares reasoning but the feed lists no effort levels or thinking toggle; author the controls before syncing this model");
  }
  return { supported: true, options: [{ type: "toggle" }], toggle };
}

function ratio(tier: number | undefined, base: number | undefined) {
  if (tier === undefined || base === undefined || base <= 0) return undefined;
  return Math.round((tier / base) * 1e6) / 1e6;
}

function factorOf(tier: Prices, base: Prices) {
  const input = ratio(tier.input, base.input);
  const cached = ratio(tier.cached, base.cached);
  const output = ratio(tier.output, base.output);
  const values = [input, cached, output].filter((value): value is number => value !== undefined);
  if (values.length === 0) return 1;
  if (values.every((value) => value === values[0])) return values[0]!;
  return {
    text: {
      input: {
        ...(input === undefined ? {} : { price: input }),
        ...(cached === undefined ? {} : { cache: { read: cached } }),
      },
      ...(output === undefined ? {} : { output }),
    },
  };
}

interface TierRule {
  when: { service_tier: { equals: string } };
  factor: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function tierEquals(entry: unknown): string | undefined {
  if (!isRecord(entry) || !isRecord(entry.when) || !isRecord(entry.when.service_tier)) return undefined;
  const equals = entry.when.service_tier.equals;
  return typeof equals === "string" ? equals : undefined;
}

const isFeedTier = (tier: string) => (TIERS as readonly string[]).includes(tier);

// Only feed-owned tiers and their multipliers are replaced; other rules (batch,
// time-of-day, etc.) are hand-authored and must survive even when a tier disappears.
function mergeTierMultipliers(current: unknown, rules: TierRule[]) {
  const feed = new Set(rules.map((rule) => rule.when.service_tier.equals));
  const list: Array<Record<string, unknown> | TierRule> = Array.isArray(current)
    ? [...current] as Array<Record<string, unknown>>
    : [];
  const kept = list.filter((entry) => {
    const tier = tierEquals(entry);
    return tier === undefined || !isFeedTier(tier) || feed.has(tier);
  });
  for (const rule of rules) {
    const index = kept.findIndex((entry) => tierEquals(entry) === rule.when.service_tier.equals);
    if (index === -1) kept.push(rule);
    else kept[index] = { ...kept[index], factor: rule.factor };
  }
  return kept;
}

function mergeServiceTiers(current: unknown, rules: TierRule[]) {
  const authored = Array.isArray(current)
    ? current.filter((tier): tier is string => typeof tier === "string" && !isFeedTier(tier))
    : [];
  const order = (tier: string) => {
    const index = TIERS.indexOf(tier as (typeof TIERS)[number]);
    return index === -1 ? TIERS.length : index;
  };
  return [...new Set([...authored, ...rules.map((rule) => rule.when.service_tier.equals)])]
    .sort((a, b) => order(a) - order(b));
}

function tierRules(model: MunitoModel): TierRule[] {
  const rules: TierRule[] = [];
  for (const tier of TIERS) {
    const prices = model.tiers[tier];
    if (prices === undefined) continue;
    rules.push({ when: { service_tier: { equals: tier } }, factor: factorOf(prices, model.prices) });
  }
  return rules;
}

function tierV2Set(model: MunitoModel): Record<string, unknown> {
  const rules = tierRules(model);
  return {
    "capabilities.service_tier": (current: unknown) => {
      const tiers = mergeServiceTiers(current, rules);
      return tiers.length > 0 ? tiers : undefined;
    },
    "cost.multipliers": (current: unknown) => {
      const multipliers = mergeTierMultipliers(current, rules);
      return multipliers.length > 0 ? multipliers : undefined;
    },
  };
}

function header(model: MunitoModel, feed: string, reasoning: Reasoning, decision = false) {
  const lines = decision
    ? [
      `# Synced from ${feed}: prices (USD/MTok) and service tiers.`,
      "# Sources: https://docs.munito.ai/models, https://docs.munito.ai/service-tiers,",
      "# https://docs.munito.ai/api/createDecision, https://docs.munito.ai/api/createOpenAIDecision",
    ]
    : [
      `# Synced from ${feed}: prices (USD/MTok), limits, input formats and reasoning levels.`,
      "# Sources: https://docs.munito.ai/models, https://docs.munito.ai/service-tiers, https://docs.munito.ai/features/reasoning",
      ...(MODEL_PAGE_NOTES[model.id] ?? []),
    ];
  if (reasoning.toggle !== undefined) lines.push(`# Toggle: chat_template_kwargs.${reasoning.toggle} = true|false`);
  return `${lines.join("\n")}\n`;
}

function translateChat(model: MunitoModel, context: {
  catalogRoot?: string;
  existing(id: string): ExistingModel | undefined;
}, feed: string): { id: string; model: SyncedModel; header: string; v2Set: Record<string, unknown> } {
  const base = BASE_MODELS[model.id]!;
  const existing = context.existing(model.id);
  const params = model.standard.output_modalities[0]?.supported_parameters;
  const modalities = modalitiesOf(model.standard);
  const reasoning = reasoningOf(model);
  const limit = limitsOf(model.standard);
  const values: Parameters<typeof factorBaseModel>[1] = {
    name: existing?.name ?? HOST_NAMES[model.id],
    description: existing?.description ?? HOST_DESCRIPTIONS[model.id],
    attachment: modalities.input.some((value) => value !== "text"),
    reasoning: reasoning.supported,
    reasoning_options: reasoning.options,
    tool_call: params?.tools !== undefined,
    structured_output: params?.structured_outputs !== undefined,
    interleaved: reasoning.supported ? { field: "reasoning_content" } : undefined,
    status: existing?.status ?? (BETA_MODELS.has(model.id) ? "beta" : DEPRECATED_MODELS.has(model.id) ? "deprecated" : undefined),
    cost: costOf(model.prices),
    limit,
    modalities,
  };
  const exact = exactModalitiesOf(model);
  const root = context.catalogRoot ?? CATALOG_ROOT;
  const lab = labModalities(base, root);
  // Only restate modalities when Munito's formats differ from the lab's: adding them
  // to a base_model file that already matches the lab is not an override.
  const ownModalities = lab === undefined
    || !sameSet(lab.input, exact.input)
    || !sameSet(lab.output, exact.output);
  const factored = factorBaseModel(
    base,
    values,
    limit,
    existing?.base_model_omit,
    context.catalogRoot === undefined ? undefined : path.join(context.catalogRoot, "models"),
  );
  return {
    id: model.id,
    model: ownModalities ? { ...factored, modalities } : factored,
    header: header(model, feed, reasoning),
    v2Set: {
      ...(ownModalities ? { modalities: exact } : {}),
      // Keep hand-authored cache details (TTLs, targets) the feed does not own.
      "capabilities.cache": (current: unknown) => (current !== null && typeof current === "object" && !Array.isArray(current) ? current : { implicit: true }),
      ...(reasoning.supported ? { "api.chat-completions.compatibility.reasoning_field": "reasoning_content" } : {}),
      ...Object.fromEntries(
        (DOCUMENTED_APIS[model.id] ?? []).flatMap((api) => {
          const sdk = api === "responses" ? RESPONSES_SDK : MESSAGES_SDK;
          return [[`api.${api}.sdk.aisdk`, sdk.aisdk], [`api.${api}.sdk.opencodeai`, sdk.opencodeai]];
        }),
      ),
      ...(TOOL_CHOICE[model.id] ? { "capabilities.tools.choice": TOOL_CHOICE[model.id] } : {}),
      ...tierV2Set(model),
    },
  };
}

function translateDecision(
  model: MunitoModel,
  feed: string,
  context: { catalogRoot?: string; v2?(id: string): Record<string, unknown> | undefined },
): { id: string; v2: SyncedV2Model["v2"]; header: string } {
  const base = INFERENCE_BASES[feed === FEEDS.munito ? "munito" : "munito-eu"];
  const baseModel = BASE_MODELS[model.id]!;
  const inherited = labLimit(baseModel, context.catalogRoot ?? CATALOG_ROOT);
  const feedLimit = limitsOf(model.standard);
  // A decision route has no text output. Keep only limits that differ from the lab
  // (the feed's 1-token completion cap is not a real output limit here).
  const limit = {
    ...(inherited?.context === feedLimit.context ? {} : { context: feedLimit.context }),
    ...(inherited?.output === 0 ? {} : { output: 0 }),
  };
  const rules = tierRules(model);
  // A v2 file is written wholesale, so start from the existing document and replace
  // only feed-owned paths. Hand-authored status, modalities and other properties must
  // survive later sync runs (AGENTS.md: sync keeps everything it does not own).
  const current = context.v2?.(model.id) ?? {};
  const currentCapabilities = isRecord(current.capabilities) ? current.capabilities : {};
  const currentCost = isRecord(current.cost) ? current.cost : {};
  const currentApi = isRecord(current.api) ? current.api : {};
  const tiers = mergeServiceTiers(currentCapabilities.service_tier, rules);
  const capabilities = {
    ...currentCapabilities,
    cache: isRecord(currentCapabilities.cache) ? currentCapabilities.cache : { implicit: true },
    ...(tiers.length > 0 ? { service_tier: tiers } : {}),
  };
  if (tiers.length === 0) delete capabilities.service_tier;
  const multipliers = mergeTierMultipliers(currentCost.multipliers, rules);
  const cost = {
    ...currentCost,
    text: {
      ...(isRecord(currentCost.text) ? currentCost.text : {}),
      input: { price: model.prices.input, cache: { read: model.prices.cached ?? model.prices.input } },
      output: { price: model.prices.output },
    },
    ...(multipliers.length > 0 ? { multipliers } : {}),
  };
  if (multipliers.length === 0) delete cost.multipliers;
  // Images go into System One's top-level `images` list, not TypeSafe's `assets` map.
  // https://docs.munito.ai/api/createDecision. The OpenAI Decisions format has no
  // @opencode/ai entry point on an OpenAI-compatible host (https://docs.munito.ai/api/createOpenAIDecision),
  // like tinfoil's decision routes. The answer shape lives in each question's criteria,
  // so there is no structured_output flag; cached input is billed at the input price
  // (https://docs.munito.ai/pricing#perplexity-ai-pplx-decider-v1-3).
  const api = {
    systemone: {
      ...(isRecord(currentApi.systemone) ? currentApi.systemone : {}),
      base_url: base.root,
      sdk: { aisdk: "@ai-sdk/typesafe-ai", opencodeai: "@opencode/ai/providers/typesafe-ai/decisions" },
      compatibility: { media_input: "root" },
    },
    decisions: {
      ...(isRecord(currentApi.decisions) ? currentApi.decisions : {}),
      base_url: base.v1,
      sdk: { aisdk: "@ai-sdk/openai", opencodeai: "none" },
    },
  };
  const v2: SyncedV2Model["v2"] = {
    ...current,
    schema: 2,
    v2_only: true,
    base_model: baseModel,
    capabilities,
    ...(Object.keys(limit).length > 0 ? { limit } : {}),
    api,
    cost,
  };
  if (Object.keys(limit).length === 0) delete v2.limit;
  return {
    id: model.id,
    header: header(model, feed, { supported: false, options: undefined }, true),
    v2,
  };
}

function provider(id: keyof typeof FEEDS, name: string): SyncProvider<SourceModel> {
  const feed = FEEDS[id];
  return {
    id,
    name,
    modelsDir: `providers/${id}/models`,
    // Retired lab models stay in the catalog: removing them would break the published v1 API.
    deleteMissing: false,
    missingNotice(paths) {
      if (paths.length === 0) return [];
      return [`Retained ${paths.length} local model(s) absent from this host's feed: ${paths.join(", ")}`];
    },
    missingModelID(model) {
      // A catalogued ID on this host is never a missing model, whether it came from
      // the inventory or from the feed (a hand-authored chat model can appear there).
      if (catalogued(id, model.id)) return undefined;
      if ("inventory" in model) return model.id;
      return REGIONAL_ALIAS.test(model.id) || BASE_MODELS[model.id] !== undefined ? undefined : model.id;
    },
    async fetchModels() {
      const [response, inventory] = await Promise.all([fetch(feed), fetchInventory(INVENTORY_FEEDS[id])]);
      if (!response.ok) throw new Error(`Munito models request failed: ${response.status} ${response.statusText}`);
      return {
        ...(await response.json() as Record<string, unknown>),
        ...(inventory === undefined ? {} : { inventory: [inventory] }),
      };
    },
    parseModels(raw) {
      const models = groupModels(raw).filter((model) => !REGIONAL_ALIAS.test(model.id)) as SourceModel[];
      const known = new Set(models.map((model) => model.id));
      return [...models, ...inventoryRows(raw, known)];
    },
    translateModel(model, context) {
      if ("inventory" in model) return undefined;
      if (BASE_MODELS[model.id] === undefined) return undefined;
      return DECISION_MODELS.has(model.id)
        ? translateDecision(model, feed, context)
        : translateChat(model, context, feed);
    },
  };
}

export const munito = provider("munito", "Munito AI");
export const munitoEu = provider("munito-eu", "Munito AI (EU)");
