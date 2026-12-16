import { createHash } from "node:crypto";

import type {
  CatalogIndexV2,
  ModelTypeV2,
  ProviderIndexEntryV2,
  ProviderV2,
} from "./schema-v2.js";

export interface ProviderShardV2 {
  readonly id: string;
  readonly json: string;
  readonly entry: ProviderIndexEntryV2;
}

// Builds deterministic per-provider JSON shards and index entries for the v2 catalog.
// Provider and model keys are sorted so identical catalog data hashes identically across
// machines, while each model's `api` key order (which defines the default API) stays intact.
export function buildProviderShardsV2(
  providers: Record<string, ProviderV2>,
): Record<string, ProviderShardV2> {
  const shards: Record<string, ProviderShardV2> = {};
  for (const id of Object.keys(providers).sort()) {
    const provider = providers[id]!;
    const modelIDs = Object.keys(provider.models).sort();
    const models = Object.fromEntries(modelIDs.map((modelID) => [modelID, provider.models[modelID]!]));
    const normalized: ProviderV2 = {
      id: provider.id,
      name: provider.name,
      doc: provider.doc,
      env: provider.env,
      models,
    };
    const json = JSON.stringify(normalized);
    const bytes = Buffer.byteLength(json, "utf8");
    const hash = createHash("sha256").update(json, "utf8").digest("hex").slice(0, 16);
    const types = [...new Set(Object.values(models).map((model) => model.type))].sort() as ModelTypeV2[];
    shards[id] = {
      id,
      json,
      entry: {
        id: provider.id,
        name: provider.name,
        doc: provider.doc,
        env: provider.env,
        hash,
        bytes,
        model_count: modelIDs.length,
        types,
      },
    };
  }
  return shards;
}

export function buildCatalogIndexV2(
  shards: Record<string, ProviderShardV2>,
): CatalogIndexV2 {
  const providers: Record<string, ProviderIndexEntryV2> = {};
  for (const id of Object.keys(shards).sort()) {
    providers[id] = shards[id]!.entry;
  }
  return {
    version: 1,
    providers,
  };
}
