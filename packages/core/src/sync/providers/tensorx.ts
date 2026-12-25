import { z } from "zod";
import { describeModel } from "../../describe.js";
import { inferKimiFamily } from "../../family.js";
import { toV1Modality } from "../../translate.js";
import type { ExistingModel, SyncProvider, SyncedFullModel, SyncedModel } from "../index.js";
import { MissingReasoningOptionsError } from "../missing-reasoning-options.js";
import { factorBaseModel, modelMetadata, rawLabModel, resolveCanonicalBaseModel } from "./openrouter.js";

const API_ENDPOINT = "https://api.tensorx.ai/v1/model/info";

// TensorX is a LiteLLM-based gateway: GET /v1/model/info reports every served
// model once per backend deployment under one shared model_name. model_info is
// per deployment, so rows are merged deterministically before translation.
// The sync key must be able to see every model: a scoped key would look like a
// mass retirement.
export const TensorXModelInfo = z
  .object({
    mode: z.string().optional(),
    max_input_tokens: z.number().nullable().optional(),
    max_output_tokens: z.number().nullable().optional(),
    max_tokens: z.number().nullable().optional(),
    input_cost_per_token: z.number().nullable().optional(),
    output_cost_per_token: z.number().nullable().optional(),
    cache_read_input_token_cost: z.number().nullable().optional(),
    cache_creation_input_token_cost: z.number().nullable().optional(),
    supports_vision: z.boolean().nullable().optional(),
    supports_video_input: z.boolean().nullable().optional(),
    supports_pdf_input: z.boolean().nullable().optional(),
    supports_audio_input: z.boolean().nullable().optional(),
    supports_audio_output: z.boolean().nullable().optional(),
    supports_reasoning: z.boolean().nullable().optional(),
    supports_function_calling: z.boolean().nullable().optional(),
    supports_response_schema: z.boolean().nullable().optional(),
    supported_openai_params: z.array(z.string()).optional(),
  })
  .passthrough();

export const TensorXModel = z
  .object({
    model_name: z.string(),
    model_info: TensorXModelInfo,
  })
  .passthrough();

export const TensorXResponse = z
  .object({ data: z.array(TensorXModel) })
  .passthrough();

export type TensorXModelInfo = z.infer<typeof TensorXModelInfo>;
export type TensorXModel = z.infer<typeof TensorXModel>;

// Modes the v1 chat mapping can represent. Everything else (image generation,
// rerank, moderation, ocr, video) is left to hand authoring.
const SYNCED_MODES: Record<string, true> = {
  chat: true,
  completion: true,
  responses: true,
  embedding: true,
};

// Modes that count as "chat rows" for the empty-catalog guard.
const CHAT_MODES: Record<string, true> = { chat: true, completion: true, responses: true };

let mergeConflicts: string[] = [];

