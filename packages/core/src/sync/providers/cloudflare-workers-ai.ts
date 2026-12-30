import { z } from "zod";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";

import { DateString } from "../../schema.js";
import { ToolChoiceV2 } from "../../schema-v2.js";
import type { ExistingModel, SyncedFullModel, SyncedModel, SyncProvider } from "../index.js";
import { MissingReasoningOptionsError } from "../missing-reasoning-options.js";
import { buildOpenRouterModel, modelMetadata, OpenRouterModel } from "./openrouter.js";

const API_BASE = "https://api.cloudflare.com/client/v4/accounts";
const TOGGLE_HEADER = "# Toggle: chat_template_kwargs.enable_thinking = true|false\n";
// Models with a verified enable_thinking control. DeepSeek/Kimi use other wire paths;
// their authored comments are preserved below, never inferred from generic schemas.
// These are exact model IDs, not a default for future models or whole publishers.
const ENABLE_THINKING_MODELS = new Set([
  "@cf/google/gemma-4-26b-a4b-it",
  "@cf/qwen/qwen3.8-27b",
  "@cf/zai-org/glm-4.7-flash",
]);
// Workers AI search reports these as text generation, but their served API takes
// state + typed questions and returns typed answers rather than chat completions.
// Clairic (typed fields) is an `extraction` model; its file's type is kept.
const DECISION_MODELS = new Set([
  "@cf/cloudflare/clef",
  "@cf/cloudflare/clef-flash",
  "@cf/cloudflare/clef-omni",
  "@cf/cloudflare/clef-2",
]);
// Search and the model page report 1,310,720 for this, but the serving backend rejects any request over 1,048,576
// tokens. The sync re-derives context from search, so the served window is pinned here. It only ever lowers a window.
const SERVED_CONTEXT = new Map([
  ["@cf/zai-org/glm-5.3", 1_048_576],
]);
// Search reports only text and image input for Clef Omni, but its request schema also takes `audio` and `videos`
// (https://developers.cloudflare.com/workers-ai/models/clef-omni/), and Clairic / Clairic Flash take embedded PDFs in
// `documents` (https://developers.cloudflare.com/workers-ai/models/clairic/,
// https://developers.cloudflare.com/workers-ai/models/clairic-flash/). The sync adds the kinds search leaves out.
const EXTRA_INPUTS = new Map([
  ["@cf/cloudflare/clef-omni", ["audio", "video"]],
  ["@cf/cloudflare/clairic", ["file"]],
  ["@cf/cloudflare/clairic-flash", ["file"]],
]);
// Search still reports Clairic at $0.10 per M input tokens (Cloudflare has billed $0.24 since 2026-12-01 per
// https://developers.cloudflare.com/workers-ai/models/clairic/ and https://developers.cloudflare.com/workers-ai/platform/pricing/),
// and reports PhoneLLM Mini Alpha 2 at $0.0011/$0.0011 per M tokens while both its model page
// (https://developers.cloudflare.com/workers-ai/models/phonellm-mini-alpha-2/) and the pricing page publish
// $0.06 input / $0.24 output per M tokens. Search prices are per token.
const PRICE_OVERRIDES = new Map<string, { prompt?: string; completion?: string }>([
  ["@cf/cloudflare/clairic", { prompt: "0.00000024" }],
  ["@cf/daily-co/phonellm-mini-alpha-2", { prompt: "0.00000006", completion: "0.00000024" }],
]);
// Models returned by Workers AI Search with placeholder prices that have no published pricing on
// https://developers.cloudflare.com/workers-ai/platform/pricing/ or their model pages (legacy LoRA-only IDs).
const SKIP_MODELS = new Set([
  "@cf/mistral/mistral-7b-instruct-v0.2-lora",
]);
const ROOT_DIR = path.join(import.meta.dirname, "..", "..", "..", "..", "..");
const MODELS_DIR = path.join(ROOT_DIR, "models");
const metadataFilesByPublisher = new Map<string, string[]>();
const METADATA_PUBLISHERS: Record<string, string> = {
  "deepseek-ai": "deepseek",
  google: "google",
  meta: "meta",
  mistralai: "mistral",
  moonshotai: "moonshotai",
  nvidia: "nvidia",
  openai: "openai",
  qwen: "alibaba",
  "zai-org": "zhipuai",
};

