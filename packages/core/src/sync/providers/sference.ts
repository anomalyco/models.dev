import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { z } from "zod";

import { describeModel } from "../../describe.js";
import { inferKimiFamily, ModelFamilyValues } from "../../family.js";
import type { ExistingModel, SyncProvider, SyncedFullModel, SyncedModel } from "../index.js";
import { factorBaseModel } from "./openrouter.js";

// Wire levels low to high (v2 files keep them sorted low to high).
const EFFORT_ORDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
type Effort = (typeof EFFORT_ORDER)[number];

// The OpenAI-compatible /v1/models endpoint is public (auth-optional): anonymous
// callers get the platform_status=available catalog with per-1M-token USD
// pricing, so no SFERENCE_API_KEY is required for sync. A key, when set, only
// unlocks private BYOM models and per-user pricing overrides.
const API_ENDPOINT = "https://api.sference.com/v1/models";
const MODELS_DIR = path.join(import.meta.dirname, "..", "..", "..", "..", "..", "models");

// Map the org prefix in sference model IDs (e.g. "zai-org/GLM-5.2") to the
// models.dev metadata provider namespace where the canonical entry lives. Only
// non-identity mappings are listed; an org absent here falls back to itself.
const ORG_TO_MODEL_PROVIDER: Record<string, string | undefined> = {
  Qwen: "alibaba",
  "zai-org": "zhipuai",
  MiniMaxAI: "minimax",
  "deepseek-ai": "deepseek",
  "meta-llama": "meta",
  Cloudflare: "cloudflare",
  // Base Labs publishes under its own org on Hugging Face; models.dev files its
  // models under the provider id the first host used.
  baselabs: "baseten",
};

const CapabilityFlag = z
  .object({
    supported: z.boolean().default(false),
  })
  .passthrough();

// `mandatory` / `supported_efforts` are defined like OpenRouter's
// `reasoning.mandatory` / `reasoning.supported_efforts` (SFE-309): the effort values this
// model accepts, highest first, `none` included exactly when thinking is not mandatory.
// Several wire levels may map onto the same template depth (see provider.toml).
const EffortLevel = z.enum(EFFORT_ORDER);