export const tensorx = {
  id: "tensorx",
  name: "TensorX",
  modelsDir: "providers/tensorx/models",
  // A model dropping off the API for an hour must not delete the file: the
  // delete would lose hand-authored reasoning controls and wire-path headers,
  // and recreate-on-return then fails on MissingReasoningOptionsError. The
  // parseModels guards still catch an outage; retirements are handled by hand
  // against the sync report's missing notices.
  deleteMissing: false,
  async fetchModels() {
    const key = process.env.TENSORX_API_KEY;
    if (!key) {
      throw new Error(
        "TensorX sync requires TENSORX_API_KEY (a key with access to every served model).",
      );
    }
    const response = await fetch(API_ENDPOINT, {
      headers: { Authorization: `Bearer ${key}` },
    });
    if (!response.ok) {
      throw new Error(
        `TensorX request failed: ${response.status} ${response.statusText}. ` +
          "TENSORX_API_KEY must be a TensorX key with access to every served model.",
      );
    }
    return response.json();
  },
  parseModels(raw) {
    mergeConflicts = [];
    const rows = TensorXResponse.parse(raw).data;
    const byID = new Map<string, TensorXModelInfo[]>();
    for (const row of rows) {
      const infos = byID.get(row.model_name) ?? [];
      infos.push(row.model_info);
      byID.set(row.model_name, infos);
    }
    const merged = [...byID.entries()].map(([model_name, infos]) => ({
      model_name,
      model_info: mergeModelInfo(model_name, infos),
    }));
    if (merged.length === 0) {
      throw new Error(
        "TensorX sync: empty model list — refusing to continue (guards the catalog against a scoped key or an outage).",
      );
    }
    const chatRows = merged.filter((m) => CHAT_MODES[m.model_info.mode ?? "chat"] === true).length;
    if (chatRows === 0) {
      throw new Error(
        `TensorX sync: ${merged.length} models fetched but none in a chat mode — refusing to continue (guards the catalog against a scoped key or an outage).`,
      );
    }
    return merged;
  },
  sourceNotices() {
    return mergeConflicts;
  },
  sourceID(model) {
    return model.model_name;
  },
  translateModel(model, context) {
    const id = model.model_name;
    const existing = context.existing(id);

    // Transcription, speech, and any other non-chat modes carry no chat
    // metadata on the gateway. Keep any authored entry exactly as it is;
    // create nothing.
    const mode = model.model_info.mode ?? "chat";
    if (SYNCED_MODES[mode] !== true) {
      const authored = context.authored(id);
      return authored === undefined ? undefined : { id, model: authored as SyncedModel };
    }

    // Embedding files declare their wire endpoint explicitly: without an
    // [api.embeddings] section they would inherit the provider's
    // chat-completions default. Written as a raw v2 body, matching how
    // baseten/nearai/vercel create typed models.
    if (mode === "embedding") {
      return buildEmbeddingModel(model, existing, context.authored(id));
    }
    return buildTensorXBundle(model, existing, context.authored(id), context.v2?.(id));
  },
  skippedNotice(ids) {
    if (ids.length === 0) return [];
    return [
      `${ids.length} TensorX models were not created because the gateway reports no chat metadata for their mode.`,
      `Skipped remote IDs: ${ids.map((id) => `\`${id}\``).join(", ")}`,
    ];
  },
  missingNotice(paths) {
    if (paths.length === 0) return [];
    return [
      `${paths.length} local TensorX models are absent from /v1/model/info and were retained for manual lifecycle review.`,
      `Retained local paths: ${paths.map((file) => `\`${file}\``).join(", ")}`,
    ];
  },
} satisfies SyncProvider<TensorXModel>;

function minimum(values: Array<number | null | undefined>) {
  const present = values.filter((v): v is number => typeof v === "number");
  return present.length === 0 ? null : Math.min(...present);
}

// Conservative cost merge: publish the highest price any deployment charges,
// so the catalog never under-reports what a request can cost.
function maximum(values: Array<number | null | undefined>) {
  const present = values.filter((v): v is number => typeof v === "number");
  return present.length === 0 ? null : Math.max(...present);
}

// Deployment disagreements are reported, then resolved per flag kind:
// `false` for modality flags (advertise no extra input until the backends
// agree), `null` for capability flags (modifies lab/authored behaviour, so
// restate nothing and keep the authored value downstream).
function booleanMerge(values: Array<boolean | null | undefined>, onConflict: false | null) {
  const present = values.filter((v): v is boolean => typeof v === "boolean");
  if (new Set(present).size === 2) return onConflict;
  return present[0];
}

function mergeModelInfo(id: string, infos: TensorXModelInfo[]): TensorXModelInfo {
  const first = infos[0]!;
  if (infos.length === 1) return first;
  const pick = <K extends keyof TensorXModelInfo>(key: K) =>
    infos.map((info) => info[key]);
  for (const key of [
    "max_input_tokens",
    "max_output_tokens",
    "max_tokens",
    "input_cost_per_token",
    "output_cost_per_token",
    "cache_read_input_token_cost",
    "cache_creation_input_token_cost",
    "supports_vision",
    "supports_video_input",
    "supports_pdf_input",
    "supports_audio_input",
    "supports_audio_output",
    "supports_reasoning",
    "supports_function_calling",
    "supports_response_schema",
    "mode",
  ] as const) {
    const values = key === "supports_video_input" || key === "supports_pdf_input"
      ? pick(key).map((v) => v === true)
      : pick(key).filter((v) => v != null);
    if (new Set(values.map(String)).size > 1) {
      mergeConflicts.push(`${id}: deployments disagree on ${key} (${values.join(" / ")}); synced conservatively`);
    }
  }
  // Deterministic mode: the most frequent value, alphabetical on ties. A row
  // without a mode is a chat row.
  const modes = infos.map((info) => info.mode ?? "chat");
  const counts = new Map<string, number>();
  for (const mode of modes) counts.set(mode, (counts.get(mode) ?? 0) + 1);
  const mode = [...counts.entries()]
    .sort(([a, x], [b, y]) => y - x || a.localeCompare(b))
    .at(0)?.[0] ?? first.mode;
  return {
    ...first,
    mode,
    max_input_tokens: minimum(pick("max_input_tokens")),
    max_output_tokens: minimum(pick("max_output_tokens")),
    max_tokens: minimum(pick("max_tokens")),
    input_cost_per_token: maximum(pick("input_cost_per_token")),
    output_cost_per_token: maximum(pick("output_cost_per_token")),
    cache_read_input_token_cost: maximum(pick("cache_read_input_token_cost")),
    cache_creation_input_token_cost: maximum(pick("cache_creation_input_token_cost")),
    supports_vision: booleanMerge(pick("supports_vision"), false),
    // An absent video or PDF flag means "rejected" (see narrowLabModalities), so every deployment must report true.
    supports_video_input: pick("supports_video_input").every((v) => v === true),
    supports_pdf_input: pick("supports_pdf_input").every((v) => v === true),
    supports_audio_input: booleanMerge(pick("supports_audio_input"), false),
    supports_audio_output: booleanMerge(pick("supports_audio_output"), false),
    supports_reasoning: booleanMerge(pick("supports_reasoning"), null),
    supports_function_calling: booleanMerge(pick("supports_function_calling"), null),
    supports_response_schema: booleanMerge(pick("supports_response_schema"), null),
    supported_openai_params: [
      ...new Set(pick("supported_openai_params").flatMap((p) => p ?? [])),
    ].sort(),
  };
}

function price(perToken: number | null | undefined) {
  if (perToken === null || perToken === undefined) return undefined;
  return Math.round(perToken * 1_000_000_000_000) / 1_000_000;
}

type Modality = "text" | "audio" | "image" | "video" | "pdf";
type ModalitiesPair = { input?: string[]; output?: string[] };

function modalityKind(entry: string): Modality {
  return (entry === "pdf" ? "pdf" : toV1Modality(entry)) as Modality;
}

// Per kind: the file's own MIME types, else the lab's, else the generic value.
function filterV2Modalities(
  current: string[] | undefined,
  lab: string[] | undefined,
  allowedV1: Modality[],
): string[] {
  return allowedV1.flatMap((kind) => {
    for (const source of [current, lab]) {
      const matched = source?.filter((entry) => modalityKind(entry) === kind) ?? [];
      if (matched.length > 0) return matched;
    }
    return [kind === "pdf" ? "application/pdf" : kind];
  });
}

// Subtract only the denied kinds from the lab card. Uses openrouter's cached
// modelMetadata (no direct TOML/fs IO in this module) and preserves exact MIME
// detail from the existing provider file's v2 modalities (via context.v2).
// Outputs keep the lab's `output` list, except for audio-only denials; text is
// always retained because the gateway has no text flag. Vision denial also
// removes video, since video input decodes frames into the same image path.
// Video and PDF need an explicit true: the gateway only reports those flags
// where the input works, and answers 400 on every model without them. For
// image and audio, null or undefined inherits.
export function narrowLabModalities(
  canonical: string,
  info: TensorXModelInfo,
  currentV2?: ModalitiesPair,
  labOverride?: ModalitiesPair,
): {
  v1: { input: Modality[]; output: Modality[] } | undefined;
  v2Set: Record<string, unknown> | undefined;
} {
  let lab: ModalitiesPair;
  if (labOverride !== undefined) lab = labOverride;
  else {
    try {
      lab = (modelMetadata(canonical).modalities as ModalitiesPair) ?? {};
    } catch {
      // factorBaseModel surfaces the same missing lab file as its own error.
      lab = {};
    }
  }
  const labV1Input = [...new Set((lab.input ?? []).map(modalityKind))];
  const labV1Output = [...new Set((lab.output ?? []).map(modalityKind))];

  const v1Input = labV1Input.filter((kind) => {
    if (info.supports_vision === false && (kind === "image" || kind === "video")) return false;
    if (info.supports_video_input !== true && kind === "video") return false;
    if (info.supports_pdf_input !== true && kind === "pdf") return false;
    if (info.supports_audio_input === false && kind === "audio") return false;
    return true;
  });
  if (!v1Input.includes("text")) v1Input.unshift("text");
  const v1Output = labV1Output.filter((kind) => !(info.supports_audio_output === false && kind === "audio"));
  if (!v1Output.includes("text")) v1Output.unshift("text");

  // No-op when the denial hit a kind the lab card doesn't have (a typical
  // LiteLLM `supports_audio_output:false` on a text-only model would otherwise
  // write a `[modalities]` block that's identical to the lab — forcing the sync
  // to rewrite the file every hour without ever changing its v1 view).
  if (JSON.stringify(v1Input) === JSON.stringify(labV1Input) && JSON.stringify(v1Output) === JSON.stringify(labV1Output)) {
    return { v1: undefined, v2Set: undefined };
  }

  // ModalitiesV2 requires both `input` and `output` in provider TOMLs
  // (schema-v2.ts:80-85, 924). Carry both filtered sides via v2Set so neither
  // loses MIME detail when factorBaseModel drops it from the v1 override. The
  // lab's MIME types cover a file that narrows for the first time.
  const labV2 = labOverride ?? (rawLabModel(canonical)?.modalities as ModalitiesPair | undefined);
  const v2Set = currentV2 === undefined && labV2 === undefined
    ? undefined
    : {
        "modalities.input": filterV2Modalities(currentV2?.input, labV2?.input, v1Input),
        "modalities.output": filterV2Modalities(currentV2?.output, labV2?.output, v1Output),
      };
  return { v1: { input: v1Input, output: v1Output }, v2Set };
}

function buildEmbeddingModel(
  model: TensorXModel,
  existing: ExistingModel | undefined,
  authored: ExistingModel | undefined,
): { id: string; v2: Record<string, unknown> } | undefined {
  const id = model.model_name;
  const info = model.model_info;
  const input = price(info.input_cost_per_token);
  if (input === undefined) {
    // No token price on the gateway: leave the embedding to hand authoring.
    return undefined;
  }
  const canonical = existing?.base_model ?? authored?.base_model ?? resolveCanonicalBaseModel(id);
  if (canonical === undefined) {
    // No canonical lab file to inherit type/name/modalities from: leave to hand authoring.
    return undefined;
  }
  const contextLimit = info.max_input_tokens ?? existing?.limit?.context;
  const v2: Record<string, unknown> = {
    schema: 2,
    base_model: canonical,
    ...(existing?.base_model_omit !== undefined ? { base_model_omit: existing.base_model_omit } : {}),
    ...(existing?.status !== undefined ? { status: existing.status } : {}),
    limit: contextLimit !== undefined ? { context: contextLimit } : undefined,
    api: {
      embeddings: {
        sdk: { opencodeai: "@opencode/ai/providers/openai-compatible/embeddings" },
      },
    },
    cost: {
      text: {
        input: { price: input },
        output: { price: price(info.output_cost_per_token) ?? 0 },
      },
    },
  };
  return { id, v2 };
}

function buildTensorXBundle(
  model: TensorXModel,
  existing: ExistingModel | undefined,
  authored: ExistingModel | undefined,
  currentV2?: Record<string, unknown>,
): { id: string; model: SyncedModel; v2Set?: Record<string, unknown> } {
  const id = model.model_name;
  const info = model.model_info;

  const input: Modality[] = ["text"];
  if (info.supports_vision === true) input.push("image");
  if (info.supports_video_input === true) input.push("video");
  if (info.supports_pdf_input === true) input.push("pdf");
  if (info.supports_audio_input === true) input.push("audio");
  const output: Modality[] = ["text"];
  if (info.supports_audio_output === true) output.push("audio");

  const inPrice = price(info.input_cost_per_token);
  const outPrice = price(info.output_cost_per_token);
  const cost = inPrice !== undefined && outPrice !== undefined
    ? {
        input: inPrice,
        output: outPrice ?? 0,
        cache_read: price(info.cache_read_input_token_cost) ?? existing?.cost?.cache_read,
        cache_write: price(info.cache_creation_input_token_cost) ?? existing?.cost?.cache_write,
        tiers: existing?.cost?.tiers,
      }
    : existing?.cost;

  const contextLimit = info.max_input_tokens ?? existing?.limit?.context;
  const limit = {
    context: contextLimit,
    input: existing?.limit?.input,
    // max_output_tokens is TensorX's served output cap (their docs derive the
    // per-model output limits from this same API), so it beats the lab card
    // for models served by this gateway.
    output: info.max_output_tokens ?? existing?.limit?.output,
  };

  // A null flag means the gateway does not know; keep the authored value.
  const reasoning = info.supports_reasoning ?? existing?.reasoning;
  const toolCall = info.supports_function_calling ?? existing?.tool_call;
  const temperature = existing?.temperature;
  const structuredOutput = info.supports_response_schema ?? existing?.structured_output;

  // A new model needs researched controls when the flag is true — and when it
  // is unknown (null), because the lab card would then supply reasoning: true
  // and the sync would publish it with no caller control.
  if (reasoning !== false && existing?.reasoning_options === undefined) {
    throw new MissingReasoningOptionsError(
      id,
      "TensorX reasoning controls vary per model; author them before creating this model",
    );
  }

  const canonical = existing?.base_model ?? authored?.base_model ?? resolveCanonicalBaseModel(id);

  if (canonical !== undefined) {
    // Subtract the kinds the gateway does not take. v1 stays generic; v2Set preserves
    // the authored v2 MIME strings (from context.v2) so narrowing never drops
    // format detail.
    const currentV2Modalities = currentV2?.modalities as ModalitiesPair | undefined;
    const narrowed = narrowLabModalities(canonical, info, currentV2Modalities);
    return {
      id,
      model: factorBaseModel(
        canonical,
        {
          type: existing?.type,
          name: existing?.name,
          reasoning,
          reasoning_options: reasoning === true ? existing?.reasoning_options : undefined,
          temperature,
          tool_call: toolCall,
          structured_output: structuredOutput,
          status: existing?.status,
          interleaved: existing?.interleaved,
          limit,
          cost,
          modalities: narrowed.v1,
        },
        limit,
        existing?.base_model === canonical ? existing.base_model_omit : undefined,
      ),
      v2Set: narrowed.v2Set,
    };
  }

  const name = existing?.name ?? id.split("/").pop() ?? id;
  const family = existing?.family ?? inferKimiFamily(id, name);
  const releaseDate = existing?.release_date ?? new Date().toISOString().slice(0, 10);
  // Authored modalities always win: the lab-derived lists carry MIME types
  // (and video) that the gateway's boolean flags cannot reproduce. The
  // flag-derived list is only for a brand-new model with nothing authored.
  const modalities = existing?.modalities
    ?? (input.length > 1 || output.length > 1
      ? { input, output }
      : { input: ["text" as Modality], output: ["text" as Modality] });

  return {
    id,
    model: {
      type: existing?.type,
      name,
      description: existing?.description ?? describeModel({
        id,
        name,
        family,
        reasoning: reasoning ?? false,
        tool_call: toolCall ?? false,
        structured_output: structuredOutput,
        open_weights: existing?.open_weights ?? false,
        limit,
        modalities,
      }),
      family,
      release_date: releaseDate,
      last_updated: existing?.last_updated ?? releaseDate,
      attachment: modalities.input.length > 1,
      reasoning: reasoning ?? false,
      reasoning_options: undefined,
      temperature,
      tool_call: toolCall ?? false,
      structured_output: structuredOutput,
      status: existing?.status,
      interleaved: existing?.interleaved,
      open_weights: existing?.open_weights ?? false,
      cost,
      limit: {
        context: limit.context ?? 0,
        input: limit.input,
        output: limit.output ?? 0,
      },
      modalities,
    } satisfies SyncedFullModel,
  };
}

// Test seam: the fetcher uses the bundle above; this keeps the existing
// model-only helper unchanged for its callers.
export function buildTensorXModel(
  model: TensorXModel,
  existing: ExistingModel | undefined,
  authored: ExistingModel | undefined,
): SyncedModel {
  return buildTensorXBundle(model, existing, authored).model;
}
