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
const BLADECP_MODELS_DIR = path.join(PROVIDERS_DIR, "bladecp", "models");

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

/** The catalog's rows, each with the ID its file is written under. `parseModels` also checks the catalog's size. */
export function parseBladecpCatalog(raw: unknown) {
  const models = BladecpResponse.parse(raw).data.models;
  const files = bladecpFileIDs(models.map((model) => model.id));
  return models.map((model): BladecpModel => ({ ...model, fileID: files.get(model.id) }));
}

/** The IDs of the model files already on disk: their paths under `providers/bladecp/models`, without `.toml`. */
export function bladecpLocalFileIDs(dir = BLADECP_MODELS_DIR) {
  if (!existsSync(dir)) return [];
  return (readdirSync(dir, { recursive: true }) as string[])
    .filter((file) => file.endsWith(".toml"))
    .map((file) => file.slice(0, -".toml".length).split(path.sep).join("/"));
}

// The runner deletes every file whose model the catalog no longer lists, and the catalog is one unpaginated response,
// so a short list that still parses would remove most of the provider in one sync PR. Two checks run before anything
// is written:
// - The catalog has at least 100 rows. It lists about 280 (283 on 15 December 2026), so no real catalog has come near
//   100, and this check still holds when there are no local files to compare with.
// - It drops at most a quarter of the local files. The catalog moves a little between runs, as models leave it and
//   come back: a recent run removed 12 of 277 files and added 5. A quarter (67 of today's 270 files) leaves room for
//   five times that, while a list that keeps less than three quarters of the local files fails. Publishing already
//   holds a sync PR that deletes more than 10 models for review; this check keeps a cut list from reaching a PR at all.
//   A real retirement larger than a quarter is deleted by hand in a reviewed PR, and the next run compares with the
//   files that are left.
export const BLADECP_MIN_MODELS = 100;
export const BLADECP_MAX_DROPPED_SHARE = 0.25;

export function checkBladecpCatalogSize(models: BladecpModel[], localFileIDs: string[]) {
  if (models.length < BLADECP_MIN_MODELS) {
    throw new Error(
      `BladeCP returned ${models.length} models, fewer than ${BLADECP_MIN_MODELS}; refusing to sync a catalog that looks truncated`,
    );
  }
  const listed = new Set(models.map((model) => (model.fileID ?? model.id).toLowerCase()));
  const dropped = localFileIDs.filter((id) => !listed.has(id.toLowerCase()));
  const limit = Math.floor(localFileIDs.length * BLADECP_MAX_DROPPED_SHARE);
  if (dropped.length > limit) {
    throw new Error(
      `BladeCP no longer lists ${dropped.length} of the ${localFileIDs.length} local models (limit ${limit}); refusing to ` +
        "delete them on a catalog that looks truncated. If BladeCP retired them, delete their files by hand and run the sync again",
    );
  }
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
    const models = parseBladecpCatalog(raw);
    checkBladecpCatalogSize(models, bladecpLocalFileIDs());
    return models;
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
