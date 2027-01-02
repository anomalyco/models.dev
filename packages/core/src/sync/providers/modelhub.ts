import { z } from "zod";

import type { SyncProvider, SyncedV2Model } from "../index.js";

// ModelHub's public unauthenticated pricing catalog (schema_version "1.0").
// Prepaid international USD packages convert at a fixed rate of 1 USD = 600
// platform credits (`currency.international.credits_per_unit = 600`); each tier
// publishes both credits (`credits_min`) and the converted USD rate (`usd_min`).
const API_ENDPOINT = "https://modelhub.cc/api/pricing";

// Fail closed before any deletion if the public endpoint returns a truncated
// video list (live catalog carries 10 video models).
const MIN_LIVE_VIDEO_MODELS = 5;

// ModelHub's documented default video output resolution across Seedance routes.
const DEFAULT_RESOLUTION = "720p";

const RESOLUTION_ORDER = ["480p", "720p", "1080p", "2k", "4k", "2160p"] as const;
const SAFE_SLUG = /^[a-z0-9][a-z0-9._-]*$/i;

const ModelHubVideoTier = z.object({
  spec: z.string().min(1),
  resolution: z.string().min(1),
  credits_min: z.number().finite().nonnegative(),
  credits_max: z.number().finite().nonnegative(),
  usd_min: z.number().finite().nonnegative(),
  usd_max: z.number().finite().nonnegative(),
}).passthrough();

const ModelHubVideoPricing = z.object({
  kind: z.literal("per_second"),
  unit: z.literal("second"),
  tiers: z.array(ModelHubVideoTier).min(1),
}).passthrough();

export const ModelHubVideoModel = z.object({
  slug: z.string().min(1),
  name: z.string().min(1),
  modality: z.literal("video"),
  unit: z.literal("second"),
  pricing: ModelHubVideoPricing,
}).passthrough();

const ModelHubOtherModel = z.object({
  slug: z.string().min(1),
  name: z.string().min(1),
  modality: z.string().refine((modality) => modality !== "video"),
  unit: z.string().min(1),
  pricing: z.record(z.unknown()),
}).passthrough();

export const ModelHubModel = z.union([ModelHubVideoModel, ModelHubOtherModel]);

export const ModelHubResponse = z.object({
  schema_version: z.string().min(1),
  service: z.literal("ModelHub"),
  currency: z.object({
    international: z.object({
      currency: z.literal("USD"),
      credits_per_unit: z.number().finite().positive(),
    }).passthrough(),
  }).passthrough(),
  counts: z.object({
    total: z.number().int().nonnegative(),
    video: z.number().int().nonnegative(),
  }).passthrough().optional(),
  models: z.array(ModelHubModel).min(1),
}).passthrough();

export type ModelHubVideoTier = z.infer<typeof ModelHubVideoTier>;
export type ModelHubVideoModel = z.infer<typeof ModelHubVideoModel>;
export type ModelHubModel = z.infer<typeof ModelHubModel>;

