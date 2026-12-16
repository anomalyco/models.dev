import { z } from "zod";

import { exactInputTypes } from "../mime.js";
import type { ExistingModel, SyncProvider, SyncedBaseModel, SyncedModel } from "../index.js";
import { modelMetadata, rawLabModel, resolveCanonicalBaseModel, resolveModelMetadataBaseModel } from "./openrouter.js";

// ProBro publishes its active routes and retail USD prices without authentication.
const API_ENDPOINT = "https://probro.xyz/v1/catalog";
const HOST_OUTPUT_CAP = 8_192;
const RATE_PATTERN = /^\s*(?:0|[1-9]\d*)(?:\.\d+)?\s*\/\s*(?:0|[1-9]\d*)(?:\.\d+)?\s*$/;
const HEADER = [
  "# Source: ProBro public catalog https://probro.xyz/v1/catalog and docs https://probro.xyz/en/docs/ (accessed 2026-12-16).",
  "# Host output cap 8,192 tokens; input modalities use the lab's MIME types for each ProBro catalog category; reasoning controls follow the lab's provider entry (ProBro forwards Chat Completions request fields upstream).",
].join("\n") + "\n";

type ReasoningEffortValues = Extract<NonNullable<SyncedBaseModel["reasoning_options"]>[number], { type: "effort" }>["values"];

type ReasoningControls = {
  toggle?: true;
  effort?: ReasoningEffortValues;
  budget?: { min?: number; max?: number };
};

