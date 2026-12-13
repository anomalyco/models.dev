import { readFileSync } from "node:fs";
import path from "node:path";

import { z } from "zod";

import type { ExistingModel, SyncedModel, SyncProvider } from "../index.js";
import { modelMetadata } from "./openrouter.js";

// Ironlane is an OpenAI-compatible relay. Its public catalog lists every model it serves
// with the default provider's list prices and serving limits. The catalog owns the model
// set, prices and limits (limits only ever lowered, so a smaller cap stays). Everything else
// in a file depends on which provider serves the model and how Ironlane's gateway calls it:
// reasoning, cache, input modalities and the serving-route notes in the header. The catalog
// doesn't describe that, so those stay hand-authored, and curation.toml records the route
// each file was written for. A file whose model changed default provider is kept unchanged,
// with a notice, until it is re-authored.

const CATALOG = "https://app-api.ironlane.ai/api/models";
const HEADERS = { Accept: "application/json", "User-Agent": "models.dev-sync" };
const PAGE_SIZE = 100;
const MAX_PAGES = 100;
const DETAIL_CONCURRENCY = 4;
// A 429 or 5xx is retried twice (after 1 s, then 4 s, or the Retry-After seconds up to 30 s);
// a request still failing then fails the run before any write.
const RETRY_DELAYS_MS = [1_000, 4_000];
const MAX_RETRY_AFTER_MS = 30_000;
// Absence removes a model, so a list this short is treated as truncated, not as a retirement.
const MIN_MODELS = 100;

const CURATION_PATH = path.join(
  import.meta.dirname,
  "..",
  "..",
  "..",
  "..",
  "..",
  "providers",
  "ironlane",
  "curation.toml",
);

const CatalogPrice = z.object({
  scope: z.string(),
  modality: z.string(),
  type: z.string(),
  unit: z.string(),
  unitScale: z.number().int().positive(),
  priceMicroCents: z.number().int().nonnegative(),
  conditions: z.unknown().nullable(),
}).passthrough();

const CatalogProvider = z.object({
  name: z.string().min(1),
  isPreferred: z.boolean(),
  isFree: z.boolean().optional(),
  prices: z.array(CatalogPrice).nullable().optional(),
}).passthrough();

export const IronlaneModel = z.object({
  apiModelId: z.string().min(1),
  slug: z.string().min(1),
  contextWindow: z.number().int().nonnegative().nullable().optional(),
  maxOutputTokens: z.number().int().nonnegative().nullable().optional(),
  isFree: z.boolean().optional(),
  providers: z.array(CatalogProvider),
}).passthrough();

export type IronlaneModel = z.infer<typeof IronlaneModel>;

const ListingPage = z.array(z.object({ slug: z.string().min(1) }).passthrough());

const Curation = z.object({
  routes: z.record(z.string(), z.string().min(1)),
  skip: z.record(z.string(), z.string().min(1)).default({}),
}).strict();

export type IronlaneCuration = z.infer<typeof Curation>;

let curation: IronlaneCuration | undefined;

function curated(): IronlaneCuration {
  curation ??= Curation.parse(Bun.TOML.parse(readFileSync(CURATION_PATH, "utf8")));
  return curation;
}

/** A v2 price path the catalog fills, with the unit the file writes for it. */
interface PriceEntry {
  path: string;
  unit: "token" | "character" | "minute" | "image" | undefined;
  price: number;
}

const CACHE_READ = "cost.text.input.cache.read";

/** The v2 price paths a file can carry, with where their unit sits. */
const PRICED_PATHS = [
  "cost.text.input",
  "cost.text.output",
  "cost.audio.input",
  "cost.audio.output",
  "cost.image.output",
] as const;

