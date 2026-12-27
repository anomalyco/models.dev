import { z } from "zod";

import type { SyncProvider, SyncedV2Model } from "../index.js";
import { pathCollisions } from "../../paths.js";
import { rawLabModel } from "./openrouter.js";

const endpoint = "https://gpt.sucks/v1/models/public";
const price = z.string().regex(/^\d{1,6}(?:\.\d{1,12})?$/);
const limit = z.number().int().positive();
const effort = z.enum(["disabled", "none", "minimal", "low", "medium", "high", "xhigh", "max"]);
const row = z.object({
  id: z.string().min(1),
  name: z.string().trim().min(1),
  canonical_model_id: z.string().optional(),
  available: z.boolean(),
  context_length: limit.nullish(),
  max_input_tokens: limit.optional(),
  max_output_tokens: limit.optional(),
  pricing_variable: z.boolean().optional(),
  pricing: z.object({
    prompt: price,
    completion: price,
    input_cache_read: price.optional(),
    input_cache_write: price.optional(),
  }).optional(),
  capabilities: z.object({
    vision: z.boolean(),
    tool_calling: z.boolean().optional(),
    reasoning: z.boolean().optional(),
    temperature: z.boolean().optional(),
    structured_output: z.boolean().optional(),
  }),
  reasoning_options: z.array(z.object({ type: z.literal("effort"), values: z.array(effort).min(1) })).max(1).optional(),
});
type Row = z.infer<typeof row>;
const feed = z.object({
  schema_version: z.literal(1),
  complete: z.literal(true),
  generated_at: z.string().datetime(),
  data: z.array(row).min(1),
});

const validPath = (id: string) => id.split("/").every((part) => /^[a-zA-Z0-9_][a-zA-Z0-9._:+-]*$/.test(part));
const perMillion = (value: string) => Number(value + "e6");
const table = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};