// Per-model reasoning controls copied from the first-party provider entry of each base model in this repo.
// The two models without a first-party entry yet use the agreed effort sets of OpenRouter and NanoGPT peers.
const REASONING_CONTROLS: Record<string, ReasoningControls> = {
  "alibaba/qwen3.7-flash": { toggle: true, budget: { max: 262_144 } },
  "alibaba/qwen3.7-max": { toggle: true, budget: {} },
  "alibaba/qwen3.7-plus": { toggle: true, budget: {} },
  "alibaba/qwen3.8-27b": { toggle: true, effort: ["low", "medium", "xhigh"], budget: { min: 0, max: 262_144 } },
  "alibaba/qwen3.8-flash": { toggle: true, effort: ["low", "medium", "xhigh"], budget: { max: 262_144 } },
  "alibaba/qwen3.8-max": { toggle: true, effort: ["low", "medium", "xhigh"], budget: { min: 0, max: 262_144 } },
  "alibaba/qwen4-35b-a3b": { effort: ["none", "low", "high", "xhigh"], budget: { min: 1, max: 262_144 } },
  "anthropic/claude-fable-5": { effort: ["low", "medium", "high", "xhigh", "max"] },
  "anthropic/claude-fable-5-1": { effort: ["low", "medium", "high", "xhigh", "max"] },
  "anthropic/claude-fable-5-2": { effort: ["low", "medium", "high", "xhigh", "max"] },
  "anthropic/claude-haiku-5-5": { toggle: true, effort: ["low", "medium", "high", "xhigh", "max"] },
  "anthropic/claude-opus-4-7": { toggle: true, effort: ["low", "medium", "high", "xhigh", "max"] },
  "anthropic/claude-opus-4-8": { toggle: true, effort: ["low", "medium", "high", "xhigh", "max"] },
  "anthropic/claude-opus-5": { toggle: true, effort: ["low", "medium", "high", "xhigh", "max"] },
  "anthropic/claude-opus-5-5": { effort: ["low", "medium", "high", "xhigh", "max"] },
  "anthropic/claude-sonnet-4-6": { toggle: true, effort: ["low", "medium", "high", "max"], budget: { min: 1024 } },
  "anthropic/claude-sonnet-5": { toggle: true, effort: ["low", "medium", "high", "xhigh", "max"] },
  "anthropic/claude-sonnet-5-5": { effort: ["low", "medium", "high", "xhigh", "max"] },
  "deepseek/deepseek-v4.1-flash": { toggle: true, effort: ["low", "high", "max"] },
  "deepseek/deepseek-v4.1-flash-1017": { toggle: true, effort: ["low", "high", "max"] },
  "deepseek/deepseek-v4.1-flash-1214": { toggle: true, effort: ["low", "high", "max"] },
  "google/gemini-3.1-flash-lite": { effort: ["minimal", "low", "medium", "high"] },
  "google/gemini-3.5-flash-lite": { effort: ["minimal", "low", "medium", "high"] },
  "google/gemini-3.6-flash": { effort: ["minimal", "low", "medium", "high"] },
  "google/gemini-3.7-flash": { effort: ["low", "medium", "high"] },
  "google/gemini-3.8-flash": { effort: ["low", "medium", "high"] },
  "google/gemini-4-argon": { effort: ["low", "medium", "high"] },
  "google/gemini-4-carbon": { effort: ["low", "medium", "high"] },
  "google/gemini-4-hydrogen": { effort: ["low", "medium", "high", "xhigh"] },
  "google/gemini-4-neon": { effort: ["low", "medium", "high", "xhigh"] },
  "minimax/MiniMax-M3": { toggle: true },
  "minimax/MiniMax-M3.1-Flash": { effort: ["low", "medium", "high", "xhigh", "max"] },
  "minimax/MiniMax-M4": { effort: ["low", "medium", "high", "xhigh", "max"] },
  "mistral/mistral-large-4": { effort: ["low", "medium", "high"] },
  "mistral/mistral-medium-3-5": { effort: ["none", "high"] },
  "moonshotai/kimi-k2.7-code": {},
  "moonshotai/kimi-k3": { effort: ["low", "high", "max"] },
  "moonshotai/kimi-k3.1-pro": { effort: ["low", "high", "max"] },
  "nvidia/nemotron-3.5-bolt-e4b": { toggle: true },
  "openai/gpt-5.2-codex": { effort: ["low", "medium", "high", "xhigh"] },
  "openai/gpt-5.3-codex": { effort: ["none", "low", "medium", "high", "xhigh"] },
  "openai/gpt-5.4-mini": { effort: ["none", "low", "medium", "high", "xhigh"] },
  "openai/gpt-5.4-nano": { effort: ["none", "low", "medium", "high", "xhigh"] },
  "openai/gpt-5.6-luna": { effort: ["none", "low", "medium", "high", "xhigh", "max"] },
  "openai/gpt-5.6-sol": { effort: ["none", "low", "medium", "high", "xhigh", "max"] },
  "openai/gpt-5.6-terra": { effort: ["none", "low", "medium", "high", "xhigh", "max"] },
  "openai/gpt-6-astra": { effort: ["low", "medium", "high", "xhigh", "max"] },
  "openai/gpt-6-luna": { effort: ["none", "low", "medium", "high", "xhigh", "max"] },
  "openai/gpt-6.1-sol": { effort: ["low", "medium", "high", "xhigh", "max"] },
  "openai/gpt-6.1-terra": { effort: ["none", "low", "medium", "high", "xhigh", "max"] },
  "openai/gpt-6.2-astra": { effort: ["low", "medium", "high", "xhigh", "max"] },
  "openai/gpt-6.2-sol": { effort: ["low", "medium", "high", "xhigh", "max"] },
  "openai/gpt-6.3-astra": { effort: ["low", "medium", "high", "xhigh", "max"] },
  "zhipuai/glm-5.2": { toggle: true, effort: ["high", "max"] },
  "zhipuai/glm-5.3": { effort: ["low", "high", "max"] },
  "zhipuai/glm-5.3-flash": { effort: ["low", "high", "max"] },
  "zhipuai/glm-5.3-flashx-legal": { effort: ["low", "high", "max"] },
};

