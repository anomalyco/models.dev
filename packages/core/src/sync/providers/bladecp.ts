import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";

import type { ExistingModel, SyncProvider, SyncedFullModel, SyncedModel } from "../index.js";
import { exactInputTypes } from "../mime.js";
import { resolveDeepInfraBaseModel } from "./deepinfra.js";
import { factorBaseModel, modelMetadata, rawLabModel, resolveModelMetadataBaseModel } from "./openrouter.js";

// BladeCP's public AI models catalog, no key: the models on sale, with prices in USD micros per million tokens, the
// limits the chat endpoint enforces, its capability tags and the `reasoning_effort` levels each model takes (the same
// list the endpoint validates against). Docs: https://developers.bladecp.com/ai-models/models
const API_ENDPOINT = process.env.BLADECP_MODELS_URL ?? "https://api.bladecp.com/api/v1/public/ai/models?currency=USD";

const ROOT = path.join(import.meta.dirname, "..", "..", "..", "..", "..");
const MODELS_DIR = path.join(ROOT, "models");
const PROVIDERS_DIR = path.join(ROOT, "providers");

export const BladecpModel = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  contextTokens: z.number().int().positive(),
  maxOutputTokens: z.number().int().positive(),
  capabilities: z.array(z.string()),
  reasoningEfforts: z.array(z.string()),
  inputMicrosPerM: z.number().int().nonnegative(),
  outputMicrosPerM: z.number().int().nonnegative(),
  available: z.boolean(),
}).passthrough();

const BladecpResponse = z.object({
  data: z.object({
    currency: z.literal("USD"),
    models: z.array(BladecpModel),
  }).passthrough(),
}).passthrough();

/** `fileID` is set by `parseModels`: the ID the model file is written under (see `bladecpFileIDs`). */
export type BladecpModel = z.infer<typeof BladecpModel> & { fileID?: string };

/**
 * The file ID of each catalog ID. The catalog spells some labs two ways (`Qwen/` Hugging Face repos and `qwen/` slugs),
 * and paths that differ only in case merge on case-insensitive filesystems, so every ID of such a lab takes one
 * spelling: the first in sort order. The endpoint matches model IDs case-insensitively, so both call the same model.
 * Two IDs that differ only in case would still collide, so they fail the run before anything is written.
 */
export function bladecpFileIDs(ids: string[]) {
  const spellings = new Map<string, string>();
  const seen = new Set<string>();
  for (const id of [...ids].sort()) {
    if (seen.has(id.toLowerCase())) throw new Error(`BladeCP lists IDs that differ only in case: ${id}`);
    seen.add(id.toLowerCase());
    const lab = id.split("/")[0]!;
    if (!spellings.has(lab.toLowerCase())) spellings.set(lab.toLowerCase(), lab);
  }
  return new Map(
    ids.map((id) => {
      const [lab, ...rest] = id.split("/");
      return [id, [spellings.get(lab!.toLowerCase())!, ...rest].join("/")];
    }),
  );
}

const EFFORT_ORDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
type Effort = (typeof EFFORT_ORDER)[number];

const isEffort = (value: string): value is Effort => (EFFORT_ORDER as readonly string[]).includes(value);

function labExists(modelID: string) {
  return existsSync(path.join(MODELS_DIR, `${modelID}.toml`));
}

let providerIDs: string[] | undefined;

/**
 * The lab model other hosts of the same ID point at. BladeCP's IDs are Hugging Face repos or `<lab>/<model>` slugs, the
 * same strings several hosts already list; their most common `base_model` is the model.
 */
export function peerBaseModel(id: string, root = PROVIDERS_DIR) {
  providerIDs ??= readdirSync(root).filter((provider) => provider !== "bladecp");
  const counts = new Map<string, number>();
  for (const provider of providerIDs) {
    const file = path.join(root, provider, "models", `${id}.toml`);
    if (!existsSync(file)) continue;
    const match = /^base_model\s*=\s*"([^"]+)"/m.exec(readFileSync(file, "utf8"));
    if (match?.[1] !== undefined) counts.set(match[1], (counts.get(match[1]) ?? 0) + 1);
  }
  return [...counts.entries()]
    .filter(([modelID]) => labExists(modelID))
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0];
}

