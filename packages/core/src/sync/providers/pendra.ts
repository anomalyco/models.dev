import { existsSync } from "node:fs";
import path from "node:path";

import { z } from "zod";

import type { SyncProvider, SyncedV2Model } from "../index.js";

// Pendra publishes its whole listing here, already written as v2 model files. No authentication.
export const PENDRA_ENDPOINT = "https://pendra.ai/models-dev.json";

// Models missing from the file are removed, so a file this short is treated as broken. Pendra listed 67 in December 2026.
const MIN_MODELS = 30;

// The API address and AI SDK package stay in provider.toml, so the listing can't change either.
const ApiTable = z.object({
  base_url: z.never().optional(),
  path: z.never().optional(),
  sdk: z.object({ aisdk: z.literal("none").optional() }).passthrough().optional(),
}).passthrough();

const PendraModel = z.object({
  id: z.string().regex(/^\w[\w.:-]*$/),
  header: z.string().regex(/^#.*(\n#.*)*$/),
  v2: z.object({
    schema: z.literal(2),
    base_model: z.string().regex(/^\w[\w.-]*\/\w[\w.:-]*$/),
    api: z.record(ApiTable).optional(),
    // Pendra has no experimental modes.
    experimental: z.never().optional(),
  }).passthrough(),
});

export const PendraListing = z.object({
  models: z.array(PendraModel).min(MIN_MODELS),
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
  // The listing states every capability itself.
  inheritPredecessorCapabilities: false,
  fetchModels: fetchPendraListing,
  parseModels(raw: unknown) {
    return PendraListing.parse(raw).models;
  },
  sourceID: (model: PendraModel) => model.id,
  translateModel({ id, header, v2 }: PendraModel, context): SyncedV2Model {
    // A lab file renamed since the listing was generated: the runner keeps this model's current file and reports it.
    if (!existsSync(path.join(context.catalogRoot ?? ".", "models", `${v2.base_model}.toml`))) {
      throw new Error(`no lab entry ${v2.base_model}`);
    }
    return { id, header, v2 };
  },
} satisfies SyncProvider<PendraModel>;
