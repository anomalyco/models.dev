import { z } from "zod";

import type { ExistingModel, SyncProvider, SyncedModel } from "../index.js";
import { factorBaseModel, rawLabModel, resolveModelMetadataBaseModel } from "./openrouter.js";

// Abacus serves third-party models through RouteLLM. Its model endpoint is
// public and carries the host-specific data the catalog needs (rates,
// modalities, context, tools, `thinking`). RouteLLM publishes those rates in
// USD per token: https://abacus.ai/help/route-llm/ (accessed 2026-10-29).
// https://routellm.abacus.ai/v1/models
const API_ENDPOINT = process.env.ABACUS_MODELS_URL ?? "https://routellm.abacus.ai/v1/models";

const FREEFORM_NOTE = [
  "# tools.freeform: not listed - RouteLLM Chat Completions accepts only",
  "# type \"function\" tools and documents no custom/grammar field",
  "# (https://abacus.ai/help/route-llm/chat-completions, accessed 2026-11-12).",
];

const STRUCTURED_OUTPUT_NOTE = [
  "# Structured output: RouteLLM Chat Completions documents response_format json_object/json_schema",
  "# (https://abacus.ai/help/route-llm/chat-completions, accessed 2026-12-16).",
];

const Rate = z.union([
  z.number().finite().nonnegative(),
  z.string().refine(
    (value) => value.trim() !== "" && Number.isFinite(Number(value)) && Number(value) >= 0,
    "rate must be a finite non-negative number",
  ),
]);

export const AbacusModel = z
  .object({
    id: z.string().min(1),
    display_name: z.string().optional(),
    description: z.string().optional(),
    model_type: z.string(),
    input_modalities: z.array(z.string()).min(1),
    output_modalities: z.array(z.string()).min(1),
    input_token_rate: Rate.optional(),
    output_token_rate: Rate.optional(),
    cached_input_token_rate: Rate.nullish().transform((value) => value ?? undefined),
    context_length: z.number().int().positive().nullish().transform((value) => value ?? undefined),
    max_completion_tokens: z.number().int().positive().nullish().transform((value) => value ?? undefined),
    provider: z.string().optional(),
    tools: z.boolean().optional(),
    thinking: z.boolean().nullish().transform((value) => value ?? undefined),
  })
  .passthrough();

export const AbacusResponse = z
  .object({
    data: z.array(AbacusModel),
  })
  .passthrough();

export type AbacusModel = z.infer<typeof AbacusModel>;

type LabFile = {
  name?: unknown;
  type?: unknown;
  modalities?: unknown;
  limit?: unknown;
};