export const modelhub = {
  id: "modelhub",
  name: "ModelHub",
  modelsDir: "providers/modelhub/models",
  // New models need hand-authored base_model mappings (ModelHub slugs omit lab
  // namespaces and can differ from lab filenames, e.g. kling-4.5-preview ->
  // kuaishou/kling-v4.5-preview), MIME modalities, [limit.image] constraints,
  // and [api.videos] tables that /api/pricing does not carry. Uncataloged live
  // video slugs stay notice-only (trackMissingModels: false) rather than
  // opening automated backlog issues until curated in follow-up PRs.
  skipCreates: true,
  trackMissingModels: false,
  deleteMissing: true,
  sourceID(model) {
    return isVideoModel(model) ? model.slug : undefined;
  },
  skippedNotice(ids) {
    if (ids.length === 0) return [];
    return [
      `${ids.length} ModelHub video models were not created because new entries require hand-authored base_model, MIME modalities, [limit.image], and [api.videos] metadata: ${ids.map((id) => `\`${id}\``).join(", ")}`,
    ];
  },
  async fetchModels() {
    return fetchModelHubModels();
  },
  parseModels(raw) {
    return parseModelHubModels(raw);
  },
  translateModel(model, context): SyncedV2Model | undefined {
    const current = context.v2?.(model.slug);
    if (current === undefined) return undefined;
    if (!isVideoModel(model)) {
      return { id: model.slug, v2: current };
    }
    return {
      id: model.slug,
      v2: buildModelHubVideoModel(model, current),
    };
  },
} satisfies SyncProvider<ModelHubModel>;

export async function fetchModelHubModels(fetcher: typeof fetch = fetch) {
  const response = await fetcher(API_ENDPOINT);
  if (!response.ok) {
    throw new Error(`ModelHub pricing request failed: ${response.status} ${response.statusText}`);
  }
  return ModelHubResponse.parse(await response.json());
}

export function parseModelHubModels(raw: unknown): ModelHubModel[] {
  const parsed = ModelHubResponse.parse(raw);
  const seen = new Set<string>();
  const videoModels: ModelHubVideoModel[] = [];

  for (const model of parsed.models) {
    if (!SAFE_SLUG.test(model.slug)) {
      throw new Error(`ModelHub pricing returned an unsafe model slug: ${model.slug}`);
    }
    const lowered = model.slug.toLowerCase();
    if (seen.has(lowered)) {
      throw new Error(`ModelHub pricing returned a duplicate model slug: ${model.slug}`);
    }
    seen.add(lowered);
    if (isVideoModel(model)) {
      validateVideoTiers(model);
      videoModels.push(model);
    }
  }

  if (parsed.counts !== undefined) {
    if (parsed.counts.total !== parsed.models.length || parsed.counts.video !== videoModels.length) {
      throw new Error(
        `ModelHub pricing counts mismatch: expected ${parsed.counts.total} total / ${parsed.counts.video} video, got ${parsed.models.length} / ${videoModels.length}`,
      );
    }
  }

  if (videoModels.length < MIN_LIVE_VIDEO_MODELS) {
    throw new Error(
      `ModelHub pricing looks truncated: only ${videoModels.length} video models (minimum ${MIN_LIVE_VIDEO_MODELS})`,
    );
  }

  return parsed.models;
}

export function buildModelHubVideoCost(tiers: readonly ModelHubVideoTier[]) {
  const sorted = [...tiers].sort((a, b) => compareResolutions(a.resolution, b.resolution));
  const baseTier = sorted.find((tier) => tier.resolution === DEFAULT_RESOLUTION) ?? sorted[0];
  if (baseTier === undefined) {
    throw new Error("ModelHub video model has no pricing tiers");
  }

  const basePrice = roundPrice(baseTier.usd_min);
  const grouped = new Map<number, string[]>();

  for (const tier of sorted) {
    if (tier.resolution === baseTier.resolution) continue;
    const price = roundPrice(tier.usd_min);
    if (price === basePrice) continue;
    const resolutions = grouped.get(price);
    if (resolutions === undefined) grouped.set(price, [tier.resolution]);
    else resolutions.push(tier.resolution);
  }

  const overrides = [...grouped.entries()].map(([price, resolutions]) => ({
    when: {
      resolution: resolutions.length === 1
        ? { equals: resolutions[0]! }
        : { in: resolutions },
    },
    price,
  }));

  return {
    unit: "second" as const,
    price: basePrice,
    ...(overrides.length > 0 ? { overrides } : {}),
  };
}

export function buildModelHubVideoModel(
  model: ModelHubVideoModel,
  current: Record<string, unknown>,
): Record<string, unknown> {
  const next = structuredClone(current);
  const cost = isRecord(next.cost) ? next.cost : {};
  const video = isRecord(cost.video) ? cost.video : {};

  next.cost = {
    ...cost,
    video: {
      ...video,
      output: buildModelHubVideoCost(model.pricing.tiers),
    },
  };

  return next;
}

function validateVideoTiers(model: ModelHubVideoModel) {
  const seen = new Set<string>();
  for (const tier of model.pricing.tiers) {
    const key = tier.resolution.toLowerCase();
    if (seen.has(key)) {
      throw new Error(`ModelHub video model ${model.slug} has duplicate resolution tier: ${tier.resolution}`);
    }
    seen.add(key);
  }
}

function compareResolutions(a: string, b: string) {
  const rankA = RESOLUTION_ORDER.indexOf(a as (typeof RESOLUTION_ORDER)[number]);
  const rankB = RESOLUTION_ORDER.indexOf(b as (typeof RESOLUTION_ORDER)[number]);
  if (rankA !== -1 && rankB !== -1) return rankA - rankB;
  if (rankA !== -1) return -1;
  if (rankB !== -1) return 1;
  return a.localeCompare(b);
}

function roundPrice(value: number) {
  return Number(value.toFixed(6));
}

function isVideoModel(model: ModelHubModel): model is ModelHubVideoModel {
  return model.modality === "video";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
