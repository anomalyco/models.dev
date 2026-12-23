import { z } from "zod";

import type { ExistingModel, SyncedFullModel, SyncedModel, SyncProvider } from "../index.js";
import { inheritedOutput } from "./cortecs.js";
import { factorBaseModel, modelMetadata, rawLabModel, resolveModelMetadataBaseModel } from "./openrouter.js";

const API_ENDPOINT = "https://api.trustedtokens.eu/integrations/models?format=default";
const MIN_REMOTE_MODELS = 10;
const AUTO_ID = "auto";

const GROUP_PREFIX = /^(?:tng|tng-internal|tng-embedding|tng-decision)\//i;
const QUANT_SUFFIX = /-(?:fp8|fp4|fp6|int4|int8|awq|gptq|gguf|bf16|fp16|fp32|nf4)$/i;
const DATE_SUFFIX = /-\d{4}$/;
const LONG_CONTEXT_SUFFIX = /-long-context$/i;
const EFFORT_ORDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "default"] as const;
type Effort = (typeof EFFORT_ORDER)[number];

// Lab ids differ from the host's ids in a few predictable places.
const PREFIX_ALIASES: Record<string, string> = {
  qwen: "alibaba",
  "zai-org": "zhipuai",
  "z-ai": "zhipuai",
  "deepseek-ai": "deepseek",
  mistralai: "mistral",
  "meta-llama": "meta",
  "amazon-fmr": "amazon",
  "alibaba-nlp": "alibaba",
  "perplexity-ai": "perplexity",
};

// Host ids with no lab file of the same name.
const BASE_MODEL_ALIASES: Record<string, string> = {
  "amazon/ergo": "amazon/ergo-1.0",
  "zhipuai/glm-5.3-long-context": "zhipuai/glm-5.3",
};

const TrustedTokensPricing = z
  .object({
    currency: z.string().optional(),
    unit: z.string().optional(),
    input: z.union([z.string(), z.number()]).nullable().optional(),
    output: z.union([z.string(), z.number()]).nullable().optional(),
    cache_read: z.union([z.string(), z.number()]).nullable().optional(),
  })
  .passthrough();

export const TrustedTokensModel = z
  .object({
    id: z.string().trim().min(1),
    name: z.string().trim().min(1),
    model_type: z.string().min(1),
    description: z.string().nullable().optional(),
    hugging_face_id: z.string().nullable().optional(),
    aliases: z.array(z.string()).default([]),
    is_free: z.boolean().optional(),
    quantization: z.string().nullable().optional(),
    status: z.string().min(1).optional(),
    context_length: z.number().int().positive(),
    max_input_tokens: z.number().int().nonnegative().nullable().optional(),
    max_output_tokens: z.number().int().nonnegative().nullable().optional(),
    max_completion_tokens: z.number().int().nonnegative().nullable().optional(),
    input_modalities: z.array(z.string().min(1)).min(1),
    output_modalities: z.array(z.string().min(1)).min(1),
    pricing: TrustedTokensPricing.nullable().optional(),
    capabilities: z
      .object({
        tools: z.boolean(),
        json_mode: z.boolean(),
        json_schema: z.boolean(),
        vision: z.boolean().nullable().optional(),
        pdf_input: z.boolean().nullable().optional(),
        streaming: z.boolean().nullable().optional(),
      })
      .passthrough(),
    supported_sampling_parameters: z.array(z.string()),
    reasoning: z
      .object({
        supported: z.boolean(),
        supported_efforts: z.array(z.string()).nullable().optional(),
        default_effort: z.string().nullable().optional(),
        can_disable: z.boolean().nullable().optional(),
      })
      .passthrough()
      .nullable()
      .optional(),
    creator: z.object({ name: z.string().optional(), url: z.string().optional() }).passthrough().nullable().optional(),
  })
  .passthrough()
  .superRefine((model, ctx) => {
    if (model.model_type === "chat" && model.supported_sampling_parameters.length === 0) {
      ctx.addIssue({
        code: "custom",
        message: "chat rows must state at least one supported sampling parameter",
        path: ["supported_sampling_parameters"],
      });
    }
  });

export const TrustedTokensResponse = z
  .object({
    data: z.array(TrustedTokensModel),
  })
  .passthrough();