export const abacus = {
  id: "abacus",
  name: "Abacus",
  modelsDir: "providers/abacus/models",
  // The generated header reports current feed values and is rewritten every sync.
  authoritativeHeaders: true,
  // The public feed is unauthenticated and one response can drop a served
  // model, so ids it no longer lists are retained and reported for manual
  // lifecycle review instead of being deleted on a single absence.
  deleteMissing: false,
  missingNotice(paths) {
    if (paths.length === 0) return [];
    return [
      `${paths.length} local Abacus models were absent from the RouteLLM feed or skipped by the sync and were retained for manual lifecycle review.`,
      `Retained local paths: ${paths.map((item) => `\`${item}\``).join(", ")}`,
    ];
  },
  async fetchModels() {
    const response = await fetch(API_ENDPOINT);
    if (!response.ok) {
      throw new Error(`Abacus models request failed: ${response.status} ${response.statusText}`);
    }
    return response.json();
  },
  parseModels(raw) {
    const models = AbacusResponse.parse(raw).data.filter((model) => model.model_type === "text_generation");
    if (models.length === 0) {
      throw new Error("Abacus catalog returned no text-generation models; refusing an empty feed as authoritative");
    }
    return models;
  },
  sourceID(model) {
    return model.id;
  },
  missingModelID(model, context) {
    // A feed row with no lab metadata and no local file needs a researched
    // definition; a local file is the hand-authored entry for that row.
    if (resolveAbacusBaseModel(model) !== undefined) return undefined;
    return context?.existing(model.id) === undefined ? model.id : undefined;
  },
  translateModel(model, context) {
    const built = buildAbacusModel(
      model,
      context.authored(model.id),
      context.v2?.(model.id),
    );
    if (built === undefined) return undefined;

    return {
      id: model.id,
      model: built.model,
      header: built.header,
      v2Set: built.v2Set,
    };
  },
} satisfies SyncProvider<AbacusModel>;

export function buildAbacusModel(
  model: AbacusModel,
  authored?: ExistingModel,
  existingToml?: Record<string, unknown>,
): { model: SyncedModel; header: string; v2Set?: Record<string, unknown> } | undefined {
  const baseModel = resolveAbacusBaseModel(model, authored?.base_model);
  // Without a lab entry the module cannot author name, description, dates or
  // open_weights; the runner reports it as a missing model instead.
  if (baseModel === undefined) return undefined;
  const lab = rawLabModel(baseModel) as LabFile | undefined;
  const type = typeof lab?.type === "string" ? lab.type : undefined;
  if (type !== undefined && type !== "chat") return undefined;

  const inputKinds = kinds(model.input_modalities);
  const outputKinds = kinds(model.output_modalities);
  const labInput = modalityList(lab?.modalities, "input");
  const previousInput = modalityList(existingToml?.modalities, "input");
  const narrowedInput = labInput === undefined
    ? [...inputKinds].sort()
    : narrowInputs(labInput, previousInput, inputKinds);

  const reasoning = model.thinking === undefined ? authored?.reasoning : model.thinking;
  const reasoningOptions = reasoning === true
    ? authored?.reasoning_options ?? []
    : undefined;

  const labLimit = labLimits(lab);
  const contextLimit = hostLimit(
    "context_length",
    model.context_length,
    labLimit?.context,
    authored?.limit?.context,
  );
  const outputLimit = hostLimit(
    "max_completion_tokens",
    model.max_completion_tokens,
    labLimit?.output,
    authored?.limit?.output,
  );
  const limit = {
    context: contextLimit.value,
    input: authored?.limit?.input,
    output: outputLimit.value,
  };

  const inputRate = feedRate(model.input_token_rate, authored?.cost?.input);
  const outputRate = feedRate(model.output_token_rate, authored?.cost?.output);
  const cost = inputRate !== undefined && outputRate !== undefined
    ? {
      ...authored?.cost,
      input: inputRate,
      output: outputRate,
      cache_read: feedRate(model.cached_input_token_rate, authored?.cost?.cache_read),
    }
    : authored?.cost;

  const modalities = {
    input: toV1Modalities(labInput === undefined ? [...inputKinds].sort() : narrowedInput),
    output: toV1Modalities([...outputKinds].sort()),
  };

  const variant = variantDetails(model, baseModel, lab);
  const modelValues = {
    name: authored?.name ?? variant.name,
    description: authored?.description ?? variant.description,
    attachment: modalities.input.some((value) => value !== "text"),
    reasoning,
    reasoning_options: reasoningOptions,
    temperature: authored?.temperature,
    tool_call: model.tools === undefined ? authored?.tool_call : model.tools,
    structured_output: authored?.structured_output,
    interleaved: authored?.interleaved,
    status: authored?.status,
    limit,
    modalities,
    cost,
  };

  const v2Set = labInput !== undefined && isNarrower(narrowedInput, labInput)
    ? {
      "modalities.input": narrowedInput,
      "modalities.output": toMime(modalityList(lab?.modalities, "output") ?? [...outputKinds]),
    }
    : undefined;

  const notes = [contextLimit.note, outputLimit.note].filter((note) => note !== undefined);

  return {
    model: factorBaseModel(
      baseModel,
      modelValues,
      limit,
      authored?.base_model === baseModel ? authored?.base_model_omit : undefined,
    ),
    header: header(model, {
      structuredOutput: authored?.structured_output === true,
      notes,
    }),
    v2Set,
  };
}

export function resolveAbacusBaseModel(
  model: Pick<AbacusModel, "id" | "provider">,
  existingBase?: string,
) {
  if (existingBase !== undefined) return existingBase;

  const candidates = [model.id];
  const slash = model.id.indexOf("/");
  const bare = slash === -1 ? model.id : model.id.slice(slash + 1);
  if (slash !== -1) candidates.push(bare);
  if (model.provider !== undefined) {
    candidates.push(`${model.provider}/${model.id}`, `${model.provider}/${bare}`);
    const marker = `${model.provider}.`;
    const at = model.id.toLowerCase().indexOf(marker.toLowerCase());
    if (at !== -1) candidates.push(`${model.provider}/${model.id.slice(at + marker.length)}`);
  }

  for (const candidate of new Set(candidates)) {
    const resolved = resolveModelMetadataBaseModel(candidate);
    if (resolved !== undefined) return resolved;
  }
  return undefined;
}

function variantDetails(model: AbacusModel, baseModel: string, lab: LabFile | undefined) {
  const labName = typeof lab?.name === "string" ? lab.name : undefined;
  const baseSlug = baseModel.split("/").at(-1)?.toLowerCase();
  if (labName === undefined || baseSlug === undefined) return {};
  const id = model.id.toLowerCase();
  const at = id.lastIndexOf(baseSlug);
  if (at === -1) return {};
  const tail = id.slice(at + baseSlug.length);
  if (!/^[-_.\s]/.test(tail)) return {};
  const words = tail.replace(/^[-_.\s]+/, "").split(/[-_.\s]+/).filter(Boolean);
  if (words.length === 0) return {};

  const feedName = model.display_name?.trim();
  const name = feedName !== undefined && feedName.toLowerCase() !== labName.toLowerCase()
    ? feedName
    : `${labName} ${words.map((word) => word[0]!.toUpperCase() + word.slice(1)).join(" ")}`;
  const feedDescription = model.description?.trim();
  const description = feedDescription !== undefined
    && feedDescription.toLowerCase() !== name.toLowerCase()
    && feedDescription.toLowerCase() !== labName.toLowerCase()
    ? feedDescription
    : undefined;
  return { name, description };
}

export function hostLimit(
  field: "context_length" | "max_completion_tokens",
  feed: number | undefined,
  lab: number | undefined,
  authored: number | undefined,
): { value?: number; note?: string } {
  if (feed === undefined) return { value: authored };
  if (lab !== undefined && feed > lab) {
    if (authored === feed) {
      return {
        value: authored,
        note: `# RouteLLM ${field} ${feed} extends the lab's ${lab} cap; the authored host limit is kept.`,
      };
    }
    return {
      note: `# RouteLLM ${field} ${feed} is above the lab's ${lab} cap; the lab limit is inherited.`,
    };
  }
  return { value: feed };
}