// Exact wire paths from the first-party provider headers for every toggle control.
const REASONING_HEADERS: Record<string, string> = {
  "alibaba/qwen3.7-flash": "# Toggle: enable_thinking true|false\n# Budget: thinking_budget (maximum 262144 tokens)",
  "alibaba/qwen3.7-max": "# Toggle: enable_thinking true|false\n# Budget: thinking_budget (integer reasoning tokens)",
  "alibaba/qwen3.7-plus": "# Toggle: enable_thinking true|false\n# Budget: thinking_budget (integer reasoning tokens)",
  "alibaba/qwen3.8-27b": "# Toggle: enable_thinking true|false\n# Effort: reasoning_effort = low|medium|xhigh\n# Budget: thinking_budget 0..262144 (not combinable with reasoning_effort)",
  "alibaba/qwen3.8-flash": "# Toggle: enable_thinking true|false\n# Effort: reasoning_effort = low|medium|xhigh\n# Budget: thinking_budget (maximum 262144 tokens)",
  "alibaba/qwen3.8-max": "# Toggle: enable_thinking true|false\n# Effort: reasoning_effort = low|medium|xhigh\n# Budget: thinking_budget 0..262144 (not combinable with reasoning_effort)",
  "alibaba/qwen4-35b-a3b": "# Budget: thinking_budget 1..262144 tokens",
  "anthropic/claude-haiku-5-5": "# Toggle: thinking.type = adaptive|disabled\n# Effort: reasoning_effort = low|medium|high|xhigh|max",
  "anthropic/claude-opus-4-7": "# Toggle: thinking.type = adaptive|disabled\n# Effort: reasoning_effort = low|medium|high|xhigh|max",
  "anthropic/claude-opus-4-8": "# Toggle: thinking.type = adaptive|disabled\n# Effort: reasoning_effort = low|medium|high|xhigh|max",
  "anthropic/claude-opus-5": "# Toggle: thinking.type = adaptive|disabled\n# Effort: reasoning_effort = low|medium|high|xhigh|max",
  "anthropic/claude-sonnet-4-6": "# Toggle: thinking.type = adaptive|enabled|disabled\n# Effort: reasoning_effort = low|medium|high|max\n# Budget: thinking.budget_tokens (minimum 1024 tokens)",
  "anthropic/claude-sonnet-5": "# Toggle: thinking.type = adaptive|disabled\n# Effort: reasoning_effort = low|medium|high|xhigh|max",
  "deepseek/deepseek-v4.1-flash": "# Toggle: thinking.type = enabled|disabled\n# Effort: reasoning_effort = low|high|max",
  "deepseek/deepseek-v4.1-flash-1017": "# Toggle: thinking.type = enabled|disabled\n# Effort: reasoning_effort = low|high|max",
  "deepseek/deepseek-v4.1-flash-1214": "# Toggle: thinking.type = enabled|disabled\n# Effort: reasoning_effort = low|high|max",
  "minimax/MiniMax-M3": "# Toggle: thinking.type = adaptive|disabled",
  "nvidia/nemotron-3.5-bolt-e4b": "# Toggle: chat_template_kwargs.enable_thinking = true|false",
  "zhipuai/glm-5.2": "# Toggle: thinking.type = enabled|disabled\n# Effort: reasoning_effort = high|max",
};

function reasoningOptions(controls: ReasoningControls): NonNullable<SyncedBaseModel["reasoning_options"]> {
  const options: NonNullable<SyncedBaseModel["reasoning_options"]> = [];
  if (controls.toggle === true) options.push({ type: "toggle" });
  if (controls.effort !== undefined) options.push({ type: "effort", values: controls.effort });
  if (controls.budget !== undefined) options.push({ type: "budget_tokens", ...controls.budget });
  return options;
}

function headerFor(baseModel: string) {
  const wire = REASONING_HEADERS[baseModel];
  return wire === undefined ? HEADER : `${HEADER}${wire}\n`;
}

// Host-only IDs that cannot be derived from a lab filename.
const CANONICAL_BASE_MODELS: Record<string, string> = {
  "gpt-6-2-astra-pro": "openai/gpt-6.2-astra",
  "gpt-6-2-sol-pro": "openai/gpt-6.2-sol",
  "gpt-6-1-terra-pro": "openai/gpt-6.1-terra",
  "gpt-6-astra-pro": "openai/gpt-6-astra",
  "gpt-6-1-sol-pro": "openai/gpt-6.1-sol",
  "gpt-6-luna-pro": "openai/gpt-6-luna",
  "gpt-5-6-terra-pro": "openai/gpt-5.6-terra",
  "gpt-5-6-sol-pro": "openai/gpt-5.6-sol",
  "gpt-5-6-luna-pro": "openai/gpt-5.6-luna",
  "devstral-2-123b-instruct-2512": "mistral/devstral-2512",
  "nemotron-3-5-bolt-free": "nvidia/nemotron-3.5-bolt-e4b",
  "minimax-m3-1-flash-free": "minimax/MiniMax-M3.1-Flash",
};