export type TrustedTokensModel = z.infer<typeof TrustedTokensModel>;

export const trustedtokens = {
  id: "trustedtokens",
  name: "TrustedTokens",
  modelsDir: "providers/trustedtokens/models",
  deleteMissing: true,
  maxDeletionRatio: 1 / 3,
  sourceID(model) {
    return isChatModel(model) ? catalogID(model.id) : undefined;
  },
  missingModelID(model, context?: { existing(id: string): ExistingModel | undefined }) {
    if (!isChatModel(model)) return undefined;
    const id = catalogID(model.id);
    if (hasUnknownEfforts(model)) return id;
    const existing = context?.existing(id);
    const canonical = existing?.base_model ?? (id === AUTO_ID ? undefined : resolveTrustedTokensBaseModel(model));
    const labReasons = canonical === undefined ? false : modelMetadata(canonical).reasoning === true;
    if (reasoningNeedsManualReview(model, existing, labReasons)) return id;
    if (id === AUTO_ID) return undefined;
    return canonical === undefined ? id : undefined;
  },
  sourceNotices(models) {
    const unsupported = models.filter(hasUnknownEfforts).map((model) => catalogID(model.id));
    if (unsupported.length === 0) return [];
    return [
      `${unsupported.length} TrustedTokens models were skipped because supported_efforts contains values outside the catalog schema: ${unsupported.map((id) => `\`${id}\``).join(", ")}`,
    ];
  },
  skippedNotice(ids) {
    if (ids.length === 0) return [];
    return [
      `${ids.length} TrustedTokens chat models need manual review (no matching lab model under models/, unknown reasoning effort values, or missing reasoning controls) and were not synced.`,
      `Skipped remote IDs: ${ids.map((id) => `\`${id}\``).join(", ")}`,
    ];
  },
  async fetchModels() {
    return fetchTrustedTokensModels();
  },
  parseModels(raw) {
    return parseTrustedTokensModels(raw);
  },
  translateModel(model, context) {
    if (!isChatModel(model)) return undefined;
    if (hasUnknownEfforts(model)) return undefined;
    const id = catalogID(model.id);
    const existing = context.existing(id);
    const authored = context.authored(id);
    const canonical = existing?.base_model ?? (id === AUTO_ID ? undefined : resolveTrustedTokensBaseModel(model));
    if (existing === undefined && canonical === undefined && id !== AUTO_ID) return undefined;
    const labReasons = canonical === undefined ? false : modelMetadata(canonical).reasoning === true;
    if (reasoningNeedsManualReview(model, existing, labReasons)) return undefined;

    const linkedModalities = canonical === undefined
      ? undefined
      : linkedModalitiesFor(canonical, model, context.v2?.(id)?.modalities);
    const built = buildTrustedTokensModel(model, canonical, existing, authored, linkedModalities);
    const notice = contextNotice(model, id, canonical, existing);
    const baseV2Set = canonical !== undefined
      ? linkedModalities?.v2Set
      : (id === AUTO_ID ? standaloneV2Set(model) : undefined);
    const v2Set = withCacheCapability(model, baseV2Set);
    return {
      id,
      model: built,
      header: defaultHeader(),
      ...(v2Set === undefined ? {} : { v2Set }),
      ...(notice === undefined ? {} : { notices: [notice] }),
    };
  },
} satisfies SyncProvider<TrustedTokensModel>;

export async function fetchTrustedTokensModels(fetcher: typeof fetch = fetch) {
  const response = await fetcher(API_ENDPOINT, { headers: { Accept: "application/json" } });
  if (!response.ok) {
    throw new Error(`TrustedTokens integrations models request failed: ${response.status} ${response.statusText}`);
  }
  return response.json();
}

export function parseTrustedTokensModels(raw: unknown): TrustedTokensModel[] {
  const models = TrustedTokensResponse.parse(raw).data;
  if (models.length < MIN_REMOTE_MODELS) {
    throw new Error(
      `TrustedTokens integrations endpoint returned only ${models.length} models; refusing to sync (a partial response would delete the catalog)`,
    );
  }
  const seen = new Set<string>();
  const paths = new Set<string>();
  for (const model of models) {
    assertSafeRelativeId(model.id);
    const id = catalogID(model.id);
    assertSafeRelativeId(id);
    if (seen.has(model.id)) throw new Error(`TrustedTokens lists ${model.id} twice`);
    seen.add(model.id);
    const pathKey = id.toLowerCase();
    if (paths.has(pathKey)) throw new Error(`TrustedTokens lists two models mapped to the same catalog path: ${id}`);
    paths.add(pathKey);
  }
  return models;
}

function assertSafeRelativeId(id: string) {
  if (
    id.startsWith("/") ||
    id.includes("\\") ||
    id.split("/").some((part) => part === "" || part === "." || part === "..")
  ) {
    throw new Error(`Unsafe model id in TrustedTokens response: ${JSON.stringify(id)}`);
  }
}

/**
 * The host groups internal, embedding and decision models behind a routing
 * prefix that is not part of the model's catalog slug. `tngtech/` is a lab
 * name, not a group, and is kept.
 */
export function catalogID(remoteID: string) {
  return remoteID.replace(GROUP_PREFIX, "");
}

function isChatModel(model: TrustedTokensModel) {
  return model.model_type === "chat" && outputModalities(model).includes("text");
}

function defaultHeader() {
  const accessed = new Date().toISOString().slice(0, 10);
  return [
    `# Catalog: ${API_ENDPOINT} (accessed ${accessed}).`,
    "# Pricing: the host publishes EUR per 1M tokens; omitted here rather than converted to USD.",
  ].join("\n") + "\n";
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

