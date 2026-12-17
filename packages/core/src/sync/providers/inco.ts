import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { z } from "zod";

import { ReasoningEffortV2Values } from "../../schema-v2.js";
import type { SyncProvider, SyncedV2Model } from "../index.js";
import { mimeKind } from "../mime.js";

// Inco's public model catalog: prices, context, input kinds, reasoning modes/efforts/defaults
// and the Hugging Face model card URL. It omits output limits, exact image/video MIME types,
// tool/structured-output behavior and the Kimi standard route's reasoning block, which stay
// inherited from the lab or hand-authored.
export const INCO_ENDPOINT = "https://api.inco.ai/v1/models";
const CATALOG_ROOT = fileURLToPath(new URL("../../../../../", import.meta.url));

const Price = z.number().nonnegative();
const CatalogModality = z.enum(["text", "image", "audio", "video", "pdf"]);
type CatalogModalityValue = z.infer<typeof CatalogModality>;
const Effort = z.enum(ReasoningEffortV2Values);

const ReasoningModes = z.object({
  supported: z.array(z.string().min(1)).min(1),
  default: z.string().min(1).optional(),
}).passthrough();
const ReasoningEfforts = z.object({
  supported: z.array(Effort).min(1),
  default: Effort.optional(),
}).passthrough();
export const IncoReasoning = z.object({
  modes: ReasoningModes.optional(),
  efforts: ReasoningEfforts.optional(),
}).passthrough();

export const IncoModel = z.object({
  id: z.string().min(1),
  object: z.string().optional(),
  owned_by: z.string().optional(),
  name: z.string().optional(),
  mode: z.string().optional(),
  context_length: z.number().int().positive(),
  pricing: z.object({
    input: Price,
    cached_input: Price.optional(),
    output: Price,
  }).passthrough(),
  reasoning: IncoReasoning.nullish(),
  modalities: z.object({
    input: z.array(CatalogModality).min(1),
    output: z.array(CatalogModality).min(1),
  }).passthrough(),
  license: z.string().optional(),
  license_url: z.string().url().optional(),
  model_card_url: z.string().url().optional(),
  parameters: z.number().optional(),
}).passthrough();
export type IncoModel = z.infer<typeof IncoModel>;

export const IncoResponse = z.object({
  object: z.literal("list"),
  data: z.array(IncoModel).min(1, "Inco returned an empty catalog; refusing to remove local models"),
}).passthrough().refine(
  (response) => new Set(response.data.map((model) => model.id)).size === response.data.length,
  "Inco returned duplicate model IDs",
);

// Hugging Face model card -> models.dev lab entry. Existing files keep their base_model.
const BASE_MODELS_BY_CARD: Record<string, string> = {
  "deepseek-ai/DeepSeek-V4.1-Flash-1214": "deepseek/deepseek-v4.1-flash-1214",
  "zai-org/GLM-5.3-Flash": "zhipuai/glm-5.3-flash",
  "moonshotai/Kimi-K3.1-Pro": "moonshotai/kimi-k3.1-pro",
  "MiniMaxAI/MiniMax-M3.1-Flash": "minimax/MiniMax-M3.1-Flash",
};

type ReasoningOverride = {
  efforts?: string[];
  default?: string;
  toggleWire?: string;
  notes?: string[];
};

// Inco's catalog only names modes/efforts, not the request fields. Two host facts are not
// fully described by it: Kimi accepts reasoning_effort=none even though the catalog lists
// only "enabled" (live 2026-12-17), and MiniMax's toggle is thinking.type.
const REASONING_OVERRIDES: Record<string, ReasoningOverride> = {
  "moonshotai/kimi-k3.1-pro": {
    efforts: ["none", "low", "high", "max"],
    default: "max",
    notes: [
      "Inco's catalog lists no off mode for Kimi (fast lists modes [\"enabled\"], efforts [\"low\", \"high\", \"max\"]),",
      "but live on 2026-12-17 reasoning_effort=none returned no reasoning_content and zero reasoning tokens",
      "on both routes; low/high/max returned reasoning_content (interleaved field).",
    ],
  },
  "minimax/MiniMax-M3.1-Flash": {
    toggleWire: "thinking.type = enabled|adaptive|disabled",
  },
};

const EFFORT_ORDER = ReasoningEffortV2Values as readonly string[];

export function incoBaseModel(model: Pick<IncoModel, "model_card_url">) {
  if (model.model_card_url === undefined) return undefined;
  let card: string;
  try {
    card = new URL(model.model_card_url).pathname.split("/").filter(Boolean).slice(0, 2).join("/");
  } catch {
    return undefined;
  }
  const key = Object.keys(BASE_MODELS_BY_CARD).find((candidate) => candidate.toLowerCase() === card.toLowerCase());
  return key === undefined ? undefined : BASE_MODELS_BY_CARD[key];
}