const NAME_OVERRIDES: Record<string, string> = {
  "gpt-6-2-astra-pro": "GPT-6.2 Astra Pro",
  "gpt-6-2-sol-pro": "GPT-6.2 Sol Pro",
  "gpt-6-1-terra-pro": "GPT-6.1 Terra Pro",
  "gpt-6-astra-pro": "GPT-6 Astra Pro",
  "gpt-6-1-sol-pro": "GPT-6.1 Sol Pro",
  "gpt-6-luna-pro": "GPT-6 Luna Pro",
  "gpt-5-6-terra-pro": "GPT-5.6 Terra Pro",
  "gpt-5-6-sol-pro": "GPT-5.6 Sol Pro",
  "gpt-5-6-luna-pro": "GPT-5.6 Luna Pro",
  "nemotron-3-5-bolt-free": "Nemotron 3.5 Bolt (Free)",
  "minimax-m3-1-flash-free": "MiniMax M3.1 Flash (Free)",
};

export const ProBroDataModel = z
  .object({
    id: z.string().min(1),
    kind: z.string().min(1),
    price: z.string().optional(),
    modalities: z.array(z.enum(["text", "audio", "image", "video", "pdf", "file"])).optional(),
  })
  .passthrough();

export const ProBroCatalog = z
  .object({
    active: z.array(z.string().min(1)).min(1, "ProBro returned no active models"),
    data: z.array(ProBroDataModel).min(1, "ProBro returned no catalog rows"),
    rates: z.record(z.string()).optional(),
  })
  .passthrough()
  .superRefine((catalog, context) => {
    if (new Set(catalog.active).size !== catalog.active.length) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: "ProBro returned duplicate active model IDs" });
    }
    if (new Set(catalog.data.map((row) => row.id)).size !== catalog.data.length) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: "ProBro returned duplicate catalog model IDs" });
    }
    const rows = new Map(catalog.data.map((row) => [row.id, row]));
    for (const id of catalog.active) {
      if (rows.get(id)?.kind !== "chat") continue;
      const rate = catalog.rates?.[id];
      if (rate !== undefined && !RATE_PATTERN.test(rate)) {
        context.addIssue({ code: z.ZodIssueCode.custom, path: ["rates", id], message: "Invalid ProBro price" });
      }
    }
  });

export type ProBroDataModel = z.infer<typeof ProBroDataModel>;

export type ProBroSourceModel = {
  id: string;
  input?: number;
  output?: number;
  modalities?: string[];
};

type ProBroModality = "text" | "image" | "audio" | "video" | "pdf";

function normalizeProBroModalities(input: string[] | undefined): ProBroModality[] | undefined {
  if (input === undefined) return undefined;
  const known = new Set<ProBroModality>(["text", "image", "audio", "video", "pdf"]);
  const values = new Set<ProBroModality>();
  for (const item of input) {
    const modality = item === "file" ? "pdf" : item as ProBroModality;
    if (known.has(modality)) values.add(modality);
  }
  if (values.size === 0) return undefined;
  values.delete("text");
  return ["text", ...[...values].sort()];
}

function baseModalityCategories(input: string[] | undefined) {
  if (!Array.isArray(input)) return undefined;
  const values = new Set<string>();
  for (const raw of input) {
    const modality = raw.toLowerCase();
    if (modality === "text") values.add("text");
    else if (modality === "pdf" || modality === "application/pdf") values.add("pdf");
    else if (modality === "image" || modality.startsWith("image/")) values.add("image");
    else if (modality === "audio" || modality.startsWith("audio/")) values.add("audio");
    else if (modality === "video" || modality.startsWith("video/")) values.add("video");
  }
  return [...values].sort();
}

export function parseProBroRate(rate: string | undefined, price: string | undefined) {
  if (rate !== undefined) {
    const [inputText, outputText] = rate.split("/");
    const input = Number(inputText?.trim());
    const output = Number(outputText?.trim());
    if (
      inputText === undefined || outputText === undefined
      || !Number.isFinite(input) || !Number.isFinite(output)
      || input < 0 || output < 0
    ) return undefined;
    return {
      input: Math.round(input * 1_000_000) / 1_000_000,
      output: Math.round(output * 1_000_000) / 1_000_000,
    };
  }
  if (price !== undefined && /^\s*0\s*\/\s*0\s*$/.test(price)) return { input: 0, output: 0 };
  return undefined;
}

