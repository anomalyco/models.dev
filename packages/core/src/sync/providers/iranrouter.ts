import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { z } from "zod";

import { ReasoningOption as CatalogReasoningOption } from "../../schema.js";
import { modelV2ToV1 } from "../../translate.js";
import { MissingReasoningOptionsError } from "../missing-reasoning-options.js";
import type { ExistingModel, SyncProvider, SyncedFullModel, SyncedModel } from "../index.js";
import {
  factorBaseModel,
  modelMetadata,
  providerDirForMetadataLab,
  resolveCanonicalBaseModel,
  resolveModelMetadataBaseModel,
} from "./openrouter.js";

// IranRouter publishes its OpenAI-compatible catalog publicly (no auth).
// Docs: https://iranrouter.net/docs — Models: https://iranrouter.net/models
const API_ENDPOINT = process.env.IRANROUTER_MODELS_URL ?? "https://iranrouter.net/api/v1/models";
const ROOT = path.join(import.meta.dirname, "..", "..", "..", "..", "..");
const PROVIDERS_DIR = path.join(ROOT, "providers");

// Fail closed on a truncated dump so deleteMissing cannot wipe curated files.
const MIN_LIVE_MODELS = 200;

// Decimal-vs-binary context noise (128000 vs 131072); only narrow past this.
const CONTEXT_TOLERANCE = 0.03;

// Off is effort=none when the peer lists it; otherwise peer toggle/effort as authored.
const EFFORT_HEADER = "# Effort: reasoning_effort (OpenAI-compatible chat-completions; same levels as the lab peer)\n";
const TOGGLE_HEADER =
  "# Toggle: reasoning.enabled = true|false (OpenAI-compatible; IranRouter lists `reasoning` on chat-completions)\n";

/**
 * Bare API ids whose lab stem does not match the slug (hand-checked against
 * providers/iranrouter and the same models on OpenRouter / first-party hosts).
 */
const BASE_MODEL_OVERRIDES: Record<string, string> = {
  "mistral-large-4-0": "mistral/mistral-large-4",
  "muse-wonder": "meta/muse-wonder-1.0",
  "minimax-m3.1-flash": "minimax/MiniMax-M3.1-Flash",
  "minimax-m1": "minimax/minimax-m1-80k",
  "nemotron-3.5-super-vl": "nvidia/nemotron-3.5-super-vl-120b-a12b",
  "gpt-6.1-sol-pro": "openai/gpt-6.1-sol-pro",
  "pareto-latest": "unbiased/pareto-26.10",
  "command-a-plus": "cohere/command-a-plus-05-2026",
  "llama-4-maverick": "meta/llama-4-maverick-17b-instruct",
  "llama-4-scout": "meta/llama-4-scout-17b-instruct",
};

/**
 * Moving `*-latest` aliases on the homepage → concrete catalog id whose
 * base_model / price we reuse. Prefer the newest same-price peer from
 * GET /api/v1/models (dump 2026-11-29).
 */
const LATEST_TARGET: Record<string, string> = {
  "claude-fable-latest": "claude-fable-5.1",
  "claude-haiku-latest": "claude-haiku-5.5",
  "claude-opus-latest": "claude-opus-5.5",
  "claude-sonnet-latest": "claude-sonnet-5.5",
  "deepseek-flash-latest": "deepseek-v4.1-flash-1017",
  "deepseek-v4-flash-latest": "deepseek-v4-flash-0731",
  "gemini-flash-latest": "gemini-3.8-flash",
  "gemini-pro-latest": "gemini-4-argon",
  "glm-flash-latest": "glm-5.3-flash",
  "glm-latest": "glm-5.3",
  "gpt-astra-latest": "gpt-6-astra",
  "gpt-chat-latest": "gpt-5.5",
  "gpt-luna-latest": "gpt-6-luna",
  "gpt-mini-latest": "gpt-5.4-mini",
  "gpt-sol-latest": "gpt-6.1-sol",
  "gpt-terra-latest": "gpt-6.1-terra",
  "grok-latest": "grok-4.7",
  "pareto-latest": "pareto-26.10",
};

const PricingPerMillion = z
  .object({
    prompt: z.union([z.string(), z.number()]).optional(),
    completion: z.union([z.string(), z.number()]).optional(),
  })
  .passthrough();