export async function fetchIncoModels(fetcher: typeof fetch = fetch) {
  const response = await fetcher(INCO_ENDPOINT, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) {
    throw new Error(`Inco catalog request failed: ${response.status} ${response.statusText}`);
  }
  return response.json();
}

export function incoReasoning(
  model: IncoModel,
  baseModel: string,
  existing: unknown,
): { control: Record<string, unknown>; header: string } | undefined {
  const raw = model.reasoning ?? undefined;
  const override = REASONING_OVERRIDES[baseModel];
  // A missing reasoning block with no known host override keeps hand-authored controls;
  // a brand-new model without controls needs manual research instead of guessing.
  if (raw === undefined && override?.efforts === undefined) {
    return isPlainObject(existing) && existing.supported === true
      ? { control: existing, header: "" }
      : undefined;
  }

  const rawEfforts = override?.efforts ?? raw?.efforts?.supported ?? [];
  const efforts = [...new Set(rawEfforts)].sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b));
  const modes = raw?.modes?.supported ?? [];
  const toggle = modes.includes("disabled") && !efforts.includes("none");
  if (toggle && override?.toggleWire === undefined) return undefined;

  const defaultEffort = override?.default ?? raw?.efforts?.default;
  const control: Record<string, unknown> = { supported: true };
  if (!toggle && defaultEffort !== undefined && efforts.includes(defaultEffort)) {
    control.default = { type: "effort", value: defaultEffort };
  }
  if (toggle) control.toggle = true;
  if (efforts.length > 0) control.effort = efforts;

  const lines: string[] = [];
  if (toggle && override?.toggleWire !== undefined) {
    const defaultMode = raw?.modes?.default;
    lines.push(defaultMode === undefined
      ? `# Toggle: ${override.toggleWire} (disabled turns reasoning off).`
      : `# Toggle: ${override.toggleWire} (${defaultMode} is the default; disabled turns reasoning off).`);
  }
  if (efforts.length > 0) {
    const value = (control.default as { value?: string } | undefined)?.value;
    lines.push(`# Effort: reasoning_effort = ${efforts.join("|")}${value === undefined ? "" : ` (default ${value})`}.`);
  }
  for (const note of override?.notes ?? []) lines.push(`# ${note}`);
  return { control, header: lines.length === 0 ? "" : `${lines.join("\n")}\n` };
}