export async function fetchProBroCatalog(fetcher: typeof fetch = fetch) {
  const response = await fetcher(API_ENDPOINT, { headers: { Accept: "application/json" } });
  if (!response.ok) {
    throw new Error(`ProBro catalog request failed: ${response.status} ${response.statusText}`);
  }
  return response.json();
}

function applyVersionDots(id: string) {
  return id
    .replace(/^(qwen\d+)-(\d+)/, "$1.$2")
    .replace(/^(glm-\d+)-(\d+)/, "$1.$2")
    .replace(/^(kimi-k\d+)-(\d+)/, "$1.$2")
    .replace(/^(minimax-m\d+)-(\d+)/, "$1.$2")
    .replace(/^(mimo-v\d+)-(\d+)/, "$1.$2")
    .replace(/^(deepseek-v\d+)-(\d+)/, "$1.$2")
    .replace(/^(gpt-\d+)-(\d+)/, "$1.$2")
    .replace(/^(gemini-\d+)-(\d+)/, "$1.$2")
    .replace(/^(grok-\d+)-(\d+)/, "$1.$2");
}

function idVariants(id: string) {
  const variants = [id];
  const add = (value: string) => {
    if (!variants.includes(value)) variants.push(value);
  };
  add(applyVersionDots(id));
  for (const suffix of ["-free", "-pro"]) {
    if (!id.endsWith(suffix)) continue;
    const stripped = id.slice(0, -suffix.length);
    add(stripped);
    add(applyVersionDots(stripped));
  }
  return variants;
}

function prefixesFor(id: string) {
  if (id.startsWith("claude-")) return ["anthropic"];
  if (id.startsWith("gpt-")) return ["openai"];
  if (id.startsWith("gemini-")) return ["google"];
  if (id.startsWith("grok-")) return ["xai"];
  if (id.startsWith("kimi-")) return ["moonshotai"];
  if (id.startsWith("glm-")) return ["z-ai"];
  if (id.startsWith("qwen")) return ["qwen"];
  if (id.startsWith("minimax-")) return ["minimax"];
  if (id.startsWith("deepseek-")) return ["deepseek"];
  if (id.startsWith("mimo-")) return ["xiaomi"];
  if (
    id.startsWith("mistral-") || id.startsWith("codestral-") || id.startsWith("devstral-")
    || id.startsWith("magistral-") || id.startsWith("ministral-") || id.startsWith("pixtral-")
    || id.startsWith("voxtral-")
  ) return ["mistralai"];
  return [];
}

export function resolveProBroBaseModel(id: string) {
  const explicit = CANONICAL_BASE_MODELS[id];
  if (explicit !== undefined) return explicit;
  for (const variant of idVariants(id)) {
    for (const prefix of prefixesFor(variant)) {
      const resolved = resolveCanonicalBaseModel(`${prefix}/${variant}`);
      if (resolved !== undefined) return resolved;
    }
    const unique = resolveModelMetadataBaseModel(variant);
    if (unique !== undefined) return unique;
  }
  return undefined;
}

type LabMetadata = {
  name?: unknown;
  reasoning?: unknown;
  modalities?: { input?: string[]; output?: string[] };
  limit?: { output?: unknown };
};

type LabCapabilities = { top_k?: unknown };

export function probroV2Set(baseModel: string | undefined) {
  if (baseModel === undefined) return undefined;
  const raw = rawLabModel(baseModel) as { capabilities?: LabCapabilities } | undefined;
  const topK = raw?.capabilities?.top_k;
  return topK === true ? { "capabilities.top_k": false } : undefined;
}