const WorkersAiReasoning = OpenRouterModel.shape.reasoning.unwrap().partial({ mandatory: true });
const WorkersAiModel = OpenRouterModel.extend({
  reasoning: WorkersAiReasoning.optional(),
  // Whether the model's request schema takes a Responses body; unset when the schema couldn't be read.
  responses_api: z.boolean().optional(),
  // The tool_choice values the request schema lists; unset when it doesn't list them.
  tool_choice: z.array(ToolChoiceV2).optional(),
  // Search sets this (YYYY-MM-DD) once Cloudflare schedules the model's retirement.
  deprecation_date: z.string().nullable().optional(),
});
type WorkersAiModel = z.infer<typeof WorkersAiModel>;

const CloudflareModel = z.object({
  id: z.string().trim().min(1),
  name: z.string().trim().min(1),
  created: z.number().int().nonnegative(),
  hugging_face_id: z.string().nullable().optional(),
  context_length: z.number().int().positive(),
  max_output_length: z.number().int().positive().nullable().optional(),
  input_modalities: z.array(z.string().min(1)).min(1).optional(),
  output_modalities: z.array(z.string().min(1)).min(1).optional(),
  pricing: OpenRouterModel.shape.pricing.extend({
    prompt: z.string().refine(validPrice),
    completion: z.string().refine(validPrice),
  }),
  supported_features: z.array(z.string()).optional(),
  supported_sampling_parameters: z.array(z.string()).optional(),
  // Validate reasoning separately so malformed controls do not discard the model.
  reasoning: z.unknown().optional(),
  responses_api: z.boolean().optional(),
  tool_choice: z.array(ToolChoiceV2).optional(),
  deprecation_date: z.string().nullable().optional(),
}).passthrough();

const CloudflareResponse = z.object({
  data: z.array(z.unknown()).optional(),
  result: z.union([
    z.array(z.unknown()),
    z.object({ data: z.array(z.unknown()) }),
  ]).optional(),
  success: z.literal(true).optional(),
  result_info: z.object({
    total_pages: z.number().int().positive().optional(),
  }).optional(),
}).refine((response) => response.data !== undefined || response.result !== undefined, {
  message: "Cloudflare Workers AI response did not include model data",
});

function modelRows(response: z.infer<typeof CloudflareResponse>) {
  return response.data ?? (Array.isArray(response.result) ? response.result : response.result!.data);
}

function validPrice(value: string) {
  return value.trim() !== "" && Number.isFinite(Number(value)) && Number(value) >= 0;
}

type CloudflareModel = z.infer<typeof CloudflareModel>;

function deprecationState(date: unknown, today = new Date().toISOString().slice(0, 10)) {
  // DateString also accepts YYYY-MM. Search needs a specific UTC day.
  if (typeof date !== "string" || date.length !== 10 || !DateString.safeParse(date).success) return;
  return date <= today ? "deprecated" : "scheduled";
}