export const ironlane = {
  id: "ironlane",
  name: "Ironlane",
  modelsDir: "providers/ironlane/models",
  // Files are authored with their serving route and reasoning controls, which the catalog
  // doesn't carry, so new models are reported instead of created, and no issue is opened:
  // the issue fixer has no way to learn the route either.
  skipCreates: true,
  trackMissingModels: false,
  sourceID(model) {
    return curated().skip[model.apiModelId] === undefined ? model.apiModelId : undefined;
  },
  skippedNotice(ids) {
    if (ids.length === 0) return [];
    return [
      `${ids.length} Ironlane catalog models have no file yet; author each with its base_model, serving route`
        + ` and reasoning controls, and add its route to curation.toml: `
        + ids.map((id) => `\`${id}\``).join(", "),
    ];
  },
  sourceNotices(models) {
    const live = new Set(models.map((model) => model.apiModelId));
    const stale = Object.keys(curated().routes).filter((id) => !live.has(id));
    return stale.length === 0
      ? []
      : [`curation.toml lists routes for models the catalog no longer serves: ${stale.map((id) => `\`${id}\``).join(", ")}`];
  },
  async fetchModels() {
    return fetchIronlaneModels();
  },
  parseModels(raw) {
    return z.array(IronlaneModel).parse(raw);
  },
  translateModel(model, context) {
    return translateIronlaneModel(model, context, curated());
  },
} satisfies SyncProvider<IronlaneModel>;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A GET, retried on 429 and 5xx (RETRY_DELAYS_MS); the last response either way. */
async function getWithRetry(fetcher: typeof fetch, url: string, wait: (ms: number) => Promise<void>) {
  let response = await fetcher(url, { headers: HEADERS });
  for (const delay of RETRY_DELAYS_MS) {
    if (response.status !== 429 && response.status < 500) return response;
    const retryAfter = Number(response.headers.get("retry-after"));
    const asked = Number.isFinite(retryAfter) && retryAfter > 0;
    await wait(asked ? Math.min(retryAfter * 1_000, MAX_RETRY_AFTER_MS) : delay);
    response = await fetcher(url, { headers: HEADERS });
  }
  return response;
}

export async function fetchIronlaneModels(
  fetcher: typeof fetch = fetch,
  wait: (ms: number) => Promise<void> = sleep,
): Promise<unknown[]> {
  const listing: { slug: string }[] = [];
  let cursor: string | null = null;
  let total = Number.NaN;
  let pages = 0;
  do {
    const query = new URLSearchParams({ limit: String(PAGE_SIZE) });
    if (cursor !== null) query.set("cursor", cursor);
    const response = await getWithRetry(fetcher, `${CATALOG}?${query}`, wait);
    if (!response.ok) {
      throw new Error(`Ironlane catalog request failed: ${response.status} ${response.statusText}`);
    }
    listing.push(...ListingPage.parse(await response.json()));
    total = Number(response.headers.get("x-total-count") ?? Number.NaN);
    cursor = response.headers.get("x-next-cursor") || null;
    if (++pages > MAX_PAGES) throw new Error(`Ironlane catalog pagination did not end after ${MAX_PAGES} pages`);
  } while (cursor !== null);

  if (!Number.isInteger(total) || listing.length !== total) {
    throw new Error(`Ironlane catalog listed ${listing.length} models but X-Total-Count is ${total}`);
  }
  if (listing.length < MIN_MODELS) {
    throw new Error(
      `Ironlane catalog returned ${listing.length} models, below the ${MIN_MODELS} needed to tell a`
        + " retirement from a truncated response",
    );
  }

  // The listing has no prices or default provider; each model's own page has both.
  return mapLimit(listing, DETAIL_CONCURRENCY, async ({ slug }) => {
    const response = await getWithRetry(fetcher, `${CATALOG}/${encodeURIComponent(slug)}`, wait);
    if (!response.ok) {
      throw new Error(`Ironlane catalog model ${slug} failed: ${response.status} ${response.statusText}`);
    }
    return response.json() as Promise<unknown>;
  });
}

async function mapLimit<T, R>(items: T[], limit: number, map: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await map(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/** What translateModel reads back from the existing files (the runner's context). */
export interface IronlaneContext {
  existing(id: string): ExistingModel | undefined;
  authored(id: string): ExistingModel | undefined;
  v2?(id: string): Record<string, unknown> | undefined;
}

export function translateIronlaneModel(model: IronlaneModel, context: IronlaneContext, routes: IronlaneCuration) {
  const id = model.apiModelId;
  if (routes.skip[id] !== undefined) return undefined;
  const existing = context.existing(id);
  const authored = context.authored(id);
  const doc = context.v2?.(id);
  // A model without a file is authored by hand (skipCreates), so it is only reported.
  if (existing === undefined || authored === undefined || doc === undefined) return undefined;

  const keep = (reason: string) => ({
    id,
    model: authored as SyncedModel,
    notices: [`Kept \`${id}\` unchanged: ${reason}`],
  });

  const preferred = model.providers.filter((provider) => provider.isPreferred);
  if (preferred.length !== 1) return keep(`the catalog lists ${preferred.length} default providers for it`);
  const provider = preferred[0]!;
  const route = routes.routes[id];
  if (route === undefined) return keep("curation.toml records no serving route for it");
  if (route !== provider.name) {
    return keep(
      `its default provider changed from ${route} to ${provider.name}; its reasoning, cache, input and`
        + ` header notes describe ${route}, so re-author it`,
    );
  }

  const catalogMapped = catalogPrices(provider.prices ?? []);
  if (typeof catalogMapped === "string") return keep(catalogMapped);
  // A file that says `cache = false` (Claude on Anthropic's API, where Ironlane adds no
  // cache_control) publishes no cached-input price, whatever the catalog lists.
  const mapped = getPath(doc, "capabilities.cache") === false
    ? catalogMapped.filter((entry) => entry.path !== CACHE_READ)
    : catalogMapped;
  if (mapped.length === 0) return keep(`${provider.name} has no price for it in the catalog`);

  // The file's priced fields must be the ones the catalog prices: a price appearing or going
  // away (a cached-input price, audio, a unit change) changes what the header and the cache
  // capability say, so it needs re-authoring.
  const filed = filedPrices(doc);
  const shape = (entries: { path: string; unit: string | undefined }[]) =>
    entries.map((entry) => `${entry.path}${entry.unit === undefined || entry.unit === "token" ? "" : `/${entry.unit}`}`).sort().join(", ");
  if (shape(filed) !== shape(mapped)) {
    return keep(`its priced fields changed from [${shape(filed)}] to [${shape(mapped)}]`);
  }

  // A zero price is published only with the catalog's free flags, or where the file already
  // says 0 (a lab whose own host charges 0, recorded in the header).
  const free = model.isFree === true && provider.isFree === true;
  for (const entry of mapped) {
    if (entry.price === 0 && !free && filed.find((f) => f.path === entry.path)?.price !== 0) {
      return keep(`the catalog lists a 0 price at ${entry.path} without marking it free`);
    }
  }

  const priceAt = (pricePath: string) => mapped.find((entry) => entry.path === pricePath)?.price;
  const v2Set = Object.fromEntries(
    mapped.map((entry) => [entry.path === CACHE_READ ? entry.path : `${entry.path}.price`, entry.price]),
  );

  // Media files (v2-only, or priced per minute, character or image) have no v1 cost; their
  // prices are set on the v2 file directly.
  if (existing.cost === undefined) {
    return { id, model: authored as SyncedModel, v2Set };
  }

  const cost = {
    ...existing.cost,
    input: priceAt("cost.text.input") ?? existing.cost.input,
    output: priceAt("cost.text.output") ?? existing.cost.output,
    cache_read: existing.cost.cache_read === undefined ? undefined : priceAt(CACHE_READ),
    input_audio: existing.cost.input_audio === undefined ? undefined : priceAt("cost.audio.input"),
    output_audio: existing.cost.output_audio === undefined ? undefined : priceAt("cost.audio.output"),
  };

  // Only cost and limits are written; every other field is the file's own, as authored. (Re-
  // deriving the whole file against its lab would drop overrides the v1 view can't tell apart
  // from the lab, such as an exact list of image types where the lab says `image`.)
  const chat = (existing.type ?? "chat") === "chat" && doc.v2_only !== true;
  const limits = chat ? syncedLimits(model, existing, authored) : { limit: authored.limit, omit: authored.base_model_omit };
  return {
    id,
    model: {
      ...authored,
      cost,
      limit: limits.limit,
      base_model_omit: limits.omit,
    } as SyncedModel,
    v2Set,
  };
}