export function resolveTrustedTokensBaseModel(
  model: Pick<TrustedTokensModel, "id" | "hugging_face_id">,
): string | undefined {
  const sources = [model.hugging_face_id, model.id].filter(
    (value): value is string => typeof value === "string" && value.length > 0,
  );
  for (const source of sources) {
    const resolved = resolveCandidate(source);
    if (resolved !== undefined) return resolved;
  }
  return undefined;
}

function resolveCandidate(raw: string) {
  const stripped = raw.replace(GROUP_PREFIX, "");
  const [rawPrefix, ...restParts] = stripped.split("/");
  if (rawPrefix === undefined || restParts.length === 0) {
    return resolveModelMetadataBaseModel(stripped);
  }
  const rest = restParts.join("/");
  const prefix = PREFIX_ALIASES[rawPrefix.toLowerCase()] ?? rawPrefix;
  const base = `${prefix}/${rest}`;
  const vendor = new RegExp(`^${escapeRegExp(rawPrefix)}-`, "i");
  const vendorless = `${prefix}/${rest.replace(vendor, "")}`;
  for (const value of [base, vendorless]) {
    const alias = BASE_MODEL_ALIASES[value.toLowerCase()];
    if (alias !== undefined) {
      const match = resolveModelMetadataBaseModel(alias);
      if (match !== undefined) return match;
    }
    for (const candidate of variants(value)) {
      const match = resolveModelMetadataBaseModel(candidate);
      if (match !== undefined) return match;
    }
  }
  return resolveModelMetadataBaseModel(stripped);
}

function variants(value: string) {
  const result = new Set<string>([value]);
  let stripped = value;
  for (const suffix of [QUANT_SUFFIX, DATE_SUFFIX, LONG_CONTEXT_SUFFIX]) {
    stripped = stripped.replace(suffix, "");
    result.add(stripped);
  }
  result.add(value.replace(QUANT_SUFFIX, "").replace(DATE_SUFFIX, "").replace(LONG_CONTEXT_SUFFIX, ""));
  return result;
}