const IranRouterModel = z
  .object({
    id: z.string().min(1),
    name: z.string().nullish(),
    created: z.number().optional(),
    owned_by: z.string().optional(),
    context_length: z.number().int().nonnegative().nullish(),
    architecture: z
      .object({
        modality: z.string().nullish(),
        input_modalities: z.array(z.string()).nullish(),
        output_modalities: z.array(z.string()).nullish(),
      })
      .nullish(),
    supported_parameters: z.array(z.string()).nullish(),
    top_provider: z
      .object({
        context_length: z.number().int().nonnegative().nullish(),
        max_completion_tokens: z.number().int().positive().nullish(),
      })
      .nullish(),
    iranrouter: z
      .object({
        slug: z.string().nullish(),
        media: z.string().nullish(),
        pricing_per_million: PricingPerMillion.nullish(),
      })
      .nullish(),
  })
  .passthrough();

export type IranRouterModel = z.infer<typeof IranRouterModel>;

const IranRouterResponse = z
  .object({
    data: z.array(IranRouterModel),
  })
  .passthrough();

type PeerControl = {
  options: CatalogReasoningOption[] | null;
  reasoning: boolean | undefined;
};

let peerIndex: Map<string, PeerControl> | undefined;

function readToml(file: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = Bun.TOML.parse(readFileSync(file, "utf-8"));
    return typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/** Controls from every provider entry, keyed by path id and by `base_model`. */
function peerControls(): Map<string, PeerControl> {
  if (peerIndex) return peerIndex;
  const byKey = new Map<string, PeerControl>();
  const byBase = new Map<string, PeerControl>();
  for (const provider of readdirSync(PROVIDERS_DIR, { withFileTypes: true })) {
    if (!provider.isDirectory() || provider.name === "iranrouter") continue;
    const pending: Array<{ dir: string; prefix: string }> = [
      { dir: path.join(PROVIDERS_DIR, provider.name, "models"), prefix: "" },
    ];
    while (pending.length > 0) {
      const current = pending.pop();
      if (current === undefined) continue;
      let children;
      try {
        children = readdirSync(current.dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const child of children) {
        const full = path.join(current.dir, child.name);
        if (child.isDirectory()) {
          pending.push({ dir: full, prefix: `${current.prefix}${child.name}/` });
          continue;
        }
        if (!child.name.endsWith(".toml")) continue;
        const rest = `${current.prefix}${child.name.slice(0, -5)}`;
        const raw = readToml(full);
        if (raw === undefined) continue;
        let v1: Record<string, unknown>;
        try {
          v1 = modelV2ToV1({ ...raw, id: rest }, { provider: provider.name, path: full });
        } catch {
          continue;
        }
        const optionsValue = v1.reasoning_options;
        const parsed = optionsValue === undefined
          ? null
          : z.array(CatalogReasoningOption).safeParse(optionsValue);
        const control: PeerControl = {
          options: parsed !== null && parsed.success ? parsed.data : null,
          reasoning: typeof v1.reasoning === "boolean" ? v1.reasoning : undefined,
        };
        byKey.set(`${provider.name}/${rest}`, control);
        const namespace = rest.slice(0, rest.indexOf("/"));
        if (namespace === provider.name) byKey.set(rest, control);
        const baseModel = typeof raw.base_model === "string" ? raw.base_model : undefined;
        if (
          baseModel !== undefined
          && (control.options?.length ?? 0) > 0
          && !byBase.has(baseModel)
        ) {
          byBase.set(baseModel, control);
        }
      }
    }
  }
  for (const [key, control] of byBase) {
    if (!byKey.has(key)) byKey.set(key, control);
  }
  peerIndex = byKey;
  return byKey;
}

function stemVariants(stem: string): string[] {
  const out = [stem];
  const dotted = stem.replace(/(?<=\d)-(?=\d)/g, ".");
  const dashed = stem.replace(/(?<=\d)\.(?=\d)/g, "-");
  for (const value of [dotted, dashed]) {
    if (!out.includes(value)) out.push(value);
  }
  return out;
}

function controlFor(baseModel: string, slug: string | undefined): PeerControl | undefined {
  const index = peerControls();
  // IranRouter's primary surface is OpenAI-compatible chat-completions. Prefer
  // OpenRouter peers (same surface) over first-party Anthropic/Google hosts whose
  // toggles are Messages / GenerateContent fields that this gateway does not expose.
  const [lab, ...rest] = baseModel.split("/");
  const stem = rest.join("/");
  const openrouterKeys: string[] = [];
  if (slug !== undefined && slug.includes("/")) {
    openrouterKeys.push(`openrouter/${slug}`);
    const bare = slug.replace(/:(batch|free|nitro|exacto|floor|extended)$/i, "");
    if (bare !== slug) openrouterKeys.push(`openrouter/${bare}`);
  }
  if (lab !== undefined && stem !== "") {
    for (const variant of stemVariants(stem)) {
      openrouterKeys.push(`openrouter/${lab}/${variant}`);
    }
  }
  for (const key of openrouterKeys) {
    const peer = index.get(key);
    if (peer !== undefined && (peer.options?.length ?? 0) > 0) return peer;
  }
  if (lab !== undefined && stem !== "") {
    const provider = providerDirForMetadataLab(lab);
    for (const variant of stemVariants(stem)) {
      for (const key of [`${provider}/${variant}`, `${provider}/${lab}/${variant}`]) {
        const peer = index.get(key);
        if (peer !== undefined && (peer.options?.length ?? 0) > 0) return peer;
      }
    }
  }
  const byBase = index.get(baseModel);
  if (byBase !== undefined && (byBase.options?.length ?? 0) > 0) return byBase;
  return byBase;
}

function isSpeech(model: IranRouterModel): boolean {
  if (model.iranrouter?.media === "speech") return true;
  const modality = model.architecture?.modality ?? "";
  return modality.includes("speech") || modality.endsWith("->audio");
}

function isImageGen(model: IranRouterModel): boolean {
  const modality = model.architecture?.modality ?? "";
  const out = modality.split("->")[1] ?? "";
  return out.includes("image") && !out.includes("text");
}

function catalogSlug(model: IranRouterModel): string | undefined {
  const slug = model.iranrouter?.slug?.replace(/^~/, "");
  return slug && slug.includes("/") ? slug : undefined;
}

function resolveFromIdAndSlug(id: string, slug: string | undefined): string | undefined {
  const override = BASE_MODEL_OVERRIDES[id];
  if (override !== undefined) return override;

  if (slug !== undefined) {
    const fromSlug = resolveCanonicalBaseModel(slug);
    if (fromSlug !== undefined) return fromSlug;
    // Batch / free-style suffixes: resolve the stem without the lane.
    const bare = slug.replace(/:(batch|free|nitro|exacto|floor|extended)$/i, "");
    if (bare !== slug) {
      const fromBare = resolveCanonicalBaseModel(bare);
      if (fromBare !== undefined) return fromBare;
    }
  }

  const stripped = id.replace(/:(batch|free|nitro|exacto|floor|extended)$/i, "");
  const direct = resolveModelMetadataBaseModel(stripped);
  if (direct !== undefined) return direct;
  const dashed = stripped.replace(/(\d+)\.(\d+)/g, "$1-$2");
  if (dashed !== stripped) {
    const fromDashed = resolveModelMetadataBaseModel(dashed);
    if (fromDashed !== undefined) return fromDashed;
  }
  return undefined;
}

function resolveIranRouterBaseModel(model: IranRouterModel): string | undefined {
  const slug = catalogSlug(model);
  const direct = resolveFromIdAndSlug(model.id, slug);
  if (direct !== undefined) return direct;

  // Moving aliases on the homepage: reuse the concrete peer's lab mapping.
  const latest = LATEST_TARGET[model.id];
  if (latest === undefined || latest === model.id) return undefined;
  const author = slug?.split("/")[0];
  const latestSlug = author !== undefined ? `${author}/${latest}` : undefined;
  return resolveFromIdAndSlug(latest, latestSlug);
}

function usd(value: string | number | undefined): number | undefined {
  if (value === undefined) return undefined;
  const number = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(number) || number < 0) return undefined;
  // Already USD per million tokens in pricing_per_million.
  return Math.round(number * 1_000_000) / 1_000_000;
}

function sortControls(options: CatalogReasoningOption[]): CatalogReasoningOption[] {
  const order = { toggle: 0, effort: 1, budget_tokens: 2 };
  return [...options]
    .map((option) => ({ ...option }))
    .sort((a, b) => order[a.type] - order[b.type]);
}

/**
 * Relays copy the lab / same-surface peer controls (AGENTS.md). IranRouter's
 * `supported_parameters` lists reasoning_effort on every chat model, including
 * non-reasoners, so it is not used to detect reasoning or to narrow levels.
 */
function resolveReasoningOptions(
  id: string,
  baseModel: string,
  slug: string | undefined,
  existing: ExistingModel | undefined,
): CatalogReasoningOption[] | undefined {
  const lab = modelMetadata(baseModel) as { reasoning?: boolean };
  const peer = controlFor(baseModel, slug);
  const reasons = peer?.reasoning ?? lab.reasoning ?? existing?.reasoning;
  if (reasons === false) return undefined;

  if (peer?.options != null) {
    return peer.options.length === 0 ? [] : sortControls(peer.options);
  }

  // Fall back to a prior hand-authored ladder only when no peer publishes one.
  if (existing?.reasoning_options !== undefined) return existing.reasoning_options;

  if (reasons === true) {
    throw new MissingReasoningOptionsError(
      id,
      `IranRouter serves ${id} as a reasoner (lab ${baseModel}), but no openrouter/first-party peer publishes reasoning controls`,
    );
  }
  return undefined;
}

function fileHeader(options: CatalogReasoningOption[] | undefined): string {
  const lines = [
    "# Synced from IranRouter's public catalog by the iranrouter sync module.",
    "# Docs: https://iranrouter.net/docs",
    "# Models: https://iranrouter.net/models",
    "# Catalog: GET https://iranrouter.net/api/v1/models (pricing_per_million is USD/MTok)",
    "# IranRouter is an OpenAI-compatible multi-model relay; reasoning controls follow lab / same-surface peers.",
  ];
  if (options?.some((option) => option.type === "toggle")) lines.push(TOGGLE_HEADER.trimEnd());
  if (options?.some((option) => option.type === "effort")) lines.push(EFFORT_HEADER.trimEnd());
  return `${lines.join("\n")}\n`;
}

export function buildIranRouterModel(
  model: IranRouterModel,
  existing: ExistingModel | undefined,
  authored: ExistingModel | undefined,
): SyncedModel | undefined {
  if (isSpeech(model) || isImageGen(model)) return undefined;

  const slug = catalogSlug(model);
  const canonical = existing?.base_model ?? resolveIranRouterBaseModel(model);
  // No lab entry → missing-model flow (preserve any hand-authored standalone file).
  if (canonical === undefined) return undefined;

  const lab = modelMetadata(canonical) as {
    reasoning?: boolean;
    limit?: { context?: number; input?: number; output?: number };
  };
  const reasoningOptions = resolveReasoningOptions(model.id, canonical, slug, existing);
  const reasons =
    existing?.reasoning
    ?? (reasoningOptions !== undefined ? true : undefined)
    ?? lab.reasoning
    ?? false;

  const ppm = model.iranrouter?.pricing_per_million;
  const input = usd(ppm?.prompt);
  const output = usd(ppm?.completion);
  const cost =
    input === undefined || output === undefined
      ? existing?.cost
      : {
          input,
          output,
          ...(existing?.cost?.cache_read !== undefined ? { cache_read: existing.cost.cache_read } : {}),
          ...(existing?.cost?.cache_write !== undefined ? { cache_write: existing.cost.cache_write } : {}),
          ...(existing?.cost?.reasoning !== undefined ? { reasoning: existing.cost.reasoning } : {}),
          ...(existing?.cost?.tiers !== undefined ? { tiers: existing.cost.tiers } : {}),
        };

  const advertised =
    model.top_provider?.context_length
    ?? model.context_length
    ?? undefined;
  const labContext = lab.limit?.context;
  const narrows =
    advertised !== undefined
    && labContext !== undefined
    && advertised < labContext
    && (labContext - advertised) / labContext > CONTEXT_TOLERANCE;

  // Some lab files omit `limit.output`; the resolved provider model still needs one.
  const labOutput = lab.limit?.output;
  const outputLimit =
    model.top_provider?.max_completion_tokens
    ?? authored?.limit?.output
    ?? existing?.limit?.output
    ?? labOutput
    ?? (narrows && advertised !== undefined ? advertised : undefined)
    ?? lab.limit?.context;
  const limit: { context?: number; input?: number; output?: number } = {};
  if (narrows && advertised !== undefined) limit.context = advertised;
  if (outputLimit !== undefined && labOutput === undefined) limit.output = outputLimit;
  else if (
    outputLimit !== undefined
    && labOutput !== undefined
    && outputLimit !== labOutput
  ) {
    limit.output = outputLimit;
  }

  const params = new Set(model.supported_parameters ?? []);
  const structuredOutput =
    existing?.structured_output
    ?? (params.has("response_format") || params.has("structured_outputs") ? true : undefined);

  const displayName =
    model.id.endsWith("-latest") || model.id.includes(":")
      ? (existing?.name ?? model.name ?? undefined)
      : existing?.name;

  const host: Parameters<typeof factorBaseModel>[1] = {
    ...(cost === undefined ? {} : { cost }),
    ...(Object.keys(limit).length > 0 ? { limit } : {}),
    ...(reasoningOptions === undefined ? {} : { reasoning_options: reasoningOptions }),
    ...(reasons === true || reasoningOptions !== undefined ? { reasoning: true } : {}),
    ...(structuredOutput === undefined ? {} : { structured_output: structuredOutput }),
    name: displayName,
    description: existing?.description ?? authored?.description,
    status: existing?.status ?? authored?.status,
    interleaved: existing?.interleaved ?? authored?.interleaved,
    provider: existing?.provider ?? authored?.provider,
    tool_call: existing?.tool_call ?? authored?.tool_call,
    attachment: existing?.attachment ?? authored?.attachment,
    temperature: existing?.temperature ?? authored?.temperature,
  };

  return factorBaseModel(
    canonical,
    host,
    narrows && advertised !== undefined ? { context: advertised } : undefined,
    existing?.base_model_omit ?? authored?.base_model_omit,
  );
}

export const iranrouter = {
  id: "iranrouter",
  name: "IranRouter",
  modelsDir: "providers/iranrouter/models",
  preserveBaseModels: false,
  preserveDescriptions: false,
  authoritativeHeaders: true,
  // Speech / image-gen / unresolved labs stay out of automatic creates; do not
  // open hundreds of missing-model issues on every Actions run.
  trackMissingModels: false,
  deleteMissing: true,
  async fetchModels() {
    const headers = process.env.IRANROUTER_API_KEY
      ? { Authorization: `Bearer ${process.env.IRANROUTER_API_KEY}` }
      : undefined;
    const response = await fetch(API_ENDPOINT, { headers });
    if (!response.ok) {
      throw new Error(`IranRouter models request failed: ${response.status} ${response.statusText}`);
    }
    return response.json();
  },
  parseModels(raw) {
    const models = IranRouterResponse.parse(raw).data;
    if (models.length < MIN_LIVE_MODELS) {
      throw new Error(`IranRouter catalog looks truncated: only ${models.length} models`);
    }
    return models;
  },
  translateModel(model, context) {
    const existing = context.existing(model.id);
    const authored = context.authored(model.id);
    const translated = buildIranRouterModel(model, existing, authored);
    if (translated === undefined) return undefined;
    const options =
      "reasoning_options" in translated ? translated.reasoning_options : undefined;
    return {
      id: model.id,
      model: translated,
      header: fileHeader(options),
    };
  },
  sourceID(model) {
    if (isSpeech(model) || isImageGen(model)) return undefined;
    return model.id;
  },
  missingModelID(model) {
    if (isSpeech(model) || isImageGen(model)) return undefined;
    // Only when we could not factor onto a lab entry.
    if (resolveIranRouterBaseModel(model) === undefined) return model.id;
    return undefined;
  },
  skippedNotice(ids) {
    if (ids.length === 0) return [];
    return [
      `Skipped ${ids.length} IranRouter model(s) with no resolvable lab entry (or speech/image-only): ${ids.slice(0, 40).join(", ")}${ids.length > 40 ? ` … (+${ids.length - 40})` : ""}`,
    ];
  },
} satisfies SyncProvider<IranRouterModel>;