/**
 * A chat file's limits after the catalog: the lowest of the lab's, the catalog's and the
 * serving host's own entry, so the catalog only ever lowers them. A base_model file writes a
 * limit only where it differs from the lab's, and omits a lab `input` limit above its context.
 */
function syncedLimits(model: IronlaneModel, existing: ExistingModel, authored: ExistingModel) {
  const context = atMost(existing.limit?.context, positive(model.contextWindow));
  const output = atMost(existing.limit?.output, positive(model.maxOutputTokens));
  if (authored.base_model === undefined) {
    return { limit: { ...existing.limit, context, output } as ExistingModel["limit"], omit: authored.base_model_omit };
  }
  const lab = (modelMetadata(authored.base_model).limit ?? {}) as { context?: number; output?: number; input?: number };
  const written = Object.fromEntries(
    Object.entries({
      ...authored.limit,
      context: context !== lab.context ? context : undefined,
      output: output !== lab.output ? output : undefined,
    }).filter(([, value]) => value !== undefined),
  );
  let omit = authored.base_model_omit;
  if (lab.input !== undefined && context !== undefined && lab.input > context && !(omit ?? []).includes("limit.input")) {
    omit = [...(omit ?? []), "limit.input"];
  }
  return {
    limit: (Object.keys(written).length > 0 ? written : undefined) as ExistingModel["limit"],
    omit,
  };
}

