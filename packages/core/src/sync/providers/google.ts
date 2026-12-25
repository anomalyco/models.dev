import { z } from "zod";

import { describeModel } from "../../describe.js";
import type { ExistingModel, SyncProvider, SyncedFullModel, SyncedModel } from "../index.js";
import { factorBaseModel } from "./openrouter.js";

const API_ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/models";

const GoogleModel = z.object({
  name: z.string(),
  baseModelId: z.string().optional(),
  version: z.string().optional(),
  displayName: z.string().optional(),
  description: z.string().optional(),
  inputTokenLimit: z.number().int().nonnegative(),
  outputTokenLimit: z.number().int().nonnegative(),
  supportedGenerationMethods: z.array(z.string()).optional(),
  temperature: z.number().optional(),
  topP: z.number().optional(),
  topK: z.number().optional(),
  maxTemperature: z.number().optional(),
  thinking: z.boolean().optional(),
}).passthrough();

const GoogleResponse = z.object({
  models: z.array(GoogleModel).optional(),
  nextPageToken: z.string().optional(),
}).passthrough();

type GoogleModel = z.infer<typeof GoogleModel>;

// The generic Models API reports different token limits for these endpoints
// than Google's model-specific cards. Keep the documented limits
// through regeneration instead of reintroducing stale provider overrides.
// https://ai.google.dev/gemini-api/docs/models/gemini-3.1-flash-image
// https://ai.google.dev/gemini-api/docs/models/gemini-3.1-flash-lite-image
// https://ai.google.dev/gemini-api/docs/models/gemini-2.5-computer-use-preview-10-2025
// https://ai.google.dev/gemini-api/docs/models/gemini-3-pro-image
// https://ai.google.dev/gemini-api/docs/models/gemini-nano-banana-2.1
// https://ai.google.dev/gemini-api/docs/models/gemini-2.5-flash-image
// https://ai.google.dev/gemini-api/docs/models/lyria-3.5
// https://ai.google.dev/gemini-api/docs/models/lyria-3-clip-preview
// https://ai.google.dev/gemini-api/docs/models/lyria-3-pro-preview
// https://ai.google.dev/gemini-api/docs/models/gemini-4-argon
// https://ai.google.dev/gemini-api/docs/models/gemini-4-carbon
// https://ai.google.dev/gemini-api/docs/long-decode (Models API reports 32,768, the non-streaming single-hop cap)
const DOCUMENTED_LIMIT_OVERRIDES: Record<string, Partial<Pick<SyncedFullModel["limit"], "context" | "output">>> = {
  "gemini-2.5-computer-use-preview-10-2025": { context: 128_000, output: 64_000 },
  "gemini-2.5-flash-image": { context: 65_536 },
  "gemini-3-pro-image": { context: 65_536, output: 32_768 },
  "gemini-3.1-flash-image": { context: 131_072, output: 32_768 },
  "gemini-3.1-flash-lite-image": { context: 65_536, output: 4_096 },
  "gemini-4-argon": { output: 65_536 },
  "gemini-4-carbon": { output: 65_536 },
  "gemini-nano-banana-2.1": { context: 131_072, output: 32_768 },
  "lyria-3-clip-preview": { context: 131_072 },
  "lyria-3-pro-preview": { context: 131_072 },
  "lyria-3.5": { context: 131_072 },
};

const TrackedModelPrefixes = [
  "deep-research-",
  "gemini-",
  "gemma-",
  "imagen-",
  "lyria-",
  "nano-banana-",
  "veo-",
];

export function shouldTrackGoogleModel(id: string) {
  return TrackedModelPrefixes.some((prefix) => id.startsWith(prefix));
}

