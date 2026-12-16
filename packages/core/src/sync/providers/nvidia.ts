import { z } from "zod";

import { AuthoredModel } from "../../schema.js";
import type { ExistingModel, SyncProvider, SyncedBaseModel, SyncedModel } from "../index.js";

// Both are public and need no key.
const API_ENDPOINT = "https://integrate.api.nvidia.com/v1/models";
const CATALOG_ENDPOINT = "https://build.nvidia.com/models.md";

const NvidiaApiModel = z.object({
  id: z.string().min(1),
  object: z.literal("model"),
}).passthrough();

const NvidiaResponse = z.object({
  models: z.object({ object: z.literal("list"), data: z.array(NvidiaApiModel) }).passthrough(),
  catalog: z.string(),
});

export interface NvidiaModel {
  id: string;
  /** The model also has a page in the build.nvidia.com catalog. */
  listed: boolean;
  /** A catalog page with no ID in GET /v1/models (image, speech and retrieval endpoints), kept to check retained files. */
  catalogOnly?: true;
}

// The catalog links each model page by a slug that has no publisher and spells dots three ways
// (`kimi-k3_1-pro`, `glm-5-3-flash`, `laguna-xs-2.1`), so both sides are compared with `.` and `_` as `-`.
const slug = (name: string) => name.toLowerCase().replace(/[._]/g, "-");
const idSlug = (id: string) => slug(id.slice(id.lastIndexOf("/") + 1));

export function parseNvidiaCatalog(markdown: string) {
  return new Set([...markdown.matchAll(/\]\(\/[^/)\s]+\/([^/)\s]+)\.md\)/g)].map((match) => slug(match[1]!)));
}

// GET /v1/models keeps retired IDs and omits live ones (see providers/nvidia/provider.toml), so on its own it can't
// say a model is live. An ID is reported only when the catalog lists a page for it as well. Catalog pages with no API
// ID are returned as catalogOnly entries so retained files can be checked against the catalog.
export function parseNvidiaModels(raw: unknown): NvidiaModel[] {
  const { models, catalog } = NvidiaResponse.parse(raw);
  if (models.data.length === 0) throw new Error("NVIDIA returned no models; refusing to sync an empty list");
  const listed = parseNvidiaCatalog(catalog);
  if (listed.size === 0) throw new Error("NVIDIA catalog page listed no models; its format may have changed");
  const api = models.data.map((model) => ({ id: model.id, listed: listed.has(idSlug(model.id)) }));
  const inApi = new Set(api.map((model) => idSlug(model.id)));
  const pages = [...listed].filter((page) => !inApi.has(page)).map((page) => ({ id: page, listed: true, catalogOnly: true as const }));
  return [...api, ...pages];
}

function preserveAuthoredModel(id: string, authored: ExistingModel): SyncedModel {
  if (authored.base_model !== undefined) return authored as SyncedBaseModel;

  const parsed = AuthoredModel.safeParse({ id, ...authored });
  if (!parsed.success) {
    parsed.error.cause = { provider: "nvidia", model: id };
    throw parsed.error;
  }
  const { id: _id, ...model } = parsed.data;
  return model;
}

export async function fetchNvidiaModels(fetcher: typeof fetch = fetch) {
  const [models, catalog] = await Promise.all([fetcher(API_ENDPOINT), fetcher(CATALOG_ENDPOINT)]);
  if (!models.ok) throw new Error(`NVIDIA models request failed: ${models.status} ${models.statusText}`);
  if (!catalog.ok) throw new Error(`NVIDIA catalog request failed: ${catalog.status} ${catalog.statusText}`);
  return { models: await models.json(), catalog: await catalog.text() };
}

export const nvidia = {
  id: "nvidia",
  name: "Nvidia",
  modelsDir: "providers/nvidia/models",
  // Neither source gives limits or reasoning controls, so new models are reported instead of created.
  skipCreates: true,
  trackMissingModels: true,
  // The API omits live models, so a local file missing from it is kept.
  deleteMissing: false,
  sourceID(model) {
    return model.listed && !model.catalogOnly ? model.id : undefined;
  },
  skippedNotice(ids) {
    if (ids.length === 0) return [];
    return [
      `${ids.length} NVIDIA models returned by the API and listed in the catalog are missing from the local catalog and require hand-authored metadata.`,
      `Missing remote IDs: ${ids.map((id) => `\`${id}\``).join(", ")}`,
    ];
  },
  // The catalog decides what's live, so a retained file whose page is gone from it is likely retired (a retired ID
  // returns 410 Gone with its end-of-life date). Reported for review, never deleted.
  missingNotice(paths, models) {
    const pages = new Set(models.filter((model) => model.listed).map((model) => idSlug(model.id)));
    const unlisted = paths.filter((file) => !pages.has(idSlug(file.replace(/\.toml$/, ""))));
    if (unlisted.length === 0) return [];
    return [
      `${unlisted.length} local NVIDIA models have no page in https://build.nvidia.com/models.md and were retained for manual lifecycle review (a retired ID returns 410 Gone with its end-of-life date).`,
      `Unlisted local paths: ${unlisted.map((file) => `\`${file}\``).join(", ")}`,
    ];
  },
  async fetchModels() {
    return fetchNvidiaModels();
  },
  parseModels: parseNvidiaModels,
  translateModel(model, context) {
    // A file for an API ID without a catalog page is retained and reported by missingNotice.
    if (!model.listed || model.catalogOnly) return undefined;
    const authored = context.authored(model.id);
    if (authored === undefined) return undefined;
    return { id: model.id, model: preserveAuthoredModel(model.id, authored) };
  },
} satisfies SyncProvider<NvidiaModel>;