function escapeRegExp(value: string) {
  return value.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

type Modality = "text" | "audio" | "image" | "video" | "pdf";

function modalityKind(value: string): Modality | undefined {
  const lower = value.toLowerCase();
  if (lower === "text") return "text";
  if (lower === "image" || lower.startsWith("image/")) return "image";
  if (lower === "audio" || lower.startsWith("audio/")) return "audio";
  if (lower === "video" || lower.startsWith("video/")) return "video";
  if (lower === "file" || lower === "pdf" || lower === "application/pdf") return "pdf";
  return undefined;
}

function modalities(values: string[] | undefined, fallback: Modality[]): Modality[] {
  const result = (values ?? [])
    .map(modalityKind)
    .filter((value): value is Modality => value !== undefined);
  return [...new Set(result.length > 0 ? result : fallback)];
}

function inputModalities(model: TrustedTokensModel) {
  const input = modalities(model.input_modalities, ["text"]);
  if (model.capabilities?.pdf_input === true && !input.includes("pdf")) input.push("pdf");
  return input;
}

function outputModalities(model: TrustedTokensModel) {
  return modalities(model.output_modalities, ["text"]);
}

function exactKinds(kinds: Modality[], lab: string[]) {
  return kinds.flatMap((kind) => {
    const mime = kind === "pdf" ? "application/pdf" : kind;
    const exact = lab.filter((item) => item === mime || item.startsWith(`${mime}/`));
    return exact.length > 0 ? exact : [mime];
  });
}

// The integrations endpoint lists modality kinds only (image, text). A new
// base_model file takes the lab's exact MIME types of each listed kind, so it
// doesn't write the generic kind where the lab names formats.
type Modalities = { input: Modality[]; output: Modality[] };
type ExistingV2Modalities = { input?: unknown; output?: unknown };

function stringList(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((item): item is string => typeof item === "string") ? value : undefined;
}

function sameKinds(a: Modality[], b: Modality[]) {
  const left = new Set(a);
  const right = new Set(b);
  return left.size === right.size && [...left].every((kind) => right.has(kind));
}

function labModalities(canonical: string) {
  const raw = rawLabModel(canonical);
  const rawModalities = raw?.modalities as { input?: unknown; output?: unknown } | undefined;
  const rawInput = stringList(rawModalities?.input);
  const rawOutput = stringList(rawModalities?.output);
  if (rawInput !== undefined && rawOutput !== undefined) {
    return {
      inputExact: rawInput,
      outputExact: rawOutput,
      inputKinds: modalities(rawInput, ["text"]),
      outputKinds: modalities(rawOutput, ["text"]),
    };
  }
  const metadata = modelMetadata(canonical).modalities as { input?: unknown; output?: unknown } | undefined;
  const metaInput = stringList(metadata?.input);
  const metaOutput = stringList(metadata?.output);
  if (metaInput === undefined || metaOutput === undefined) return undefined;
  return {
    inputExact: metaInput,
    outputExact: metaOutput,
    inputKinds: modalities(metaInput, ["text"]),
    outputKinds: modalities(metaOutput, ["text"]),
  };
}

export interface LinkedModalitiesPlan {
  v1?: Modalities;
  v2Set?: Record<string, unknown>;
  preserveExisting?: boolean;
}

// A linked provider file takes only real modality deltas. When the served kinds
// match the lab's, nothing is written and the lab's exact MIME list is inherited.
// When a side differs, both sides in the resulting table are written with exact
// MIME entries (the served kinds only), preserving any authored MIME list for
// kinds it still serves.
export function linkedModalitiesFor(
  canonical: string,
  model: TrustedTokensModel,
  existingModalities?: unknown,
): LinkedModalitiesPlan {
  const lab = labModalities(canonical);
  if (lab === undefined) return {};
  const servedInput = inputModalities(model);
  const servedOutput = outputModalities(model);
  const inputDiffers = !sameKinds(servedInput, lab.inputKinds);
  const outputDiffers = !sameKinds(servedOutput, lab.outputKinds);

  const existingRaw = existingModalities !== null && typeof existingModalities === "object"
    ? existingModalities as ExistingV2Modalities
    : undefined;
  const existingInput = stringList(existingRaw?.input);
  const existingOutput = stringList(existingRaw?.output);
  const existingInputKinds = existingInput === undefined ? undefined : modalities(existingInput, []);
  const existingOutputKinds = existingOutput === undefined ? undefined : modalities(existingOutput, []);
  const keepInput = existingInput !== undefined && existingInputKinds !== undefined
    && existingInputKinds.length > 0 && sameKinds(existingInputKinds, servedInput);
  const keepOutput = existingOutput !== undefined && existingOutputKinds !== undefined
    && existingOutputKinds.length > 0 && sameKinds(existingOutputKinds, servedOutput);

  if (!inputDiffers && !outputDiffers) {
    if (keepInput && keepOutput) {
      return {
        v1: { input: servedInput, output: servedOutput },
        preserveExisting: true,
        v2Set: { "modalities.input": existingInput, "modalities.output": existingOutput },
      };
    }
    return {};
  }

  const inputExact = keepInput ? existingInput : exactKinds(servedInput, lab.inputExact);
  const outputExact = keepOutput ? existingOutput : exactKinds(servedOutput, lab.outputExact);
  return {
    v1: { input: servedInput, output: servedOutput },
    v2Set: { "modalities.input": inputExact, "modalities.output": outputExact },
  };
}

export function exactModalitiesFor(canonical: string, model: TrustedTokensModel) {
  const plan = linkedModalitiesFor(canonical, model);
  if (plan.v1 === undefined || plan.v2Set === undefined) return undefined;
  return {
    modalities: {
      input: plan.v2Set["modalities.input"],
      output: plan.v2Set["modalities.output"],
    },
  };
}

function unknownEfforts(model: TrustedTokensModel) {
  if (model.reasoning?.supported !== true) return [];
  const known = new Set<string>(EFFORT_ORDER);
  return (model.reasoning.supported_efforts ?? []).filter((value) => !known.has(value));
}

function hasUnknownEfforts(model: TrustedTokensModel) {
  return unknownEfforts(model).length > 0;
}

function effortOptions(values: string[] | null | undefined) {
  const efforts = EFFORT_ORDER.filter((effort) => (values ?? []).includes(effort));
  return efforts.length > 1 ? [{ type: "effort" as const, values: [...efforts] as Effort[] }] : undefined;
}

// Existing authored controls (including an explicit [] always-on claim) are
// authoritative. Without them, a reasoning model needs the endpoint to advertise
// at least one supported effort; endpoint silence or a missing reasoning object
// must not become an always-on claim.
function reasoningNeedsManualReview(
  model: TrustedTokensModel,
  existing: ExistingModel | undefined,
  labReasons: boolean,
) {
  if (existing?.reasoning_options !== undefined) return false;
  const endpoint = model.reasoning;
  if (endpoint?.supported === true) return (endpoint.supported_efforts ?? []).length === 0;
  if (endpoint?.supported === false) return false;
  return (existing?.reasoning ?? labReasons) === true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasPositiveCacheRead(model: TrustedTokensModel) {
  const value = model.pricing?.cache_read;
  if (value === null || value === undefined) return false;
  const number = Number(value);
  return Number.isFinite(number) && number > 0;
}

function withCacheCapability(
  model: TrustedTokensModel,
  v2Set: Record<string, unknown> | undefined,
) {
  if (!hasPositiveCacheRead(model)) return v2Set;
  return {
    ...v2Set,
    "capabilities.cache": (current: unknown) => (current === false || isRecord(current) ? current : { implicit: true }),
  };
}

function statusFor(model: TrustedTokensModel, existing: ExistingModel | undefined) {
  if (model.status === "deprecated") return "deprecated" as const;
  if (model.status === "active" && existing?.status === "deprecated") return undefined;
  return existing?.status;
}

function effectiveContext(
  model: TrustedTokensModel,
  canonical: string | undefined,
  existing: ExistingModel | undefined,
) {
  const reported = model.context_length;
  const labContext = canonical === undefined
    ? undefined
    : modelMetadata(canonical).limit as { context?: number } | undefined;
  if (
    canonical !== undefined &&
    typeof labContext?.context === "number" &&
    reported > labContext.context
  ) {
    return {
      context: existing?.limit?.context ?? labContext.context,
      notice: `${model.id}: integrations endpoint reports context ${reported}, above the lab's ${labContext.context}; keeping the lab window`,
    };
  }
  return { context: reported, notice: undefined };
}

function contextNotice(
  model: TrustedTokensModel,
  id: string,
  canonical: string | undefined,
  existing: ExistingModel | undefined,
) {
  const { notice } = effectiveContext(model, canonical, existing);
  return notice?.replace(model.id, id);
}

function reportedOutput(model: TrustedTokensModel, context: number) {
  const value = model.max_output_tokens ?? model.max_completion_tokens;
  return typeof value === "number" && value > 0 && value < context ? value : undefined;
}

function standaloneV2Set(model: TrustedTokensModel) {
  const sampling = new Set(model.supported_sampling_parameters ?? []);
  return {
    "capabilities.top_p": sampling.has("top_p"),
    "capabilities.top_k": sampling.has("top_k"),
  };
}

export function buildTrustedTokensModel(
  model: TrustedTokensModel,
  canonical: string | undefined,
  existing: ExistingModel | undefined,
  authored: ExistingModel | undefined = existing,
  linkedModalities?: LinkedModalitiesPlan,
): SyncedModel {
  const capabilities = model.capabilities ?? {};
  const input = inputModalities(model);
  const output = outputModalities(model);
  const sampling = new Set(model.supported_sampling_parameters ?? []);
  const labReasons = canonical === undefined ? undefined : modelMetadata(canonical).reasoning === true;
  const reasoning = model.reasoning?.supported ?? existing?.reasoning ?? labReasons ?? false;
  if (reasoning && hasUnknownEfforts(model)) {
    throw new Error(`${model.id}: unsupported reasoning effort value(s): ${unknownEfforts(model).join(", ")}`);
  }
  if (reasoning && reasoningNeedsManualReview(model, existing, labReasons ?? false)) {
    throw new Error(`${model.id}: reasoning controls missing; supported_efforts is absent or empty`);
  }
  const reasoningOptions = reasoning
    ? existing?.reasoning_options ?? effortOptions(model.reasoning?.supported_efforts)
    : undefined;
  const toolCall = capabilities.tools === true;
  const structuredOutput = capabilities.json_schema === true || capabilities.json_mode === true;
  const temperature = sampling.has("temperature");
  const attachment = input.some((value) => value !== "text");
  const status = statusFor(model, existing);
  const { context } = effectiveContext(model, canonical, existing);

  if (canonical !== undefined) {
    const outputLimit = reportedOutput(model, context)
      ?? authored?.limit?.output
      ?? inheritedOutput(canonical, context);
    const limit = {
      context,
      input: existing?.limit?.input,
      output: outputLimit,
    };
    const modalitiesPlan = linkedModalities ?? linkedModalitiesFor(canonical, model);
    const {
      base_model: _baseModel,
      base_model_omit: _baseModelOmit,
      modalities: _existingModalities,
      ...current
    } = existing ?? {};
    const values = {
      ...current,
      attachment,
      reasoning,
      reasoning_options: reasoning ? reasoningOptions : undefined,
      temperature,
      tool_call: toolCall,
      structured_output: structuredOutput,
      status,
      interleaved: reasoning ? existing?.interleaved ?? { field: "reasoning_content" } : existing?.interleaved,
      limit,
      ...(modalitiesPlan.v1 === undefined ? {} : { modalities: modalitiesPlan.v1 }),
    } as SyncedFullModel;
    const factored = factorBaseModel(
      canonical,
      values,
      limit,
      existing?.base_model === canonical ? existing.base_model_omit : undefined,
    );
    return modalitiesPlan.preserveExisting && modalitiesPlan.v1 !== undefined
      ? { ...factored, modalities: modalitiesPlan.v1 } as SyncedModel
      : factored;
  }

  const { base_model: _baseModel, base_model_omit: _baseModelOmit, ...current } = existing ?? {};
  const releaseDate = current.release_date ?? today();
  const lastUpdated = current.last_updated ?? releaseDate;
  const limit = {
    ...current.limit,
    context,
    output: reportedOutput(model, context) ?? current.limit?.output ?? context,
  };
  return {
    ...current,
    type: current.type ?? (existing === undefined ? "chat" : undefined),
    name: current.name ?? model.name,
    description: current.description ?? (model.description?.trim() || `${model.name} served by TrustedTokens.`),
    family: current.family,
    release_date: releaseDate,
    last_updated: lastUpdated,
    attachment,
    reasoning,
    reasoning_options: reasoning ? reasoningOptions : undefined,
    temperature,
    tool_call: toolCall,
    structured_output: structuredOutput,
    knowledge: current.knowledge,
    open_weights: current.open_weights ?? Boolean(model.hugging_face_id),
    status,
    interleaved: reasoning ? current.interleaved ?? { field: "reasoning_content" } : current.interleaved,
    limit,
    modalities: { input, output },
  } satisfies SyncedFullModel;
}