function kinds(values: string[]) {
  return new Set(values.map((value) => modalityKind(value.toLowerCase())));
}

function modalityKind(value: string) {
  if (value.startsWith("image/")) return "image";
  if (value.startsWith("audio/")) return "audio";
  if (value.startsWith("video/")) return "video";
  if (value === "pdf" || value === "application/pdf") return "pdf";
  return value;
}

type Modality = "text" | "audio" | "image" | "video" | "pdf";

function toV1Modalities(values: string[]): Modality[] {
  const allowed = new Set<string>(["text", "audio", "image", "video", "pdf"]);
  return [...new Set(values.map(modalityKind))].filter((value): value is Modality => allowed.has(value));
}

function perMillion(rate: string | number | undefined) {
  if (rate === undefined) return undefined;
  return Math.round(Number(rate) * 1_000_000 * 1_000_000) / 1_000_000;
}

function flag(value: boolean | undefined) {
  return value === undefined ? "None" : value ? "True" : "False";
}

function feedRate(rate: string | number | undefined, authored: number | undefined) {
  return rate === undefined ? authored : perMillion(rate);
}

function labLimits(lab: LabFile | undefined) {
  const limit = lab?.limit;
  if (limit === null || typeof limit !== "object") return undefined;
  const { context, output } = limit as Record<string, unknown>;
  return {
    context: typeof context === "number" ? context : undefined,
    output: typeof output === "number" ? output : undefined,
  };
}

function isNarrower(values: string[], full: string[] | undefined) {
  return full !== undefined && values.length < full.length;
}

// Keep the authored MIME list (order, variants and any narrower MIME set) when
// it covers the same accepted kinds; otherwise fall back to the lab list,
// filtered to the accepted kinds.
function narrowInputs(labInput: string[], previous: string[] | undefined, accepted: Set<string>) {
  const fromLab = labInput.filter((value) => accepted.has(modalityKind(value)));
  const fromPrevious = previous?.filter((value) => accepted.has(modalityKind(value)));
  if (fromPrevious === undefined) return fromLab;
  const labKinds = new Set(fromLab.map(modalityKind));
  const previousKinds = new Set(fromPrevious.map(modalityKind));
  const sameKinds = labKinds.size === previousKinds.size && [...labKinds].every((kind) => previousKinds.has(kind));
  return sameKinds ? fromPrevious : fromLab;
}

function header(
  model: AbacusModel,
  options: { structuredOutput: boolean; notes: string[] },
) {
  const lines = [
    "# Source: https://routellm.abacus.ai/v1/models",
    "# RouteLLM reasoning: /v1/models exposes only `thinking`; the provider API has no",
    "# toggle, effort or budget request field (provider.toml audit, 2026-06-25).",
    ...(/(?:^|[\/.])gpt-[5-9]/.test(model.id) ? FREEFORM_NOTE : []),
    ...(options.structuredOutput ? STRUCTURED_OUTPUT_NOTE : []),
    ...options.notes,
    `# RouteLLM input_modalities: ${JSON.stringify(model.input_modalities)}`,
    `# RouteLLM output_modalities: ${JSON.stringify(model.output_modalities)}`,
    `# RouteLLM context_length: ${model.context_length ?? "None"}`,
    `# RouteLLM max_completion_tokens: ${model.max_completion_tokens ?? "None"}`,
    `# RouteLLM input_token_rate: ${model.input_token_rate ?? "None"}`,
    `# RouteLLM output_token_rate: ${model.output_token_rate ?? "None"}`,
    `# RouteLLM cached_input_token_rate: ${model.cached_input_token_rate ?? "None"}`,
    `# RouteLLM thinking: ${flag(model.thinking)}`,
    `# RouteLLM tools: ${flag(model.tools)}`,
  ];
  return `${lines.join("\n")}\n`;
}

function modalityList(value: unknown, side: "input" | "output") {
  if (value === null || typeof value !== "object") return undefined;
  const list = (value as Record<string, unknown>)[side];
  if (!Array.isArray(list) || !list.every((item) => typeof item === "string")) return undefined;
  return list as string[];
}

function toMime(values: string[]) {
  return values.map((value) => value === "pdf" ? "application/pdf" : value);
}