function readLabModel(baseModel: string, root: string) {
  try {
    return Bun.TOML.parse(readFileSync(path.join(root, "models", `${baseModel}.toml`), "utf8")) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function incoModalities(model: IncoModel, lab: Record<string, unknown>) {
  const labModalities = isPlainObject(lab.modalities) ? lab.modalities : undefined;
  const labInput = Array.isArray(labModalities?.input)
    ? labModalities.input.filter((value): value is string => typeof value === "string")
    : [];
  const labOutput = Array.isArray(labModalities?.output)
    ? labModalities.output.filter((value): value is string => typeof value === "string")
    : [];

  const kinds = new Set(model.modalities.input);
  const input: string[] = [];
  for (const item of labInput) {
    const kind = item === "text" ? "text" : mimeKind(item);
    if (kinds.has(kind as CatalogModalityValue)) input.push(item);
  }
  for (const kind of model.modalities.input) {
    if (input.some((item) => (item === "text" ? "text" : mimeKind(item)) === kind)) continue;
    input.push(kind === "pdf" ? "application/pdf" : kind);
  }
  const exact = [...new Set(input)];
  const output = [...new Set<string>(model.modalities.output)];
  if (sameList(exact, labInput) && sameList(output, labOutput)) return undefined;
  return { input: exact, output };
}

function incoLimit(model: IncoModel, lab: Record<string, unknown>, existing: unknown) {
  const previous = isPlainObject(existing) ? structuredClone(existing) : {};
  const labLimit = isPlainObject(lab.limit) ? lab.limit : undefined;
  const labContext = typeof labLimit?.context === "number" ? labLimit.context : undefined;
  // A host context within 5% of the lab's is the same window rounded (1,048,576 for 1,000,000).
  if (labContext === undefined || model.context_length < labContext * 0.95) {
    previous.context = model.context_length;
  } else {
    delete previous.context;
  }
  return Object.keys(previous).length === 0 ? undefined : previous;
}

function incoCache(existing: unknown, cachedInput: number | undefined) {
  if (cachedInput !== undefined) {
    return isPlainObject(existing) ? { ...existing, implicit: true } : { implicit: true };
  }
  if (!isPlainObject(existing) || existing.explicit === undefined) return undefined;
  const { implicit: _implicit, ...explicit } = existing;
  return Object.keys(explicit).length === 0 ? undefined : explicit;
}

function incoCost(model: IncoModel, existing: unknown) {
  const previous = isPlainObject(existing) ? structuredClone(existing) : {};
  const text = isPlainObject(previous.text) ? previous.text : {};
  const input = isPlainObject(text.input) ? text.input : {};
  const output = isPlainObject(text.output) ? text.output : {};
  const nextInput: Record<string, unknown> = { ...input, price: model.pricing.input };
  if (model.pricing.cached_input === undefined) {
    if (isPlainObject(nextInput.cache)) {
      const cache = { ...nextInput.cache };
      delete cache.read;
      if (Object.keys(cache).length === 0) delete nextInput.cache;
      else nextInput.cache = cache;
    }
  } else {
    nextInput.cache = { ...(isPlainObject(input.cache) ? input.cache : {}), read: model.pricing.cached_input };
  }
  return {
    ...previous,
    text: {
      ...text,
      input: nextInput,
      output: { ...output, price: model.pricing.output },
    },
  };
}

function incoApi(existing: unknown) {
  const api = isPlainObject(existing) ? structuredClone(existing) : {};
  const chat = isPlainObject(api["chat-completions"]) ? api["chat-completions"] : {};
  const compatibility = isPlainObject(chat.compatibility) ? chat.compatibility : {};
  api["chat-completions"] = {
    ...chat,
    compatibility: { ...compatibility, reasoning_field: "reasoning_content" },
  };
  return api;
}

function incoCapabilities(
  model: IncoModel,
  existing: unknown,
  reasoning: Record<string, unknown>,
) {
  const capabilities = isPlainObject(existing) ? structuredClone(existing) : {};
  capabilities.reasoning = reasoning;
  const cache = incoCache(capabilities.cache, model.pricing.cached_input);
  if (cache === undefined) delete capabilities.cache;
  else capabilities.cache = cache;
  return capabilities;
}

function isPlainObject(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sameList(a: string[], b: string[]) {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function isTextChat(model: IncoModel) {
  return model.modalities.output.includes("text") && model.modalities.input.includes("text");
}

export const inco = {
  id: "inco",
  name: "Inco",
  modelsDir: "providers/inco/models",
  // New routes need hand-authored API/tool/structured-output details the catalog omits;
  // existing routes track catalog prices/controls and retired IDs are removed by the runner.
  // Every catalog-listed ID is reported through missingModelID, including non-text-chat
  // entries this module does not translate, so their hand-authored files are preserved and
  // routed to the deduped missing-model issue instead of being deleted as absent.
  skipCreates: true,
  fetchModels: fetchIncoModels,
  parseModels(raw) {
    return IncoResponse.parse(raw).data;
  },
  sourceID(model) {
    return isTextChat(model) ? model.id : undefined;
  },
  missingModelID(model) {
    return model.id;
  },
  skippedNotice(ids) {
    return ids.length === 0
      ? []
      : [`${ids.length} Inco models have no local file: ${ids.map((id) => `\`${id}\``).join(", ")}`];
  },
  translateModel(model, context): SyncedV2Model | undefined {
    if (!isTextChat(model)) return undefined;
    const current = context.v2?.(model.id);
    const previous = isPlainObject(current) ? structuredClone(current) : {};
    const baseModel = context.authored(model.id)?.base_model ?? incoBaseModel(model);
    if (baseModel === undefined) return undefined;
    const lab = readLabModel(baseModel, context.catalogRoot ?? CATALOG_ROOT);
    if (lab === undefined) return undefined;
    const reasoning = incoReasoning(model, baseModel, previous.capabilities?.reasoning);
    if (reasoning === undefined) return undefined;

    const v2: Record<string, unknown> = {
      ...previous,
      schema: 2,
      base_model: baseModel,
    };
    const modalities = incoModalities(model, lab);
    if (modalities === undefined) delete v2.modalities;
    else v2.modalities = modalities;
    const limit = incoLimit(model, lab, previous.limit);
    if (limit === undefined) delete v2.limit;
    else v2.limit = limit;
    v2.capabilities = incoCapabilities(model, previous.capabilities, reasoning.control);
    v2.api = incoApi(previous.api);
    v2.cost = incoCost(model, previous.cost);

    const header = [
      `# Sync: ${INCO_ENDPOINT}; prices are USD per million tokens; lab facts are inherited via base_model.`,
      ...reasoning.header.split("\n").filter(Boolean),
    ].join("\n");
    return { id: model.id, v2, header: `${header}\n` };
  },
} satisfies SyncProvider<IncoModel>;