const ThinkingCapability = z
  .object({
    supported: z.boolean().default(false),
    mandatory: z.boolean().default(false),
    // null: no allowlist (every level accepted, it may have no effect).
    supported_efforts: z.array(EffortLevel).nullable().optional(),
    types: z
      .object({
        enabled: CapabilityFlag.optional(),
        adaptive: CapabilityFlag.optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

const ModelCapabilities = z
  .object({
    image_input: CapabilityFlag.optional(),
    pdf_input: CapabilityFlag.optional(),
    thinking: ThinkingCapability.optional(),
    tools: CapabilityFlag.optional(),
  })
  .passthrough();

const Pricing = z
  .object({
    input_per_million_usd: z.number().nullable().optional(),
    output_per_million_usd: z.number().nullable().optional(),
    cached_input_per_million_usd: z.number().nullable().optional(),
  })
  .passthrough();

export const SferenceModel = z
  .object({
    id: z.string(),
    object: z.literal("model").default("model"),
    created: z.number(),
    owned_by: z.string().default("sference"),
    display_name: z.string(),
    provider: z.string().nullable().optional(),
    // `decisions` rows (Cloudflare Clef, Base Labs Mammoth) are System One
    // decision models with no chat API; the catalog may grow further modalities,
    // so parse any string and let translateModel keep chat models only.
    modality: z.string().default("text_generation"),
    capabilities: ModelCapabilities.optional(),
    context_tokens: z.number().int().nullable().optional(),
    // Per-1M-token USD pricing (nullable when a model has no list price).
    pricing: Pricing.nullable().optional(),
    // ISO 8601 release date (YYYY-MM-DD), curated per model; distinct from
    // `created`, which is just int(time.time()) for cache-busting.
    released: z.string().nullable().optional(),
    // Lifecycle: the id this one is served by (an alias), and the date the
    // platform retires this id on (YYYY-MM-DD), after which it stops resolving.
    alias_of: z.string().nullable().optional(),
    retires_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  })
  .passthrough();

export const SferenceResponse = z
  .object({
    object: z.literal("list").default("list"),
    data: z.array(SferenceModel),
  })
  .passthrough();

export type SferenceModel = z.infer<typeof SferenceModel>;

// Decision rows are served on POST /v1/systemone with System One's {model, state,
// questions} body and answer with probabilities, not generated text, so they have no
// chat API, stay out of v1, and are written as a whole v2 document (the v1-shaped
// path can't carry `type` or an API table). The lab entry (via base_model) supplies
// type, modalities and limits; the catalog supplies the price and the API table.
// Media goes in a top-level `images` list next to `state`, the placement the generic
// decisions entry sends (sference-platform's DecisionTransport reads `request.images`),
// so the default `assets` placement is overridden. Verified against
// sference-platform 2026-12-27: apps/api/sference_api/decisions/controller.py,
// sference_messaging/decision_transport.py.
const DECISION_HEADER =
  "# Decision model: POST https://api.sference.com/v1/systemone with a state and typed questions (choice, noul or score);\n" +
  "# it returns probabilities and generates no text.\n" +
  "# Source: https://api.sference.com/v1/models (public catalog, prices USD per MTok, accessed 2026-12-27).\n";

export function buildSferenceDecisionModel(
  model: SferenceModel,
  existing: Record<string, unknown> | undefined,
  baseModel: string | undefined,
): Record<string, unknown> | undefined {
  // Without a lab entry there is no source for the decision model's type,
  // modalities or limits, so leave it to a human rather than guess.
  if (baseModel === undefined) return undefined;
  const doc: Record<string, unknown> = { schema: 2, v2_only: true, base_model: baseModel };
  // `name` inherits from the lab entry. Every other host of these models (Clef on
  // AMD, Baseten, Concentrate, DeepInfra, Melious, Sarvam, Vercel, OpenRouter;
  // mammoth-1 on Baseten, Concentrate, Vercel, OpenRouter) keeps the lab name, and
  // the catalog's display_name ("Clef 27B", "Mammoth 1 27B") is a restyling of the
  // same model, not a host variant. A hand-authored name on an existing file is kept.
  if (typeof existing?.name === "string") doc.name = existing.name;
  // The catalog prices input tokens only (output_per_million_usd is 0: no text is
  // generated). Write the output price too, so a later catalog price is picked up.
  const pricing = model.pricing;
  const input = pricing?.input_per_million_usd;
  const output = pricing?.output_per_million_usd;
  if (input !== undefined && input !== null && output !== undefined && output !== null) {
    doc.cost = { text: { input: { price: input }, output: { price: output } } };
  }
  // Image input: the catalog's image_input flag matches the lab entry for every
  // decision model served today, so modalities inherit from base. A row that
  // takes no images where its lab entry does would override modalities.input
  // here; none is served, so nothing is written.
  doc.api = {
    systemone: {
      sdk: { aisdk: "@ai-sdk/typesafe-ai", opencodeai: "@opencode/ai/providers/typesafe-ai/decisions" },
      compatibility: { media_input: "root" },
    },
  };
  // Hand-authored fields the catalog doesn't state are kept.
  for (const key of ["status", "structured_output"] as const) {
    if (existing?.[key] !== undefined) doc[key] = existing[key];
  }
  for (const key of ["cache", "service_tier"] as const) {
    const capabilities = existing?.capabilities as Record<string, unknown> | undefined;
    if (capabilities?.[key] !== undefined) {
      doc.capabilities = { ...(doc.capabilities as Record<string, unknown> | undefined), [key]: capabilities[key] };
    }
  }
  const multipliers = (existing?.cost as Record<string, unknown> | undefined)?.multipliers;
  if (multipliers !== undefined) doc.cost = { ...((doc.cost as Record<string, unknown> | undefined) ?? {}), multipliers };
  return doc;
}

type Modality = "text" | "audio" | "image" | "video" | "pdf";

export const sference = {
  id: "sference",
  name: "sference",
  modelsDir: "providers/sference/models",
  async fetchModels() {
    // The /v1/models endpoint is public (auth-optional): models.dev only ever
    // syncs the public catalog, so no SFERENCE_API_KEY is needed.
    const response = await fetch(API_ENDPOINT);
    if (!response.ok) {
      throw new Error(`sference /v1/models request failed: ${response.status} ${response.statusText}`);
    }
    return response.json();
  },
  parseModels(raw) {
    return SferenceResponse.parse(raw).data;
  },
  // A decision row with no lab entry to factor onto is skipped rather than
  // guessed (see translateModel); report it for a human to author the lab file.
  missingModelID(model) {
    return model.modality === "decisions" && resolveBaseModel(model.id) === undefined ? model.id : undefined;
  },
  // A row whose retires_on date has arrived no longer resolves on the platform,
  // so its file is removed; until then it stays synced and marked deprecated.
  sourceID(model) {
    return isRetired(model) ? undefined : model.id;
  },
  retiredIDs(models) {
    return models.filter((model) => isRetired(model)).map((model) => model.id);
  },
  translateModel(model, context) {
    // Only chat and decision models are synced. The public endpoint also lists
    // embeddings, which have no catalog entry here.
    if (model.modality !== "text_generation" && model.modality !== "decisions") return undefined;
    // A row whose retires_on has arrived no longer resolves; its file is removed
    // (retiredIDs), so it is not translated. Until then it stays synced.
    if (isRetired(model)) return undefined;

    const existing = context.existing(model.id);
    if (model.modality === "decisions") {
      const v2 = buildSferenceDecisionModel(model, context.v2?.(model.id), resolveBaseModel(model.id));
      // No lab entry to factor onto: skipped, and reported as a missing model
      // (see missingModelID) so a human authors the lab file.
      if (v2 === undefined) return undefined;
      return { id: model.id, v2, header: DECISION_HEADER };
    }
    return {
      id: model.id,
      model: buildSferenceModel(model, existing, resolveBaseModel(model.id)),
      // No default header: the wire-path comment is hand-authored (existing
      // headers always win anyway).
    };
  },
} satisfies SyncProvider<SferenceModel>;

export function buildSferenceModel(
  model: SferenceModel,
  existing: ExistingModel | undefined,
  baseModel: string | undefined,
  today = new Date().toISOString().slice(0, 10),
): SyncedModel {
  const caps = model.capabilities ?? {};
  const thinking = caps.thinking?.supported === true;
  const tools = caps.tools?.supported === true;
  const imageInput = caps.image_input?.supported === true;
  const pdfInput = caps.pdf_input?.supported === true;

  // Reasoning controls are catalog-authoritative: the public endpoint publishes
  // `thinking.mandatory` and `thinking.supported_efforts` with OpenRouter's semantics
  // (SFE-309), so the toggle and effort list follow the catalog instead of a guess.
  // A `none` effort is the off switch; `toggle` is only added when thinking can be
  // disabled without it. DeepSeek-V4.1's integer 1-100 `reasoning_effort` is an
  // effort scale, not a reasoning-token budget, so no `budget_tokens` is published
  // (the wire form is documented in the model file header).
  const reasoningOptions = thinking ? reasoningOptionsFromCatalog(caps.thinking!) : undefined;

  // The public /v1/models endpoint exposes context_tokens, released, and
  // capabilities. For factored models, only API-authoritative values are
  // written as overrides; fields the API omits (input limit, output limit, full
  // modality arrays, knowledge) inherit from base_model metadata. Setting a
  // field to undefined lets factorBaseModel strip it so it inherits from base.
  const contextTokens = model.context_tokens ?? 0;
  const apiContext = contextTokens > 0 ? contextTokens : undefined;
  // The platform publishes no per-model output cap: workers clamp max_tokens to
  // whatever the context window leaves after the prompt (sference-platform#189)
  // rather than enforcing a separate ceiling. Computing context - input here is
  // not practical (input depends on the request), and callers can set arbitrary
  // max_tokens anyway, so output is left unset and factored models inherit the
  // base checkpoint's output limit instead of publishing a misleading number.
  const limit = {
    context: apiContext ?? existing?.limit?.context ?? 0,
    input: existing?.limit?.input,
    output: existing?.limit?.output ?? 0,
  };
  const valuesLimit: Partial<SyncedFullModel["limit"]> = {
    context: apiContext,
    input: existing?.limit?.input,
  };

  // Pricing is already per-1M-token USD — no conversion needed. A free model
  // surfaces a pricing block with zeros; a model with no list price omits it.
  const pricing = model.pricing;
  const inputCost = pricing?.input_per_million_usd;
  const outputCost = pricing?.output_per_million_usd;
  const cacheRead = pricing?.cached_input_per_million_usd;
  const cost = pricing != null
    ? {
        input: inputCost ?? 0,
        output: outputCost ?? 0,
        cache_read: cacheRead != null && cacheRead > 0 ? cacheRead : undefined,
      }
    : existing?.cost;

  const name = existing?.name ?? model.display_name;

  // sference serves open-weight checkpoints; the catalog does not flag weights
  // per model, so inherit from existing or default to open weights.
  const openWeights = existing?.open_weights ?? true;

  // /v1/models surfaces image/pdf via capabilities but not full modality
  // arrays. Those flags are authoritative for what sference serves, so
  // factored models always write the derived array: factorBaseModel strips it
  // when it matches base metadata and keeps it as an override when the base is
  // richer (e.g. a multimodal base checkpoint served text-only here). Inline
  // models additionally keep any hand-authored extra modalities.
  const apiInput: Modality[] = [
    "text",
    ...(imageInput ? (["image"] as Modality[]) : []),
    ...(pdfInput ? (["pdf"] as Modality[]) : []),
  ];
  const output: Modality[] = ["text"];
  const inheritedInput = existing?.modalities?.input ?? [];
  const input = baseModel == null
    ? [...new Set([...apiInput, ...inheritedInput.filter((m) => m !== "text")])]
    : apiInput;
  const attachment = baseModel == null
    ? apiInput.some((value) => value !== "text") || (existing?.attachment ?? false)
    : apiInput.some((value) => value !== "text");

  // `created` is the current request time (int(time.time())), not the model
  // release date, so it is not a useful release_date source. The catalog's
  // `released` field (ISO YYYY-MM-DD) tracks when sference listed the model,
  // which can lag the canonical lab release date — so only inline models take
  // it; factored models inherit release_date from base metadata instead.
  // `last_updated` is not exposed by the API, so preserve any hand-authored
  // value or default to today for inline models.
  const apiReleased = model.released ?? undefined;
  const values: Partial<SyncedFullModel> = {
    name,
    description: existing?.description ?? (baseModel == null ? describeModel({
      id: model.id,
      name,
      family: inferFamily(model.id, name) ?? existing?.family,
      reasoning: thinking,
      tool_call: tools,
      structured_output: existing?.structured_output,
      open_weights: openWeights,
      limit,
      modalities: { input: apiInput, output },
    }) : undefined),
    family: baseModel == null ? inferFamily(model.id, name) ?? existing?.family : existing?.family,
    release_date: baseModel == null ? (apiReleased ?? existing?.release_date ?? today) : undefined,
    last_updated: existing?.last_updated ?? (baseModel == null ? today : undefined),
    attachment,
    reasoning: thinking,
    reasoning_options: reasoningOptions,
    temperature: existing?.temperature,
    tool_call: tools,
    structured_output: existing?.structured_output,
    knowledge: existing?.knowledge,
    open_weights: openWeights,
    // A future retires_on marks the model deprecated from now, so clients move
    // before it stops resolving; once the date arrives the row is retired
    // (retiredIDs) and the file is removed. Until then the platform's date wins
    // over a hand-written status, and a row with no date keeps what is authored.
    status: retirementStatus(model.retires_on) ?? existing?.status,
    // sference returns reasoning via the OpenAI-style reasoning_content field on
    // chat completions, so reasoning models declare an interleaved block.
    interleaved: thinking ? (existing?.interleaved ?? { field: "reasoning_content" as const }) : existing?.interleaved,
    cost,
    limit,
    modalities: input === undefined ? undefined : { input, output },
  };

  if (baseModel == null) return values as SyncedFullModel;
  // For factored models, swap in the partial limit so unset fields (output,
  // input) inherit from base metadata instead of being overridden with zeros.
  const factored = { ...values, limit: valuesLimit } as Partial<SyncedFullModel>;
  return factorBaseModel(baseModel, factored, limit, existing?.base_model_omit);
}

/**
 * Catalog `thinking` -> `reasoning_options`, with the same shape OpenRouter's sync
 * derives from `reasoning.mandatory` / `supported_efforts`:
 *
 * - `mandatory` models (the GLM-5.3 family) reject thinking-off with a 400, so they
 *   get effort only, with `none` removed from the list.
 * - Otherwise `none` in the effort list is the off switch, so no separate toggle.
 * - A non-mandatory model whose list omits `none` can still be turned off with
 *   `enable_thinking`, so it gets `toggle` plus the graded levels.
 * - A null list (no allowlist) means every level is accepted; it may have no effect.
 */
export function reasoningOptionsFromCatalog(
  thinking: { mandatory?: boolean; supported_efforts?: readonly Effort[] | null },
): NonNullable<SyncedFullModel["reasoning_options"]> {
  const efforts: readonly Effort[] = thinking.supported_efforts ?? EFFORT_ORDER;
  const mandatory = thinking.mandatory === true;
  const options: NonNullable<SyncedFullModel["reasoning_options"]> = [];
  if (!mandatory && !efforts.includes("none")) {
    options.push({ type: "toggle" });
  }
  // A null list means every level is accepted (it may have no effect): publish the
  // full wire vocabulary, as the OpenRouter sync does for a null supported_efforts.
  const values = (mandatory ? efforts.filter((value) => value !== "none") : [...efforts])
    .sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b));
  options.push({ type: "effort", values });
  return options;
}

// `retires_on` is the date the platform stops resolving the id; the model is
// deprecated from the moment the catalog announces that date.
export function retirementStatus(
  retiresOn: string | null | undefined,
  today = new Date().toISOString().slice(0, 10),
): "deprecated" | undefined {
  return retiresOn != null && retiresOn > today ? "deprecated" : undefined;
}

export function isRetired(
  model: Pick<SferenceModel, "retires_on">,
  today = new Date().toISOString().slice(0, 10),
): boolean {
  return model.retires_on != null && model.retires_on <= today;
}

function resolveBaseModel(modelId: string): string | undefined {
  const [org, ...modelParts] = modelId.split("/");
  if (org === undefined || modelParts.length === 0) return undefined;
  // Use the explicit mapping when present, otherwise fall back to the org
  // name itself (identity mapping) so unmapped orgs still resolve.
  const provider = ORG_TO_MODEL_PROVIDER[org] ?? org;
  const lower = modelParts.join("/").toLowerCase();
  return [lower, lower.replace(/-turbo$/, "-it")]
    .map((candidate) => `${provider}/${candidate}`)
    .find(canonicalExists);
}

// existsSync is case-insensitive on macOS/Windows; verify the real on-disk
// filename so the resolved base_model matches the canonical metadata exactly.
function canonicalExists(candidate: string): boolean {
  const file = path.join(MODELS_DIR, `${candidate}.toml`);
  if (!existsSync(file)) return false;
  try {
    return readdirSync(path.dirname(file)).includes(path.basename(file));
  } catch {
    return false;
  }
}

function inferFamily(id: string, name: string) {
  const kimiFamily = inferKimiFamily(id, name);
  if (kimiFamily !== undefined) return kimiFamily;

  const target = `${id} ${name}`.toLowerCase();
  return [...ModelFamilyValues]
    .sort((a, b) => b.length - a.length)
    .find((family) => {
      const value = family.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      if (family === "o") return new RegExp(`(^|[^a-z0-9])${value}(?=\\d|$|[^a-z0-9])`).test(target);
      return new RegExp(`(^|[^a-z0-9])${value}(?=$|[^a-z0-9])`).test(target);
    });
}