/**
 * The default provider's catalog prices as v2 price paths, or why one can't be mapped.
 * Token, character and image prices are per 1M tokens, per 1M characters and per image;
 * audio priced per second is published per minute. An explicit cache write has no file
 * field (no explicit cache is listed), as in the hand-authored files.
 */
export function catalogPrices(prices: z.infer<typeof CatalogPrice>[]): PriceEntry[] | string {
  const entries: PriceEntry[] = [];
  for (const entry of prices) {
    if (entry.conditions !== null) return `a conditional price (${entry.scope} ${entry.modality} ${entry.type})`;
    const usd = entry.priceMicroCents / 100_000_000;
    const key = `${entry.scope} ${entry.modality} ${entry.type} ${entry.unit}/${entry.unitScale}`;
    switch (key) {
      case "input text prompt token/1000000":
        entries.push({ path: "cost.text.input", unit: "token", price: usd });
        break;
      case "input text prompt character/1000000":
        entries.push({ path: "cost.text.input", unit: "character", price: usd });
        break;
      case "input text cached_prompt token/1000000":
        entries.push({ path: CACHE_READ, unit: undefined, price: usd });
        break;
      case "input text cache_write token/1000000":
        break;
      case "output text completion token/1000000":
        entries.push({ path: "cost.text.output", unit: "token", price: usd });
        break;
      case "input audio prompt token/1000000":
        entries.push({ path: "cost.audio.input", unit: "token", price: usd });
        break;
      case "input audio prompt second/60":
        entries.push({ path: "cost.audio.input", unit: "minute", price: usd });
        break;
      case "output audio completion token/1000000":
        entries.push({ path: "cost.audio.output", unit: "token", price: usd });
        break;
      case "output image completion image/1":
        entries.push({ path: "cost.image.output", unit: "image", price: usd });
        break;
      case "output image completion token/1000000":
        entries.push({ path: "cost.image.output", unit: "token", price: usd });
        break;
      default:
        return `an unmapped catalog price (${key})`;
    }
  }
  return entries;
}

/** The prices a v2 file carries, at the paths `catalogPrices` uses. */
export function filedPrices(doc: Record<string, unknown>): PriceEntry[] {
  const entries: PriceEntry[] = [];
  for (const pricePath of PRICED_PATHS) {
    const node = getPath(doc, pricePath) as { price?: unknown; unit?: unknown } | undefined;
    if (typeof node?.price !== "number") continue;
    const unit = typeof node.unit === "string" ? node.unit : "token";
    entries.push({ path: pricePath, unit: unit as PriceEntry["unit"], price: node.price });
  }
  const cacheRead = getPath(doc, CACHE_READ);
  if (typeof cacheRead === "number") entries.push({ path: CACHE_READ, unit: undefined, price: cacheRead });
  return entries;
}

function getPath(doc: Record<string, unknown>, key: string): unknown {
  return key.split(".").reduce<unknown>(
    (node, part) => (node !== null && typeof node === "object" ? (node as Record<string, unknown>)[part] : undefined),
    doc,
  );
}

function positive(value: number | null | undefined): number | undefined {
  return typeof value === "number" && value > 0 ? value : undefined;
}

function atMost(current: number | undefined, reported: number | undefined): number | undefined {
  if (current === undefined) return reported;
  if (reported === undefined) return current;
  return Math.min(current, reported);
}