export const cloudflareWorkersAi = {
  id: "cloudflare-workers-ai",
  name: "Cloudflare Workers AI",
  modelsDir: "providers/cloudflare-workers-ai/models",
  deleteMissing: false,
  authoritativeHeaders: true,
  async fetchModels() {
    const accountID = process.env.CLOUDFLARE_WORKERS_AI_SYNC_ACCOUNT_ID;
    const token = process.env.CLOUDFLARE_WORKERS_AI_SYNC_API_TOKEN;
    if (accountID === undefined || token === undefined) {
      throw new Error(
        "Cloudflare Workers AI sync requires CLOUDFLARE_WORKERS_AI_SYNC_ACCOUNT_ID and CLOUDFLARE_WORKERS_AI_SYNC_API_TOKEN",
      );
    }

    const first = await fetchPage(accountID, token, 1);
    if (first === undefined) throw new Error("Cloudflare Workers AI search returned no usable models");
    const rows = modelRows(first);
    for (let page = 2; page <= (first.result_info?.total_pages ?? 1); page++) {
      const response = await fetchPage(accountID, token, page);
      // Keep successful pages; deleteMissing: false retains models on failed pages.
      if (response !== undefined) rows.push(...modelRows(response));
    }

    // Search has no API list; a model's request schema shows whether it takes a Responses body.
    for (let index = 0; index < rows.length; index += 6) {
      await Promise.all(rows.slice(index, index + 6).map(async (row) => {
        if (!isRecord(row)) return;
        const { id, deprecation_date } = row;
        if (typeof id !== "string" || SKIP_MODELS.has(id.replace(/^workers-ai\//, "")) || deprecationState(deprecation_date) === "deprecated") return;
        const input = await fetchSchemaInput(accountID, token, id);
        if (input === undefined) return;
        row.responses_api = takesResponsesBody(input);
        row.tool_choice = schemaToolChoice(input);
      }));
    }

    return { data: rows };
  },
  parseModels(raw) {
    const models = parseCloudflareModels(raw);
    if (models.length === 0) throw new Error("Cloudflare Workers AI search returned no usable models");
    return models;
  },
  translateModel(model, context) {
    const id = model.id;
    if (SKIP_MODELS.has(id)) return;
    const existing = context.existing(id);
    // include_deprecated also returns retired IDs already removed from the catalog.
    if (!existing && deprecationState(model.deprecation_date) === "deprecated") return;
    if (existing === undefined && hasReasoning(model) && workersAiReasoningOptions(model) === undefined) {
      throw new MissingReasoningOptionsError(id, "Workers AI Search does not specify concrete reasoning controls; manual authoring is needed");
    }
    const translated = buildWorkersAiModel(model, existing);
    // Only read paths already present in the sync runner's catalogue map.
    const header = existing === undefined ? "" : modelHeader(path.resolve(ROOT_DIR, this.modelsDir, `${id}.toml`));
    if (header === undefined) return undefined;
    // Remove only the exact generated line; preserve every other leading comment.
    const preservedHeader = header.replace(TOGGLE_HEADER, "");
    // Respect curated model-specific wire instructions, including Qwen's split lines.
    const hasToggleWire = /\b(?:thinking\.type|chat_template_kwargs\.thinking|enable_thinking)\b/.test(preservedHeader);
    const toggleHeader = ENABLE_THINKING_MODELS.has(id) ? TOGGLE_HEADER : "";
    if (translated.reasoning_options?.some((option) => option.type === "toggle") && !hasToggleWire && !toggleHeader) {
      if (existing === undefined) {
        throw new MissingReasoningOptionsError(id, "Workers AI toggle wire path needs manual verification");
      }
      console.warn(`Keeping catalogue reasoning for ${id}: Workers AI toggle wire path is unknown`);
      // Keep the reasoning boundary small: other usable properties still update.
      return {
        id,
        model: buildWorkersAiModel({ ...model, reasoning: undefined }, existing),
        header,
      };
    }
    return {
      id,
      model: translated,
      header: (translated.reasoning_options?.some((option) => option.type === "toggle") && !hasToggleWire ? toggleHeader : "")
        + preservedHeader,
      v2Set: {
        ...apiSet(model),
        "capabilities.tools": (current: unknown) =>
          toolsWith(current, { choice: model.supported_parameters.includes("tools") ? model.tool_choice : undefined }),
      },
    };
  },
} satisfies SyncProvider<WorkersAiModel>;

// Models whose schema takes a Responses body are also served on POST /ai/v1/responses
// ("only for Workers AI models that support the Responses API, such as GPT-OSS"):
// https://developers.cloudflare.com/workers-ai/configuration/open-ai-compatibility/
const RESPONSES_API = {
  sdk: { aisdk: "@ai-sdk/openai", opencodeai: "@opencode/ai/providers/openai-compatible/responses" },
};

function apiSet(model: WorkersAiModel) {
  if (model.responses_api === undefined) return {};
  return { api: (current: unknown) => workersAiApis(current, model.responses_api!) };
}

// A tool-calling model's tools table with the given fields set. Fields the
// source doesn't state keep the file's values.
export function toolsWith(current: unknown, fields: Record<string, unknown>) {
  const stated = Object.entries(fields).filter(([, value]) => value !== undefined);
  if (stated.length === 0) return current;
  if (current !== undefined && (!isRecord(current) || current.supported === false)) return current;
  return { supported: true, ...current, ...Object.fromEntries(stated) };
}

const TOOL_CHOICE_VALUES: Record<string, ToolChoiceV2> = {
  auto: "auto",
  none: "none",
  required: "required",
  any: "required",
  function: "tool",
  tool: "tool",
  custom: "tool",
};

// The tool_choice values a request schema lists: string enums ("auto", "none",
// "required") and object variants by their `type` ("function" names a tool;
// Anthropic's "any" means required). Undefined when the schema has no
// tool_choice or leaves a string open, as it then doesn't say which values work.
// Workers AI: GET /ai/models/schema (https://developers.cloudflare.com/api/resources/ai/subresources/models/subresources/schema/methods/get).
// AI Gateway: GET /ai/catalog/models/{id}/schema (https://developers.cloudflare.com/ai-gateway/usage/rest-api/).
export function schemaToolChoice(schema: unknown): ToolChoiceV2[] | undefined {
  const fields = toolChoiceFields(schema, 0);
  if (fields.length === 0) return undefined;
  const values = new Set<ToolChoiceV2>();
  for (const field of fields) {
    const listed = choiceValues(field, 0);
    if (listed === undefined) return undefined;
    for (const value of listed) values.add(value);
  }
  if (values.size === 0) return undefined;
  return ToolChoiceV2.options.filter((value) => values.has(value));
}

function toolChoiceFields(schema: unknown, depth: number): unknown[] {
  if (!isRecord(schema) || depth > 8) return [];
  const properties = isRecord(schema.properties) ? schema.properties : {};
  const own = "tool_choice" in properties ? [properties.tool_choice] : [];
  const nested = [
    ...Object.values(properties),
    ...arrayOf(schema.anyOf),
    ...arrayOf(schema.oneOf),
    ...(isRecord(schema.items) ? [schema.items] : []),
  ].flatMap((child) => toolChoiceFields(child, depth + 1));
  return [...own, ...nested];
}

// Undefined when a variant accepts values the schema doesn't name.
function choiceValues(node: unknown, depth: number): ToolChoiceV2[] | undefined {
  if (!isRecord(node) || depth > 4) return undefined;
  const variants = [...arrayOf(node.anyOf), ...arrayOf(node.oneOf)];
  if (variants.length > 0) {
    const lists = variants.map((variant) => choiceValues(variant, depth + 1));
    if (lists.some((list) => list === undefined)) return undefined;
    return lists.flatMap((list) => list!);
  }
  if (node.type === "null") return [];
  if (node.type === "string") return named(node);
  if (node.type === "object" && isRecord(node.properties)) {
    const type = node.properties.type;
    return isRecord(type) ? named(type) : undefined;
  }
  return undefined;
}

function named(node: Record<string, unknown>): ToolChoiceV2[] | undefined {
  const values = node.const !== undefined ? [node.const] : arrayOf(node.enum);
  if (values.length === 0) return undefined;
  return values.flatMap((value) => {
    const choice = typeof value === "string" ? TOOL_CHOICE_VALUES[value] : undefined;
    return choice === undefined ? [] : [choice];
  });
}

function arrayOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// A model's APIs: its own first table (what v1 reads; an empty table takes the provider's
// Chat Completions API), then Responses when the model takes it.
export function workersAiApis(current: unknown, responses: boolean): Record<string, unknown> | undefined {
  const { responses: _responses, ...own } = current !== null && typeof current === "object" && !Array.isArray(current)
    ? current as Record<string, unknown>
    : {};
  if (!responses) return Object.keys(own).length > 0 ? own : undefined;
  return {
    ...(Object.keys(own).length > 0 ? own : { "chat-completions": {} }),
    responses: structuredClone(RESPONSES_API),
  };
}

// Whether a request schema has a variant with a top-level Responses `input` field
// (prompt and messages variants are the Chat Completions shapes).
export function takesResponsesBody(schema: unknown, depth = 0): boolean {
  if (schema === null || typeof schema !== "object" || depth > 4) return false;
  const node = schema as { properties?: Record<string, unknown>; oneOf?: unknown[]; anyOf?: unknown[] };
  if (node.properties !== undefined && "input" in node.properties) return true;
  return [...node.oneOf ?? [], ...node.anyOf ?? []].some((variant) => takesResponsesBody(variant, depth + 1));
}

async function fetchSchemaInput(accountID: string, token: string, id: string) {
  const url = new URL(`${API_BASE}/${accountID}/ai/models/schema`);
  url.searchParams.set("model", id);
  try {
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
    const body = z.object({ result: z.object({ input: z.unknown() }).passthrough() }).passthrough().parse(await response.json());
    return body.result.input;
  } catch (error) {
    console.warn(`Workers AI schema for ${id} failed: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

function hasReasoning(model: WorkersAiModel) {
  return model.supported_parameters.includes("reasoning") || model.supported_parameters.includes("include_reasoning")
    || model.reasoning?.mandatory !== undefined || model.reasoning?.supported_efforts !== undefined
    || model.reasoning?.supports_max_tokens === true;
}

function modelHeader(file: string) {
  try {
    const lines = readFileSync(file, "utf8").split("\n");
    const firstKey = lines.findIndex((line) => line.trim() !== "" && !line.trim().startsWith("#"));
    return lines.slice(0, firstKey === -1 ? lines.length : firstKey).join("\n") + "\n";
  } catch (error) {
    console.warn(`Skipping Workers AI model with an unreadable catalogue header: ${file}`, error);
    return undefined;
  }
}

export function buildWorkersAiModel(
  model: WorkersAiModel,
  existing: ExistingModel | undefined,
  today?: string,
): SyncedModel {
  const reasoningOptions = workersAiReasoningOptions(model);
  const reasoning = reasoningOptions !== undefined
    ? true
    : existing?.reasoning ?? hasReasoning(model);
  const context = Math.min(model.context_length, SERVED_CONTEXT.get(model.id) ?? model.context_length);
  const source = {
    ...model,
    architecture: {
      ...model.architecture,
      input_modalities: [...new Set([...model.architecture.input_modalities, ...EXTRA_INPUTS.get(model.id) ?? []])],
    },
    context_length: context,
    pricing: { ...model.pricing, ...PRICE_OVERRIDES.get(model.id) },
    reasoning: undefined,
    supported_parameters: [
      ...model.supported_parameters.filter((parameter) => !["reasoning", "include_reasoning"].includes(parameter)),
      ...(reasoning ? ["reasoning"] : []),
    ],
    name: existing?.name ?? model.name,
    top_provider: {
      ...model.top_provider,
      context_length: context,
      max_completion_tokens: existing?.limit?.output ?? model.top_provider.max_completion_tokens,
    },
  };
  // The shared builder uses these options when source.reasoning is omitted.
  const existingWithReasoningOptions = reasoningOptions === undefined
    ? existing
    : { ...existing, reasoning_options: reasoningOptions };
  const synced = buildOpenRouterModel(
    source,
    existingWithReasoningOptions,
    existing?.base_model ?? resolveCloudflareBaseModel(model),
  );
  const state = deprecationState(model.deprecation_date, today);
  if (state === "deprecated") synced.status = "deprecated";
  // Undo an early deprecation from an older sync or a postponed retirement.
  if (state === "scheduled" && synced.status === "deprecated") delete synced.status;
  const type = DECISION_MODELS.has(model.id) ? "decision" : existing?.type;
  // A base_model file inherits a type its lab file already sets, so it isn't restated as an override.
  const inherited = "base_model" in synced && synced.base_model !== undefined
    && modelMetadata(synced.base_model).type === type;
  const decision = type === undefined || inherited ? synced : { ...synced, type };
  // Workers AI search has no API address, so the file's own one (v1 `provider`) is kept.
  const typed = existing?.provider === undefined ? decision : { ...decision, provider: existing.provider };
  if ("base_model" in typed) return typed;
  return {
    ...typed,
    name: existing?.name ?? typed.name,
    release_date: existing?.release_date ?? typed.release_date,
    last_updated: existing?.last_updated ?? typed.last_updated,
    limit: {
      ...typed.limit,
      output: existing?.limit?.output ?? typed.limit.output,
    },
  };
}

function workersAiReasoningOptions({ id, reasoning }: WorkersAiModel): SyncedFullModel["reasoning_options"] {
  // A null gateway allowlist does not identify concrete model controls.
  // Preserve the catalogue instead of expanding it to every effort in the schema.
  if (reasoning === undefined || reasoning.supported_efforts === null) return undefined;

  const options: NonNullable<SyncedFullModel["reasoning_options"]> = [];
  const efforts = reasoning.supported_efforts;
  if (efforts?.length === 0) return undefined;
  if (efforts === undefined && reasoning.supports_max_tokens !== true) {
    // GLM-4.7-Flash's verified ConfigAPI/Search shape is { mandatory: false,
    // default_enabled: true }; its only control is enable_thinking. The generic
    // input schema's low/medium/high enum is not a model capability.
    // Creator: https://huggingface.co/zai-org/GLM-4.7-Flash/blob/main/chat_template.jinja
    // Require the explicit off-capability flag; absence of efforts alone says nothing.
    return id === "@cf/zai-org/glm-4.7-flash" && reasoning.mandatory === false
      ? [{ type: "toggle" }]
      : undefined;
  }
  // Without either an explicit mandatory flag or a named off setting, a partial
  // effort list cannot tell us whether replacing the catalogue would lose a toggle.
  if (reasoning.mandatory === undefined && !efforts?.includes("none")) return undefined;

  if (reasoning.mandatory === false && !efforts?.includes("none")) {
    options.push({ type: "toggle" });
  }

  // Search lists efforts strongest first; v2 files keep them weakest first.
  const values = (reasoning.mandatory ? efforts?.filter((value) => value !== "none") : efforts)
    ?.toSorted((a, b) => effortRank(a) - effortRank(b));
  // One mandatory effective effort offers no caller choice. Unlike missing or
  // empty metadata, a concrete singleton establishes this explicitly.
  const fixedEffort = reasoning.mandatory === true && values?.length === 1;
  if (values?.length && !fixedEffort) {
    options.push({ type: "effort", values: [...values] });
  }

  if (reasoning.supports_max_tokens === true) {
    // Explicit reasoning.max_tokens support, never inferred from output limits.
    options.push({ type: "budget_tokens" });
  }

  // Empty control metadata never clears authored controls; a known fixed effort can.
  return options.length > 0 || fixedEffort ? options : undefined;
}

const EFFORT_ORDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];

function effortRank(effort: string) {
  return EFFORT_ORDER.indexOf(effort);
}

export function resolveCloudflareBaseModel(model: WorkersAiModel) {
  const [, publisher] = model.id.replace(/^workers-ai\//, "").split("/");
  if (publisher === undefined) return undefined;

  const metadataPublisher = METADATA_PUBLISHERS[publisher];
  if (metadataPublisher === undefined) return undefined;

  let files = metadataFilesByPublisher.get(metadataPublisher);
  if (files === undefined) {
    try {
      files = readdirSync(path.join(MODELS_DIR, metadataPublisher))
        .filter((file) => file.endsWith(".toml"))
        .map((file) => file.slice(0, -5));
    } catch {
      files = [];
    }
    metadataFilesByPublisher.set(metadataPublisher, files);
  }

  const identity = new Set(identityTokens(`${model.id} ${model.name}`));
  const matches = files.filter((file) => identityTokens(file).every((token) => identity.has(token)));
  // A dated ID also matches its undated line (deepseek-v4.1-flash-1214 and deepseek-v4.1-flash), so the match naming
  // the most tokens wins; a tie stays unresolved.
  const most = Math.max(0, ...matches.map((file) => identityTokens(file).length));
  const best = matches.filter((file) => identityTokens(file).length === most);
  return best.length === 1 ? `${metadataPublisher}/${best[0]}` : undefined;
}

function identityTokens(value: string) {
  return value.toLowerCase().match(/[a-z]+|\d+(?:\.\d+)?/g) ?? [];
}

async function fetchPage(accountID: string, token: string, page: number) {
  const url = new URL(`${API_BASE}/${accountID}/ai/models/search`);
  url.searchParams.set("format", "openrouter");
  // Search hides past dates by default. Catch up if sync missed the effective day.
  url.searchParams.set("include_deprecated", "true");
  url.searchParams.set("per_page", "1000");
  url.searchParams.set("page", String(page));

  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const response = await fetch(url, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) {
        throw new Error(`${response.status} ${response.statusText}${await responseDetails(response)}`);
      }
      return CloudflareResponse.parse(await response.json());
    } catch (error) {
      console.warn(
        `Workers AI search page ${page}, attempt ${attempt}/4 failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      if (attempt < 4) await Bun.sleep(30_000);
    }
  }
}

function parseCloudflareModels(raw: unknown): WorkersAiModel[] {
  const response = CloudflareResponse.parse(raw);
  return modelRows(response).flatMap((row) => {
    const parsed = CloudflareModel.safeParse(row);
    if (!parsed.success) {
      console.warn(`Skipping invalid Workers AI model: ${parsed.error.message}`);
      return [];
    }
    try {
      return [normalizeModel(parsed.data)];
    } catch (error) {
      console.warn(`Skipping invalid Workers AI model ${parsed.data.id}: ${error instanceof Error ? error.message : String(error)}`);
      return [];
    }
  });
}

function normalizeModel(model: CloudflareModel) {
  const parsed = WorkersAiReasoning.safeParse(model.reasoning);
  const reasoning = parsed.success ? parsed.data : undefined;
  if (!parsed.success && model.reasoning != null) {
    console.warn(`Ignoring invalid Workers AI reasoning for ${model.id}: ${parsed.error.message}`);
  }
  const id = model.id.replace(/^workers-ai\//, "");
  const normalizedID = id.startsWith("@cf/") ? id : `@cf/${id}`;
  if ("architecture" in model || "top_provider" in model || "supported_parameters" in model) {
    const normalized = WorkersAiModel.parse({ ...model, id: normalizedID, reasoning });
    z.number().int().positive().nullable().parse(normalized.top_provider.max_completion_tokens);
    if (normalized.architecture.input_modalities.length === 0 || normalized.architecture.output_modalities.length === 0) {
      throw new Error("Model modalities must not be empty");
    }
    return normalized;
  }

  return WorkersAiModel.parse({
    id: normalizedID,
    name: model.name,
    created: model.created,
    hugging_face_id: model.hugging_face_id ?? null,
    knowledge_cutoff: null,
    context_length: model.context_length,
    architecture: {
      input_modalities: model.input_modalities ?? ["text"],
      output_modalities: model.output_modalities ?? ["text"],
    },
    pricing: model.pricing,
    top_provider: {
      context_length: model.context_length,
      max_completion_tokens: model.max_output_length ?? null,
    },
    supported_parameters: [
      ...model.supported_sampling_parameters ?? [],
      ...model.supported_features ?? [],
    ],
    reasoning,
    responses_api: model.responses_api,
    tool_choice: model.tool_choice,
    deprecation_date: model.deprecation_date,
  });
}

async function responseDetails(response: Response) {
  const text = await response.text();
  if (text.length === 0) return "";

  try {
    const body = z.object({
      errors: z.array(z.object({
        code: z.union([z.string(), z.number()]).optional(),
        message: z.string().optional(),
      }).passthrough()).optional(),
    }).passthrough().parse(JSON.parse(text));
    const details = body.errors
      ?.map((error) => [error.code, error.message].filter(Boolean).join(": "))
      .filter((message) => message.length > 0)
      .join("; ");
    return details === undefined || details.length === 0 ? "" : ` (${details})`;
  } catch {
    return "";
  }
}
