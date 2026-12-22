import { z } from "zod";

import type { ExistingModel, SyncedFullModel, SyncedModel, SyncProvider } from "../index.js";
import { factorBaseModel } from "./openrouter.js";

const API_ENDPOINT = "https://zro.moonmath.ai/api/cli/models/public";

const CATALOG_MODALITIES = ["text", "audio", "image", "video", "pdf"] as const;
const EFFORT_ORDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
const EFFORT_SET = new Set<string>(EFFORT_ORDER);

type Modality = (typeof CATALOG_MODALITIES)[number];

export const ZroModel = z
  .object({
    id: z.string().min(1),
    displayName: z.string().min(1),
    contextWindow: z.number().int().positive(),
    maxOutputTokens: z.number().int().positive(),
    modalities: z
      .object({
        input: z.array(z.string()),
        output: z.array(z.string()),
      })
      .passthrough(),
    reasoning: z
      .object({
        defaultLevel: z.string(),
        levels: z.array(z.object({ id: z.string() }).passthrough()),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

export const ZroResponse = z
  .object({
    version: z.number().int().positive(),
    default: z.string().optional(),
    models: z.array(ZroModel),
  })
  .passthrough();

export type ZroModel = z.infer<typeof ZroModel>;

export const zro = {
  id: "zro",
  name: "Zro",
  modelsDir: "providers/zro/models",
  skipCreates: true,
  trackMissingModels: true,
  sourceID(model) {
    // `auto` is Zro's model router, not a standalone model in the catalog.
    return model.id === "auto" ? undefined : model.id;
  },
  skippedNotice(ids) {
    if (ids.length === 0) return [];
    return [
      `${ids.length} Zro models returned by the public catalog are missing from the local catalog and require pricing/metadata.`,
      `Missing remote IDs: ${ids.map((id) => `\`${id}\``).join(", ")}`,
    ];
  },
  async fetchModels() {
    return fetchZroModels();
  },
  parseModels(raw) {
    const models = ZroResponse.parse(raw).models;
    if (models.length === 0) {
      throw new Error("Zro public catalog returned no models; refusing an empty feed as authoritative");
    }
    return models;
  },
  translateModel(model, context) {
    if (model.id === "auto") return undefined;
    const existing = context.existing(model.id);
    if (existing === undefined) return undefined;
    return {
      id: model.id,
      model: buildZroModel(model, existing),
    };
  },
} satisfies SyncProvider<ZroModel>;

export async function fetchZroModels(fetcher: typeof fetch = fetch) {
  const response = await fetcher(API_ENDPOINT);
  if (!response.ok) {
    throw new Error(`Zro models request failed: ${response.status} ${response.statusText}`);
  }
  return ZroResponse.parse(await response.json());
}

function normalizeModalities(values: string[], fallback: Modality[]): Modality[] {
  const present = new Set(values);
  const sorted = CATALOG_MODALITIES.filter((m) => present.has(m));
  return sorted.length > 0 ? sorted : fallback;
}

function zroReasoningOptions(model: ZroModel, existing: ExistingModel) {
  const levelIds = new Set(model.reasoning?.levels.map((level) => level.id) ?? []);
  const values = EFFORT_ORDER.filter((effort) => EFFORT_SET.has(effort) && levelIds.has(effort));
  if (values.length === 0) {
    return existing.reasoning ? existing.reasoning_options : undefined;
  }
  return [
    ...(existing.reasoning_options ?? []).filter((option) => option.type !== "effort"),
    { type: "effort" as const, values },
  ];
}

export function buildZroModel(model: ZroModel, existing: ExistingModel): SyncedModel {
  if (existing.cost === undefined) {
    throw new Error(`Zro model ${model.id} has incomplete local pricing required for sync`);
  }

  const { base_model: baseModel, base_model_omit: baseModelOmit, ...current } = existing;

  const input = normalizeModalities(model.modalities.input, existing.modalities?.input ?? ["text"]);
  const output = normalizeModalities(model.modalities.output, existing.modalities?.output ?? ["text"]);
  const attachment = input.some((modality) => modality !== "text");

  const reasoningOptions = zroReasoningOptions(model, existing);
  // A model can reason with no caller controls (always-on): that is reasoning with no options.
  const reasoning = model.reasoning !== undefined || existing.reasoning === true || (reasoningOptions?.length ?? 0) > 0;

  const limit = {
    ...existing.limit,
    context: model.contextWindow,
    output: model.maxOutputTokens,
  };

  const values = {
    ...current,
    attachment,
    reasoning,
    reasoning_options: reasoning ? reasoningOptions ?? [] : undefined,
    modalities: { input, output },
    limit,
  } as SyncedFullModel;

  return baseModel === undefined
    ? values
    : factorBaseModel(baseModel, values, limit, baseModelOmit);
}
