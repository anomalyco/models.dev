import { readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";

import type { SyncProvider, SyncedV2Model } from "../index.js";

const API_ENDPOINT = "https://api.tikiapi.com/v1/models";
const ROOT = path.join(import.meta.dir, "..", "..", "..", "..", "..");

// TikiAPI's video model IDs and the lab models they serve. Video models whose
// lab model isn't in the catalog (MAGI-2, Muse Video 2) are left out until it is.
// Sources (accessed 2026-12-28): the catalog's own names and descriptions, and
// https://tikiapi.com/llms.txt, which names each model's lab.
export const BASE_MODELS: Record<string, string> = {
  "seedance-2.6": "bytedance-seed/seedance-2.6",
  "seedance-2.6-flash": "bytedance-seed/seedance-2.6-flash",
  "seedance-2.5": "bytedance-seed/seedance-2.5",
  "seedance-2.0": "bytedance-seed/seedance-2.0",
  "seedance-2.0-fast": "bytedance-seed/seedance-2.0-fast",
  // Kling 4.5: 3-45 s, 480p draft and 1080p, the model Kling released as Kling 4.5 Preview.
  "kling-4.5": "kuaishou/kling-v4.5-preview",
  "wan-3.0": "alibaba/wan3.0-video",
  happywan: "alibaba/happywan",
  "gemini-omni-1.2-flash": "google/gemini-omni-1.2-flash",
};

// Prices are US dollars as decimal strings.
const Price = z
  .object({
    resolution: z.string().nullable().optional(),
    unit: z.string(),
    usd: z.string(),
    with_video_usd: z.string().optional(),
  })
  .passthrough();

export const TikiAPIModel = z
  .object({
    id: z.string().min(1),
    kind: z.string(),
    status: z.string().optional(),
    pricing: z.array(Price),
  })
  .passthrough();

export const TikiAPIResponse = z
  .object({
    data: z.array(TikiAPIModel).min(1, "TikiAPI returned an empty catalog; refusing to touch local models"),
  })
  .passthrough();

export type TikiAPIModel = z.infer<typeof TikiAPIModel>;

function usd(value: string) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) throw new Error(`TikiAPI: unexpected price ${value}`);
  return number;
}

// Short side in pixels, for ordering resolution labels ("480p" < "720p" < "1080p" < "4k").
function pixels(resolution: string) {
  if (/^\d+p$/.test(resolution)) return Number.parseInt(resolution, 10);
  if (/^\d+k$/i.test(resolution)) return Number.parseInt(resolution, 10) * 540;
  return Number.POSITIVE_INFINITY;
}

/**
 * The per-second video price table: the smallest resolution is the base price, every other resolution an
 * override, and the price with reference videos (`with_video_usd`) an `input_video` override where it differs.
 * Models sold by the clip (`unit = "item"`) or without a price per second return undefined.
 */
export function videoCost(model: TikiAPIModel) {
  const rows = model.pricing.filter((row) => row.unit === "second" && row.resolution);
  if (rows.length === 0 || rows.length !== model.pricing.length) return undefined;
  rows.sort((a, b) => pixels(a.resolution!) - pixels(b.resolution!));
  const [base, ...rest] = rows;
  const overrides: Array<{ when: Record<string, { equals: string | boolean }>; price: number }> = [];
  for (const row of rest) {
    overrides.push({ when: { resolution: { equals: row.resolution! } }, price: usd(row.usd) });
  }
  for (const row of rows) {
    if (row.with_video_usd === undefined || usd(row.with_video_usd) === usd(row.usd)) continue;
    overrides.push({
      when: row === base
        ? { input_video: { equals: true } }
        : { resolution: { equals: row.resolution! }, input_video: { equals: true } },
      price: usd(row.with_video_usd),
    });
  }
  return {
    video: {
      output: {
        unit: "second",
        price: usd(base!.usd),
        ...(overrides.length > 0 ? { overrides } : {}),
      },
    },
  };
}

function labReasons(baseModel: string, root: string) {
  const lab = Bun.TOML.parse(readFileSync(path.join(root, "models", `${baseModel}.toml`), "utf8")) as {
    capabilities?: { reasoning?: { supported?: boolean } };
  };
  return lab.capabilities?.reasoning?.supported === true;
}

export function buildTikiAPIModel(model: TikiAPIModel, root = ROOT): SyncedV2Model | undefined {
  const base_model = BASE_MODELS[model.id];
  if (model.kind !== "video" || base_model === undefined || model.status === "retired") return undefined;
  const cost = videoCost(model);
  if (cost === undefined) return undefined;
  // The order takes no reasoning field, so a model that reasons does so without a caller control.
  const reasons = labReasons(base_model, root);
  return {
    id: model.id,
    v2: {
      schema: 2,
      v2_only: true,
      base_model,
      ...(model.status === "preview" ? { status: "beta" } : model.status === "deprecated" ? { status: "deprecated" } : {}),
      ...(reasons ? { capabilities: { reasoning: { supported: true } } } : {}),
      api: { videos: { base_url: "https://api.tikiapi.com/v1" } },
      cost,
    },
    header:
      `# Synced from ${API_ENDPOINT} (kind video); prices are USD per second of output.\n` +
      "# API: POST https://api.tikiapi.com/v1/generations, then GET /v1/generations/{id}: https://tikiapi.com/docs\n" +
      "# Cost conditions: resolution uses the API's own values; input_video = reference videos in `videos`, whose\n" +
      "#   own seconds are not charged. Some models also cap one clip's price (`max_usd`), which is not modelled here.\n" +
      "# status beta: the catalog marks the model `preview` (new, may still change).\n" +
      (reasons ? "# Reasoning: the lab model reasons; POST /v1/generations has no reasoning field, so there is no control.\n" : ""),
  };
}

/**
 * TikiAPI's public catalog lists every model with its live prices. This sync owns the video models whose lab
 * model is in the catalog: their roster, status and per-second prices. Text, image and audio models are not
 * synced yet.
 */
export const tikiapi = {
  id: "tikiapi",
  name: "TikiAPI",
  modelsDir: "providers/tikiapi/models",
  inheritPredecessorCapabilities: false,
  authoritativeHeaders: true,
  trackMissingModels: false,
  async fetchModels() {
    const response = await fetch(API_ENDPOINT, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`TikiAPI catalog request failed: ${response.status} ${response.statusText}`);
    return response.json();
  },
  parseModels(raw) {
    return TikiAPIResponse.parse(raw).data;
  },
  sourceNotices(models) {
    const unmapped = models
      .filter((model) => model.kind === "video" && BASE_MODELS[model.id] === undefined && videoCost(model) !== undefined)
      .map((model) => model.id);
    return unmapped.length === 0 ? [] : [`TikiAPI video models without a lab model mapping: ${unmapped.join(", ")}`];
  },
  translateModel(model, context) {
    return buildTikiAPIModel(model, context.catalogRoot ?? ROOT);
  },
} satisfies SyncProvider<TikiAPIModel>;
