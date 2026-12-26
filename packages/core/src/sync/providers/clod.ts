import { readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";

import type { ExistingModel, SyncProvider, SyncedModel } from "../index.js";

const CATALOG_ENDPOINT = "https://app.clod.io/models.json";
const MODELS_DIR = path.join(import.meta.dir, "..", "..", "..", "..", "..", "models");

const Price = z.object({
  key: z.string(),
  price: z.number().nonnegative(),
}).passthrough();

export const ClodModel = z.object({
  id: z.string().min(1),
  context_size: z.number().int().positive().nullish(),
  max_output_tokens: z.number().int().nullish(),
  free: z.boolean().nullish(),
  deprecated: z.boolean().nullish(),
  pricing: z.object({ prices: z.array(Price) }).passthrough(),
}).passthrough();

export const ClodCatalog = z.object({
  models: z.array(ClodModel).min(30, "CLōD returned a truncated catalog; refusing to touch local models"),
}).passthrough();

export type ClodModel = z.infer<typeof ClodModel>;

/**
 * Syncs CLōD's public catalog (https://app.clod.io/models.json) onto the files
 * already in providers/clod/models: token prices, cached-input prices, context
 * and output limits, and deprecation. Reasoning controls, cache kind, API
 * tables and header comments stay hand-authored. New catalog models (image,
 * video, audio and any new chat model) are reported, not created, because each
 * needs a researched base_model and reasoning controls. Models that drop out of
 * the catalog are kept for manual review.
 */
export const clod = {
  id: "clod",
  name: "CLōD",
  modelsDir: "providers/clod/models",
  skipCreates: true,
  trackMissingModels: false,
  deleteMissing: false,
  sourceID(model) {
    return model.id;
  },
  skippedNotice(ids) {
    return ids.length === 0 ? [] : [`CLōD catalog models not in the catalog yet (add by hand): ${ids.join(", ")}`];
  },
  missingNotice(paths) {
    return paths.map((file) => `CLōD's catalog no longer lists ${file}; review it by hand.`);
  },
  async fetchModels() {
    const response = await fetch(CATALOG_ENDPOINT, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) {
      throw new Error(`CLōD catalog request failed: ${response.status} ${response.statusText}`);
    }
    return response.json();
  },
  parseModels(raw) {
    return ClodCatalog.parse(raw).models;
  },
  translateModel(model, context) {
    const authored = context.authored(model.id);
    if (authored === undefined) return undefined;
    const doc = context.v2?.(model.id);
    return buildClodResult(model, authored, doc, context.catalogRoot);
  },
} satisfies SyncProvider<ClodModel>;

type Doc = Record<string, any>;

function labLimit(
  base: string | undefined,
  catalogRoot?: string,
): { context?: number; input?: number; output?: number } {
  if (!base) return {};
  const modelsDir = catalogRoot ? path.join(catalogRoot, "models") : MODELS_DIR;
  try {
    const lab = Bun.TOML.parse(readFileSync(path.join(modelsDir, `${base}.toml`), "utf8")) as Doc;
    return lab.limit ?? {};
  } catch {
    return {};
  }
}

/**
 * Existing files are patched in place through v2 paths, so hand-authored
 * reasoning controls, cache kind, API tables and comments are untouched.
 * Limit overrides are written only where CLōD differs from the lab entry.
 */
export function buildClodResult(
  model: ClodModel,
  authored: ExistingModel,
  doc: Doc | undefined,
  catalogRoot?: string,
) {
  const { id: _id, ...preserved } = authored;
  const base = (doc?.base_model ?? (authored as Doc).base_model) as string | undefined;
  const lab = labLimit(base, catalogRoot);
  const prices = Object.fromEntries(model.pricing.prices.map((p) => [p.key, p.price]));
  const free = model.free === true;
  const v2Set: Record<string, unknown> = {};

  if ("input_per_1m_tokens" in prices) {
    v2Set["cost.text.input.price"] = free ? 0 : round(prices.input_per_1m_tokens);
    if ("output_per_1m_tokens" in prices) {
      v2Set["cost.text.output.price"] = free ? 0 : round(prices.output_per_1m_tokens);
    }
    const cached = prices.cached_input_per_1m_tokens;
    v2Set["cost.text.input.cache.read"] =
      !free && cached != null && cached !== prices.input_per_1m_tokens ? round(cached) : undefined;
  }

  const own = (doc?.limit ?? {}) as { context?: number; output?: number };
  const ctx = model.context_size ?? undefined;
  if (ctx) v2Set["limit.context"] = ctx === lab.context ? undefined : ctx;
  const effCtx = ctx ?? own.context ?? lab.context;
  const out = model.max_output_tokens && model.max_output_tokens > 0 ? model.max_output_tokens : undefined;
  let desiredOut = out ?? own.output ?? lab.output;
  if (desiredOut && effCtx && desiredOut > effCtx) desiredOut = effCtx;
  if (out !== undefined || (desiredOut !== undefined && own.output !== undefined)) {
    v2Set["limit.output"] = desiredOut === lab.output ? undefined : desiredOut;
  }
  if (desiredOut !== undefined && own.output === undefined && lab.output !== undefined && desiredOut !== lab.output) {
    v2Set["limit.output"] = desiredOut;
  }

  // Drop cache.read removal when the file never had one, to keep the patch a no-op.
  if (v2Set["cost.text.input.cache.read"] === undefined && doc?.cost?.text?.input?.cache?.read === undefined) {
    delete v2Set["cost.text.input.cache.read"];
  }
  if (v2Set["limit.context"] === undefined && own.context === undefined) delete v2Set["limit.context"];
  if (v2Set["limit.output"] === undefined && own.output === undefined) delete v2Set["limit.output"];

  // The v1 view of the returned model must carry the synced prices, or the
  // writer rejects the patched v2 file ("does not reproduce the synced fields").
  const next = { ...preserved, base_model: base } as Doc;
  // status is a v1-carried field, so deprecation goes on the returned model;
  // the patch then writes or clears it in the v2 file.
  if (model.deprecated === true) next.status = "deprecated";
  else if (next.status === "deprecated" || doc?.status === "deprecated") delete next.status;
  if ("cost.text.input.price" in v2Set && (authored as Doc).cost !== undefined) {
    const cost: Doc = { ...((authored as Doc).cost ?? {}) };
    cost.input = v2Set["cost.text.input.price"];
    if ("cost.text.output.price" in v2Set) cost.output = v2Set["cost.text.output.price"];
    const read = v2Set["cost.text.input.cache.read"];
    if (read === undefined) delete cost.cache_read;
    else cost.cache_read = read;
    next.cost = cost;
  }
  // Limits are v1-carried too: mirror the synced values onto the returned model so the
  // writer accepts the patch. An undefined v2Set value drops a redundant override.
  if ("limit.context" in v2Set || "limit.output" in v2Set || "limit.input" in v2Set) {
    const limit: Doc = { ...((preserved as Doc).limit ?? {}) };
    for (const key of ["context", "input", "output"]) {
      if (!("limit." + key in v2Set)) continue;
      if (v2Set["limit." + key] === undefined) delete limit[key];
      else limit[key] = v2Set["limit." + key];
    }
    if (Object.keys(limit).length === 0) delete next.limit;
    else next.limit = limit;
  }

  // An inherited lab limit.input above the synced context would fail validation, so drop
  // it from the base_model merge while the context is below it, and restore it afterwards.
  const omit = ((doc?.base_model_omit ?? (authored as Doc).base_model_omit ?? []) as string[]);
  const ownInput = (doc?.limit as Doc | undefined)?.input as number | undefined;
  const dropInput =
    lab.input !== undefined && ownInput === undefined && effCtx !== undefined && lab.input > effCtx;
  const keptOmit = omit.filter((key) => key !== "limit.input");
  const nextOmit = dropInput ? [...keptOmit, "limit.input"] : keptOmit;
  if (nextOmit.length > 0) next.base_model_omit = nextOmit;
  // An empty list tells the writer to remove the file's own list.
  else if (omit.length > 0) next.base_model_omit = [];
  if (ownInput !== undefined && effCtx !== undefined && ownInput > effCtx) {
    v2Set["limit.input"] = effCtx;
    next.limit = { ...(next.limit ?? {}), input: effCtx };
  }
  return { id: model.id, model: next as SyncedModel, v2Set };
}

function round(value: number) {
  return Math.round(value * 1_000_000) / 1_000_000;
}