// The existing qwen/ directory reserves its spelling even if a particular
// snapshot omits its models. Never rewrite a case-sensitive API ID.
function excluded(id: string) {
  if (/^qwen\//i.test(id) && !id.startsWith("qwen/")) return true;
  if (id === "moonshotai/Kimi-K2.7-Code") return true;
  return id === "google/gemini-nano-banana-3" || id === "gemini-3-pro-image-preview";
}

export function parseGptSucks(raw: unknown) {
  const { data } = feed.parse(raw);
  const ids = new Set<string>();
  for (const item of data) {
    const key = item.id;
    if (ids.has(key)) throw new Error("Ambiguous GPT SUCKS model ID: " + item.id);
    ids.add(key);
  }
  const models = data.filter((item) => !excluded(item.id));
  const conflicts = pathCollisions(models.map(({ id }) => id + ".toml"));
  if (conflicts.length) throw new Error("Conflicting GPT SUCKS paths: " + conflicts.join(", "));
  if (!models.some((item) => item.available && item.pricing && !item.pricing_variable)) throw new Error("No priced GPT SUCKS models");
  return models;
}

// Exact variants documented in https://gpt.sucks/v1/models?taskType=text (2026-12-27).
// Only fill missing lab IDs. The public API owns the route's name, limits and prices.
const fallbackLabs = new Map([
  ["gemma-4-26b-a4b-it-chimerax", "google/gemma-4-26b-a4b-it"],
  ["Gemma-4-31B-Queen", "google/gemma-4-31b-it"],
  ["mindlab/macaron-v1.1-venti-max", "mindlab/macaron-v1.1-venti"],
  ["mindlab/macaron-v1.1-venti-ultra", "mindlab/macaron-v1.1-venti"],
  ["obliteratus/glm-5.4-obliterated", "zhipuai/glm-5.4"],
  ["qwen/qwen3.8-27b-cybersecurity", "alibaba/qwen3.8-27b"],
  ["TEE/mistral-nemo-instruct-2407", "mistral/mistral-nemo"],
  ["uncensoredlabs/muse-glimmer-1.5-abliterated", "meta/muse-glimmer-1.5"],
  ["z-ai/glm-5.3-flash-cybersecurity", "zhipuai/glm-5.3-flash"],
]);

export function translateGptSucks(item: Row, existing?: Record<string, unknown>): SyncedV2Model | undefined {
  const { id, pricing, capabilities: caps } = item;
  const base = item.canonical_model_id ?? fallbackLabs.get(id);
  if (excluded(id) || !item.available || !pricing || item.pricing_variable || !base || !validPath(base) || !validPath(id)) return;
  if (existing && existing.base_model !== base) return;
  const lab = rawLabModel(base);
  if (!lab || (lab.type && lab.type !== "chat")) return;
  const v2: Record<string, unknown> = { ...existing, schema: 2, base_model: base };
  if (item.name !== lab.name) v2.name = item.name;
  else delete v2.name;

  const labCaps = table(lab.capabilities);
  const capabilities = { ...table(v2.capabilities) };
  const levels = item.reasoning_options?.[0]?.values;
  const reasoning = caps.reasoning ?? table(labCaps.reasoning).supported;
  // Never invent settings for a new reasoning model, or erase hand-checked controls.
  if (levels?.includes("disabled") || (levels && reasoning === false)) return;
  if (reasoning === true && !levels && !capabilities.reasoning) {
    // Only the host can confirm reasoning. An absent selector does not disable it.
    if (caps.reasoning !== true) return;
    capabilities.reasoning = { supported: true };
  }
  if (reasoning === true && levels) capabilities.reasoning = { ...table(capabilities.reasoning), supported: true, effort: levels };
  if (reasoning === false) {
    if (table(labCaps.reasoning).supported === false) delete capabilities.reasoning;
    else capabilities.reasoning = { supported: false };
  }
  if (caps.tool_calling !== undefined) {
    if (caps.tool_calling !== table(labCaps.tools).supported) capabilities.tools = { supported: caps.tool_calling };
    else if (Object.keys(table(capabilities.tools)).length <= 1) delete capabilities.tools;
  }
  if (caps.temperature !== undefined) {
    if (caps.temperature === labCaps.temperature) delete capabilities.temperature;
    else capabilities.temperature = caps.temperature;
  }
  if (caps.structured_output !== undefined) capabilities.structured_output = caps.structured_output;
  if (Object.keys(capabilities).length) v2.capabilities = capabilities;
  else delete v2.capabilities;

  const inputs = table(lab.modalities).input as string[];
  const allowed = inputs.filter((type) => type === "text" || (caps.vision && (type === "image" || type.startsWith("image/"))));
  // RedPill serves GLM-OCR via chat, with text prompts plus an image and text output.
  if (id === "z-ai/glm-ocr" && base === "zhipuai/glm-ocr" && caps.vision && !allowed.includes("text")) allowed.unshift("text");
  // As in the Alibaba Max/Ultra cards, these two variants extend the text-only
  // Venti lab. GPT SUCKS lists image input but does not specify image formats.
  if (base === "mindlab/macaron-v1.1-venti" && fallbackLabs.get(id) === base &&
      caps.vision && allowed.length === 1 && allowed[0] === "text") allowed.push("image");
  if (!allowed.includes("text") || (caps.vision && allowed.length === 1)) return;
  const modalities = { ...table(v2.modalities) };
  if (allowed.length !== inputs.length || allowed.some((value, index) => value !== inputs[index])) { modalities.input = allowed; modalities.output = ["text"]; }
  else {
    delete modalities.input;
    if (Array.isArray(modalities.output) && modalities.output.length === 1 && modalities.output[0] === "text") {
      delete modalities.output;
    }
  }
  if (Object.keys(modalities).length) v2.modalities = modalities;
  else delete v2.modalities;

  const limits = { ...table(v2.limit) };
  const canonical = table(lab.limit);
  for (const [field, value] of Object.entries({ context: item.context_length, input: item.max_input_tokens, output: item.max_output_tokens })) {
    if (value == null) continue;
    if (value === canonical[field]) delete limits[field];
    else limits[field] = value;
  }
  const context = Number(limits.context ?? canonical.context);
  if ([limits.input ?? canonical.input, limits.output ?? canonical.output].some((n) => Number(n) > context)) return;
  if (Object.keys(limits).length) v2.limit = limits;
  else delete v2.limit;

  const cost = table(v2.cost);
  const text = table(cost.text);
  const input = table(text.input);
  const cache = { ...table(input.cache) };
  // Catch unit mistakes before replacing an established paid rate. Leave large changes for review.
  for (const [previous, next] of [
    [input.price, pricing.prompt],
    [table(text.output).price, pricing.completion],
    [cache.read, pricing.input_cache_read],
    [cache.write, pricing.input_cache_write],
  ] as const) {
    if (typeof previous !== "number" || previous <= 0 || next === undefined) continue;
    const ratio = perMillion(next) / previous;
    if (ratio >= 100 || ratio <= 0.01) return;
  }
  if (pricing.input_cache_read !== undefined) cache.read = perMillion(pricing.input_cache_read);
  if (pricing.input_cache_write !== undefined && typeof cache.write !== "object") cache.write = perMillion(pricing.input_cache_write);
  v2.cost = {
    ...cost,
    text: {
      ...text,
      input: { ...input, price: perMillion(pricing.prompt), ...(Object.keys(cache).length ? { cache } : {}) },
      output: { ...table(text.output), price: perMillion(pricing.completion) },
    },
  };
  return { id, v2, header: "# https://gpt.sucks/api.md and https://gpt.sucks/v1/models/public (retail USD per token)\n" };
}

export const gptSucks = {
  id: "gpt-sucks",
  name: "GPT SUCKS",
  modelsDir: "providers/gpt-sucks/models",
  deleteMissing: false,
  trackMissingModels: false,
  inheritPredecessorCapabilities: false,
  async fetchModels() {
    const response = await fetch(endpoint, { signal: AbortSignal.timeout(20000), redirect: "error" });
    if (!response.ok) throw new Error("GPT SUCKS catalog: HTTP " + response.status);
    return response.json();
  },
  parseModels: parseGptSucks,
  translateModel(item, context) {
    return translateGptSucks(item, context.v2?.(item.id));
  },
  sourceID: (item) => item.id,
  skippedNotice: (ids) => ids.length ? [ids.length + " GPT SUCKS rows need a price review, a lab match or verified capabilities. Existing files retained."] : [],
} satisfies SyncProvider<Row>;