export function resolveBladecpBaseModel(id: string, existingBase?: string) {
  if (existingBase !== undefined && labExists(existingBase)) return existingBase;
  const resolved = resolveDeepInfraBaseModel(id) ?? resolveModelMetadataBaseModel(id);
  if (resolved !== undefined && labExists(resolved)) return resolved;
  return peerBaseModel(id);
}

const price = (micros: number) => Math.round(micros) / 1_000_000;

/**
 * Host fields only: everything else comes from the lab file. The endpoint refuses tools and images on models without
 * those tags and takes no reasoning control but `reasoning_effort`, so a reasoning model without levels is always on.
 */
export function buildBladecpModel(model: BladecpModel, existing: ExistingModel | undefined, baseModel: string): SyncedModel {
  const tags = new Set(model.capabilities);
  const efforts = EFFORT_ORDER.filter((effort) => model.reasoningEfforts.filter(isEffort).includes(effort));
  const reasons = tags.has("reasoning") || modelMetadata(baseModel).reasoning === true;
  const limit: Partial<SyncedFullModel["limit"]> = {
    context: model.contextTokens,
    input: existing?.limit?.input,
    output: Math.min(model.maxOutputTokens, model.contextTokens),
  };
  const vision = tags.has("vision");
  const values: Partial<SyncedFullModel> = {
    attachment: vision,
    // The endpoint takes content parts of type `text` and `image_url` only (developers.bladecp.com/ai-models/chat-completions),
    // so the input side is the host's. It passes the model's answer through, so the output side stays the lab's.
    modalities: { input: vision ? ["text", "image"] : ["text"] } as SyncedFullModel["modalities"],
    tool_call: tags.has("tools"),
    reasoning: tags.has("reasoning") ? true : undefined,
    reasoning_options: reasons ? (efforts.length > 0 ? [{ type: "effort", values: efforts }] : []) : undefined,
    cost: {
      ...existing?.cost,
      input: price(model.inputMicrosPerM),
      output: price(model.outputMicrosPerM),
    },
    limit: limit as SyncedFullModel["limit"],
  };
  return factorBaseModel(
    baseModel,
    values,
    limit,
    existing?.base_model === baseModel ? existing.base_model_omit : undefined,
  );
}

export const bladecp = {
  id: "bladecp",
  name: "BladeCP",
  modelsDir: "providers/bladecp/models",
  preserveBaseModels: false,
  // `available` is false while a model's circuit breaker is open: a pause, not a removal, so it does not filter.
  // Notices name the catalog's own ID; the retention check and the issue use the path the file is written under.
  sourceID(model) {
    return model.id;
  },
  missingModelID(model) {
    return model.fileID ?? model.id;
  },
  skippedNotice(ids) {
    if (ids.length === 0) return [];
    return [`${ids.length} BladeCP models have no lab model to point at: ${ids.map((id) => `\`${id}\``).join(", ")}`];
  },
  async fetchModels() {
    const response = await fetch(API_ENDPOINT);
    if (!response.ok) throw new Error(`BladeCP models request failed: ${response.status} ${response.statusText}`);
    return response.json();
  },
  parseModels(raw) {
    const models = BladecpResponse.parse(raw).data.models;
    if (models.length === 0) throw new Error("BladeCP returned no models; refusing to sync an empty catalog");
    const files = bladecpFileIDs(models.map((model) => model.id));
    return models.map((model): BladecpModel => ({ ...model, fileID: files.get(model.id) }));
  },
  translateModel(model, context) {
    const id = model.fileID ?? model.id;
    const existing = context.existing(id);
    // Lab resolvers and peer hosts know the catalog's own spelling.
    const baseModel = resolveBladecpBaseModel(model.id, existing?.base_model);
    if (baseModel === undefined) return undefined;
    const built = buildBladecpModel(model, existing, baseModel);
    const v2Set: Record<string, unknown> = {};
    // The docs name no image formats, so a generic `image` takes the lab's exact types.
    if (built.modalities?.input !== undefined) v2Set["modalities.input"] = exactInputTypes(baseModel);
    // A model the catalog keeps out of v1 is kept out on this host too.
    if (rawLabModel(baseModel)?.v2_only === true) v2Set.v2_only = true;
    return { id, model: built, ...(Object.keys(v2Set).length > 0 ? { v2Set } : {}) };
  },
} satisfies SyncProvider<BladecpModel>;