export const google = {
  id: "google",
  name: "Google",
  modelsDir: "providers/google/models",
  skipCreates: true,
  // /v1beta/models has no lifecycle fields and can retain shut-down,
  // superseded, moving-alias, and EAP model IDs.
  trackMissingModels: false,
  sourceID(model) {
    const id = model.name.replace(/^models\//, "");
    return shouldTrackGoogleModel(id) ? id : undefined;
  },
  skippedNotice(ids) {
    if (ids.length === 0) return [];
    return [
      `${ids.length} Google models returned by the API were not created because the Models API does not provide authoritative modalities, pricing, knowledge cutoff, release date, tool calling, or structured output metadata. Existing models are still updated from API-authoritative fields.`,
      `Skipped remote IDs: ${ids.map((id) => `\`${id}\``).join(", ")}`,
    ];
  },
  async fetchModels() {
    const key = process.env.GOOGLE_API_KEY
      ?? process.env.GEMINI_API_KEY
      ?? process.env.GOOGLE_GENERATIVE_AI_API_KEY;
    if (key === undefined) {
      throw new Error("Google sync requires GOOGLE_API_KEY, GEMINI_API_KEY, or GOOGLE_GENERATIVE_AI_API_KEY");
    }

    const models: GoogleModel[] = [];
    let pageToken: string | undefined;

    do {
      const url = new URL(API_ENDPOINT);
      url.searchParams.set("key", key);
      url.searchParams.set("pageSize", "1000");
      if (pageToken !== undefined) url.searchParams.set("pageToken", pageToken);

      const response = await fetch(url);
      if (!response.ok) {
        throw new Error(`Google models request failed: ${response.status} ${response.statusText}`);
      }

      const page = GoogleResponse.parse(await response.json());
      models.push(...page.models ?? []);
      pageToken = page.nextPageToken;
    } while (pageToken !== undefined);

    return { models };
  },
  parseModels(raw) {
    return GoogleResponse.parse(raw).models ?? [];
  },
  translateModel(model, context) {
    const id = model.name.replace(/^models\//, "");
    const existing = context.existing(id);
    if (existing === undefined) return undefined;

    return {
      id,
      model: buildGoogleModel(model, existing),
    };
  },
} satisfies SyncProvider<GoogleModel>;

export function buildGoogleModel(model: GoogleModel, existing: ExistingModel): SyncedModel {
  const name = existing.name;
  const description = existing.description;
  const releaseDate = existing.release_date;
  const lastUpdated = existing.last_updated;
  const attachment = existing.attachment;
  const reasoning = existing.reasoning;
  const toolCall = existing.tool_call;
  const openWeights = existing.open_weights;
  const limit = existing.limit;
  const modalities = existing.modalities;

  if (
    name === undefined
    || releaseDate === undefined
    || lastUpdated === undefined
    || attachment === undefined
    || reasoning === undefined
    || toolCall === undefined
    || openWeights === undefined
    || limit === undefined
    || modalities === undefined
  ) {
    throw new Error(`Google model ${model.name} has incomplete local TOML metadata required for sync`);
  }

  const syncedLimit = {
    input: limit.input,
    context: model.inputTokenLimit,
    output: model.outputTokenLimit,
    ...DOCUMENTED_LIMIT_OVERRIDES[model.name.replace(/^models\//, "")],
  };

  const synced: SyncedFullModel = {
    name: model.displayName ?? name,
    description: description ?? model.description ?? describeModel({
      id: model.name.replace(/^models\//, ""),
      name: model.displayName ?? name,
      family: existing.family,
      reasoning: model.thinking ?? reasoning,
      tool_call: toolCall,
      structured_output: existing.structured_output,
      open_weights: openWeights,
      limit: syncedLimit,
      modalities,
    }),
    family: existing.family,
    release_date: releaseDate,
    last_updated: lastUpdated,
    attachment,
    reasoning: model.thinking ?? reasoning,
    temperature: model.temperature !== undefined || model.maxTemperature !== undefined
      ? true
      : existing.temperature,
    reasoning_options: existing.reasoning_options,
    tool_call: toolCall,
    structured_output: existing.structured_output,
    knowledge: existing.knowledge,
    open_weights: openWeights,
    status: existing.status,
    interleaved: existing.interleaved,
    cost: existing.cost,
    limit: syncedLimit,
    modalities,
  };

  return existing.base_model === undefined
    ? synced
    : factorBaseModel(existing.base_model, synced, synced.limit, existing.base_model_omit);
}
