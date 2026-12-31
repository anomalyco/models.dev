import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { z } from "zod";

import type { SyncProvider, SyncedV2Model } from "../index.js";

// Pendra publishes its whole listing here, already written as v2 model files. No authentication.
export const PENDRA_ENDPOINT = "https://pendra.ai/models-dev.json";

// The API address and chat SDK packages stay in provider.toml. Every other API Pendra lists has one allowed value: its
// openai-compatible entry point, or "none" where no package serves it.
const api = <T extends z.ZodRawShape>(sdk: T) => z.object({ sdk: z.object(sdk).strict() }).strict().optional();
const served = (name: string) => api({ opencodeai: z.literal(`@opencode/ai/providers/openai-compatible/${name}`) });
const unserved = api({ aisdk: z.literal("none"), opencodeai: z.literal("none") });

// Only the v2 fields Pendra may list. The runner checks their contents against the v2 schema.
const PendraModel = z.object({
  id: z.string().regex(/^\w[\w.:-]*$/),
  // Comment lines only, with no control characters.
  header: z.string().regex(/^#[^\p{Cc}\u2028\u2029]*(\n#[^\p{Cc}\u2028\u2029]*)*$/u),
  v2: z.object({
    schema: z.literal(2),
    v2_only: z.boolean().optional(),
    base_model: z.string().regex(/^\w[\w.-]*\/\w[\w.:-]*$/),
    base_model_omit: z.array(z.string()).optional(),
    modalities: z.record(z.unknown()).optional(),
    capabilities: z.record(z.unknown()).optional(),
    limit: z.record(z.unknown()).optional(),
    api: z.object({
      "chat-completions": z.object({ compatibility: z.record(z.unknown()) }).strict().optional(),
      embeddings: served("embeddings"),
      images: served("images"),
      rerank: unserved,
      moderations: unserved,
    }).strict().optional(),
    cost: z.record(z.unknown()).optional(),
  }).strict(),
});

export const PendraListing = z.object({
  models: z.array(PendraModel).min(1),
});

export type PendraModel = z.infer<typeof PendraModel>;

export async function fetchPendraListing(fetcher: typeof fetch = fetch) {
  const response = await fetcher(PENDRA_ENDPOINT, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`Pendra listing request failed: ${response.status}`);
  return PendraListing.parse(await response.json());
}

export const pendra = {
  id: "pendra",
  name: "Pendra",
  modelsDir: "providers/pendra/models",
  authoritativeHeaders: true,
  // The listing is unauthenticated, so a model missing from one response keeps its file.
  deleteMissing: false,
  missingNotice(paths, models) {
    // The runner also passes the files of listed models that translateModel rejected.
    const listed = new Set(models.map((model) => `${model.id}.toml`));
    const missing = paths.filter((file) => !listed.has(file));
    if (missing.length === 0) return [];
    return [`${missing.length} local Pendra models are no longer listed and were retained; a human removes retired models: ${missing.map((file) => `\`${file}\``).join(", ")}`];
  },
  // The listing states every capability itself.
  inheritPredecessorCapabilities: false,
  fetchModels: fetchPendraListing,
  parseModels(raw: unknown) {
    return PendraListing.parse(raw).models;
  },
  sourceID: (model: PendraModel) => model.id,
  translateModel({ id, header, v2 }: PendraModel, context): SyncedV2Model {
    // A lab file renamed since the listing was generated: the runner keeps this model's current file and reports it.
    const labFile = path.join(context.catalogRoot ?? ".", "models", `${v2.base_model}.toml`);
    if (!existsSync(labFile)) throw new Error(`no lab entry ${v2.base_model}`);
    // Models don't inherit v2_only, so without its own flag this one would be added to the v1 API.
    const lab = Bun.TOML.parse(readFileSync(labFile, "utf8")) as { v2_only?: boolean };
    if (lab.v2_only && !v2.v2_only) throw new Error("lab entry is v2_only, but the listing doesn't say so");
    const reasoning = v2.capabilities?.reasoning as { toggle?: boolean; effort?: unknown } | undefined;
    if (reasoning?.toggle && !/^# Toggle: [\w.]+ = \S/m.test(header)) throw new Error("reasoning toggle without a # Toggle comment");
    if (reasoning?.toggle && Array.isArray(reasoning.effort) && reasoning.effort.includes("none")) throw new Error("reasoning toggle next to a none effort");
    // v2_only decides whether the v1 API lists a model, and auto-merge would count a change as an ordinary update.
    const current = context.v2?.(id);
    if (current && Boolean(current.v2_only) !== Boolean(v2.v2_only)) throw new Error("v2_only changed, so edit the file by hand");
    // The listing never sends these, so ones set by hand stay.
    const { name, status, experimental } = current ?? {};
    return { id, header, v2: { ...v2, name, status, experimental } };
  },
} satisfies SyncProvider<PendraModel>;