export function buildProBroModel(
  model: ProBroSourceModel,
  existing: ExistingModel | undefined,
  baseModel = existing?.base_model ?? resolveProBroBaseModel(model.id),
  rate = parseProBroRate(
    model.input !== undefined && model.output !== undefined ? `${model.input} / ${model.output}` : undefined,
    undefined,
  ) ?? (existing?.cost?.input !== undefined && existing.cost.output !== undefined
    ? { input: existing.cost.input, output: existing.cost.output }
    : undefined),
): SyncedModel | undefined {
  if (baseModel === undefined) return undefined;
  const raw = rawLabModel(baseModel);
  if (raw === undefined) return undefined;
  if (rate === undefined) return undefined;
  const metadata = modelMetadata(baseModel) as LabMetadata;

  const baseName = typeof metadata.name === "string" ? metadata.name : undefined;
  const name = NAME_OVERRIDES[model.id]
    ?? (existing?.name !== undefined && existing.name !== baseName ? existing.name : undefined);
  const hostInput = normalizeProBroModalities(model.modalities);
  const baseInput = baseModalityCategories(metadata.modalities?.input);
  const modalityDelta: Pick<SyncedBaseModel, "modalities"> | undefined = hostInput !== undefined && JSON.stringify([...hostInput].sort()) !== JSON.stringify(baseInput)
    ? { modalities: { input: hostInput, output: ["text"] } }
    : undefined;
  const baseOutput = typeof metadata.limit?.output === "number" ? metadata.limit.output : undefined;
  const hostOutput = baseOutput !== undefined && baseOutput > 0
    ? Math.min(baseOutput, HOST_OUTPUT_CAP)
    : HOST_OUTPUT_CAP;
  const reasoning = metadata.reasoning === true;
  const controls = reasoning ? REASONING_CONTROLS[baseModel] : undefined;

  const built: SyncedBaseModel = {
    base_model: baseModel,
    ...(name !== undefined ? { name } : {}),
    ...(modalityDelta ?? {}),
    ...(reasoning ? { reasoning: true, reasoning_options: controls === undefined ? [] : reasoningOptions(controls) } : {}),
    cost: { input: rate.input, output: rate.output },
    ...(baseOutput !== hostOutput ? { limit: { output: hostOutput } } : {}),
  };
  return built;
}

export const probro = {
  id: "probro",
  name: "ProBro",
  modelsDir: "providers/probro/models",
  authoritativeHeaders: true,
  // Active routes follow supplier availability; keep authored model files when a route is temporary.
  deleteMissing: false,
  sourceID(model) {
    return model.id;
  },
  missingModelID(model) {
    return model.id;
  },
  skippedNotice(ids) {
    if (ids.length === 0) return [];
    return [
      `${ids.length} ProBro active model(s) were not created because no lab base model or price could be resolved: `
        + ids.map((id) => `\`${id}\``).join(", "),
    ];
  },
  missingNotice(paths) {
    if (paths.length === 0) return [];
    const ids = paths.map((item) => item.replace(/\.toml$/, ""));
    return [
      `ProBro retained ${ids.length} model file(s) not in the current active routes (deleteMissing: false): `
        + ids.slice(0, 8).map((id) => `\`${id}\``).join(", ")
        + (ids.length > 8 ? ", ..." : ""),
    ];
  },
  async fetchModels() {
    return fetchProBroCatalog();
  },
  parseModels(raw) {
    const catalog = ProBroCatalog.parse(raw);
    const rows = new Map(catalog.data.map((row) => [row.id, row]));
    const models: ProBroSourceModel[] = [];
    for (const id of catalog.active) {
      const row = rows.get(id);
      if (row === undefined || row.kind !== "chat") continue;
      const rate = parseProBroRate(catalog.rates?.[id], row.price);
      const modalities = normalizeProBroModalities(row.modalities);
      const base = rate === undefined ? { id } : { id, input: rate.input, output: rate.output };
      models.push(modalities === undefined ? base : { ...base, modalities });
    }
    if (models.length === 0) throw new Error("ProBro returned no active chat models");
    return models.sort((a, b) => a.id.localeCompare(b.id));
  },
  translateModel(model, context) {
    const authored = context.authored(model.id);
    const existingBase = authored?.base_model;
    const baseModel = existingBase !== undefined && rawLabModel(existingBase) !== undefined
      ? existingBase
      : resolveProBroBaseModel(model.id);
    if (baseModel === undefined) return undefined;
    const rate = model.input !== undefined && model.output !== undefined
      ? { input: model.input, output: model.output }
      : undefined;
    const built = buildProBroModel(model, authored, baseModel, rate);
    if (built === undefined) return undefined;
    return {
      id: model.id,
      model: built,
      header: headerFor(baseModel),
      v2Set: {
        ...(probroV2Set(baseModel) ?? {}),
        ...(built.modalities === undefined ? {} : { "modalities.input": exactInputTypes(baseModel) }),
      },
    };
  },
} satisfies SyncProvider<ProBroSourceModel>;
