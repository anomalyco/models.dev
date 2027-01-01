import { z } from "zod";

import type { ExistingModel, SyncProvider, SyncedFullModel, SyncedModel } from "../index.js";
import { mimeKind } from "../mime.js";
import { factorBaseModel } from "./openrouter.js";

const API_ENDPOINT = "https://api.fireworks.ai/v1/serverless/models";
const INVENTORY_ENDPOINT = "https://api.fireworks.ai/v1/accounts/fireworks/models";
// Fireworks announced GLM 5.2 serverless retirement for 2026-09-25, but on
// 2026-09-28 List Models still returns supportsServerless=true and no date, so
// this date marks it deprecated while it stays listed.
// https://docs.fireworks.ai/updates/changelog (2026-09-12)
const DEPRECATION_DATE_FALLBACK: Record<string, string> = {
  "accounts/fireworks/models/glm-5p2": "2026-09-25",
};
// Fireworks withdrew these deprecations on 2026-12-07 ("no longer being
// deprecated and remain available on serverless"), but on 2026-12-14 List
// Models still returns deprecationDate 2026-11-07 for both, so only that date
// is ignored; any other date still marks them deprecated.
// https://docs.fireworks.ai/updates/changelog (2026-11-25, updated 2026-12-07)
const DEPRECATION_WITHDRAWN: Record<string, string> = {
  "accounts/fireworks/models/nemotron-3-ultra-nvfp4": "2026-11-07",
  "accounts/fireworks/models/nemotron-lightning-3p5-30b-a3b": "2026-11-07",
};
// Dated cached-input promotions that GET /v1/serverless/models reports directly
// as the discounted rate without an expiry. While the UTC date is before `until`
// and the API returns `promo`, keep `standard` as the base price; the model file
// carries the dated [[cost.multipliers]] window.
// https://docs.fireworks.ai/updates/changelog (2026-12-31)
// https://docs.fireworks.ai/serverless/pricing
const PROMO_CACHE_READ: Record<string, { promo: number; standard: number; until: string }> = {
  "accounts/fireworks/routers/kimi-k3p2-flash-flex": { promo: 0, standard: 0.003, until: "2027-02-01" },
};

const FireworksPrice = z.object({
  sku: z.string().min(1),
  amount: z.string().regex(/^\d+(?:\.\d+)?$/),
  unit: z.literal("1M tokens"),
}).passthrough();

export const FireworksModel = z.object({
  id: z.string().min(1),
  object: z.literal("model"),
  serverless_mode: z.string().min(1),
  service_tier: z.string().min(1).optional(),
  usage_identifier: z.string().min(1).optional(),
  aliases: z.array(z.string().min(1)).optional(),
  pricing: z.array(FireworksPrice),
  display_name: z.string().min(1),
  description: z.string(),
  context_length: z.number().int().positive().optional(),
  use_cases: z.array(z.string()).optional(),
  input_modalities: z.array(z.string()),
  output_modalities: z.array(z.string()),
  created: z.number().int().nonnegative(),
}).passthrough();

const FireworksRouter = z.object({
  id: z.string().min(1),
  object: z.literal("model"),
  kind: z.literal("router"),
  pricing_mode: z.string().min(1),
  usage_identifier: z.string().min(1),
}).passthrough();

export const FireworksResponse = z.object({
  object: z.literal("list"),
  // FireRouter auto shares the endpoint but routes to other models and has
  // neither fixed modalities nor model-level token pricing.
  // TODO: Sync routers separately once we can represent dynamic model selection and pricing.
  data: z.array(z.union([FireworksRouter, FireworksModel]))
    .transform((rows) => rows.filter((row): row is z.infer<typeof FireworksModel> => row.kind !== "router")),
}).passthrough();

export const FireworksInventoryModel = z.object({
  name: z.string().min(1),
  kind: z.string().min(1),
  supportsServerless: z.boolean(),
  deprecationDate: z.object({
    year: z.number().int().min(1),
    month: z.number().int().min(1).max(12),
    day: z.number().int().min(1).max(31),
  }).nullish(),
}).passthrough();

export const FireworksInventoryResponse = z.object({
  models: z.array(FireworksInventoryModel),
  nextPageToken: z.string().optional(),
}).passthrough();

const FireworksSyncResponse = z.object({
  serverless: FireworksResponse,
  inventory: z.array(FireworksInventoryModel),
});

export type FireworksModel = z.infer<typeof FireworksModel>;
export type FireworksInventoryModel = z.infer<typeof FireworksInventoryModel>;
export type FireworksCatalogModel = FireworksModel & {
  catalogId: string;
  flagModes: FireworksModel[];
  // List Models reports a deprecation date for the underlying model.
  deprecated?: true;
};
export type FireworksInventoryCatalogModel = {
  catalogId: string;
  inventoryOnly: true;
  deprecated?: true;
};

export type FireworksLegacyEmbeddingModel = {
  catalogId: string;
  legacyEmbedding: true;
};

export type FireworksDocumentedModel = {
  catalogId: string;
  documented: true;
};

type FireworksSourceModel =
  | FireworksCatalogModel
  | FireworksInventoryCatalogModel
  | FireworksLegacyEmbeddingModel
  | FireworksDocumentedModel;

// Legacy BERT embedding models still serve on serverless under their Hugging
// Face IDs but are in neither source, so they're listed here to keep their files.
// https://docs.fireworks.ai/guides/querying-embeddings-models ("BERT-based models (legacy)")
const LEGACY_EMBEDDING_MODELS = [
  "BAAI/bge-small-en-v1.5",
  "thenlper/gte-base",
  "BAAI/bge-base-en-v1.5",
  "nomic-ai/nomic-embed-text-v1.5",
  "nomic-ai/nomic-embed-text-v1",
  "thenlper/gte-large",
  "WhereIsAI/UAE-Large-V1",
  "mixedbread-ai/mxbai-embed-large-v1",
];

// Routes and variants Fireworks documents and serves that neither source lists:
// GET /v1/serverless/models leaves them out, and List Models either leaves them
// out or doesn't flag them as serverless. Their files are kept as authored and
// never deleted; if a source starts listing one, the normal sync takes over.
const DOCUMENTED_MODELS = [
  // Flex mode: https://docs.fireworks.ai/serverless/serverless-modes#flex
  "accounts/fireworks/routers/deepseek-v4p1-flash-1017-flex",
  // US-only Serverless: https://docs.fireworks.ai/serverless/us-only-serverless
  "accounts/fireworks/routers/kimi-k3p1-pro-us",
  "accounts/fireworks/routers/kimi-k3-us",
  "accounts/fireworks/routers/deepseek-v4p1-flash-us",
  "accounts/fireworks/routers/deepseek-v4p1-flash-1017-us",
  "accounts/fireworks/routers/glm-5p3-us",
  "accounts/fireworks/routers/glm-5p3-flash-us",
  // Spot: https://docs.fireworks.ai/guides/spot-serverless, https://docs.fireworks.ai/serverless/pricing
  "accounts/fireworks/routers/minimax-m3p1-flash-spot",
  // Ultramarine 1 Flash and 1.5 Flash, PEFT fine-tunes List Models flags supportsServerless=false:
  // https://docs.fireworks.ai/serverless/pricing
  "accounts/fireworks/models/ultramarine-1-flash",
  "accounts/fireworks/models/ultramarine-1-flash-us",
  "accounts/fireworks/models/ultramarine-1p5-flash",
];

export const fireworksAi = {
  id: "fireworks-ai",
  name: "Fireworks AI",
  modelsDir: "providers/fireworks-ai/models",
  skipCreates: true,
  // The pricing feed supplies invocation IDs and serving modes, while List
  // Models fills inventory gaps. A model absent from both is not serverless.
  deleteMissing: true,
  sourceID(model) {
    return supportsCatalogModel(model) ? model.catalogId : undefined;
  },
  // Embedding and reranker rows are hand-authored, so one without a file is
  // reported as missing instead of silently skipped.
  missingModelID(model) {
    return isEmbeddingModel(model) && !("legacyEmbedding" in model) ? model.catalogId : undefined;
  },
  skippedNotice(ids) {
    if (ids.length === 0) return [];
    return [
      `${ids.length} Fireworks serverless text/vision IDs were not created because the sources do not yet provide enough output limits, reasoning controls, tool support, or open-weight status. Existing models are still updated from API-authoritative fields.`,
      `Skipped remote IDs: ${ids.map((id) => `\`${id}\``).join(", ")}`,
    ];
  },
  async fetchModels() {
    const key = process.env.FIREWORKS_API_KEY;
    if (key === undefined) throw new Error("Fireworks AI sync requires FIREWORKS_API_KEY");
    const [serverless, inventory] = await Promise.all([
      fetchFireworksModels(key),
      fetchFireworksInventory(key),
    ]);
    return { serverless, inventory };
  },
  parseModels(raw) {
    const parsed = FireworksSyncResponse.parse(raw);
    const merged = mergeFireworksModels(parsed.serverless.data, parsed.inventory);
    const listed = new Set(merged.map((model) => model.catalogId));
    return [
      ...merged,
      ...LEGACY_EMBEDDING_MODELS.map((catalogId): FireworksLegacyEmbeddingModel => ({ catalogId, legacyEmbedding: true })),
      ...DOCUMENTED_MODELS
        .filter((catalogId) => !listed.has(catalogId))
        .map((catalogId): FireworksDocumentedModel => ({ catalogId, documented: true })),
    ];
  },
  translateModel(model, context) {
    // Embedding models are hand-authored v2 files; keep them as written.
    if ("legacyEmbedding" in model || ("output_modalities" in model && model.output_modalities.includes("embeddings"))) {
      const v2 = context.v2?.(model.catalogId);
      return v2 === undefined ? undefined : { id: model.catalogId, v2 };
    }
    if (!supportsCatalogModel(model)) return undefined;
    const existing = context.existing(model.catalogId);
    if (existing === undefined) return undefined;
    const authored = context.authored(model.catalogId);
    if ("documented" in model) {
      // No source has data for it, so the file stays as written, API tables
      // included (the US routes point every table at us.api.fireworks.ai).
      return { id: model.catalogId, model: authored as SyncedModel };
    }
    if ("inventoryOnly" in model && authored === undefined) {
      throw new Error(`Fireworks AI model ${model.catalogId} has no local TOML to preserve`);
    }
    if ("inventoryOnly" in model) {
      // The shared runner validates translated models before writing them.
      return {
        id: model.catalogId,
        model: { ...authored, status: lifecycleStatus(model, authored!.status) } as SyncedModel,
        v2Set: { api: chatApis },
      };
    }
    const retarget = aliasRetarget(model, existing, context);
    const sourceId = retarget === undefined ? model.catalogId : model.id;
    return {
      id: model.catalogId,
      model: buildFireworksModel(
        { ...model, input_modalities: withHandAddedKinds(model.input_modalities, context.v2?.(sourceId)) },
        retarget?.existing ?? existing,
        retarget === undefined ? authored : context.authored(model.id),
      ),
      v2Set: { api: chatApis },
      notices: retarget === undefined ? undefined : [retarget.notice],
    };
  },
} satisfies SyncProvider<FireworksSourceModel>;

function isEmbeddingModel(model: FireworksSourceModel) {
  return "legacyEmbedding" in model || ("output_modalities" in model && model.output_modalities.includes("embeddings"));
}

interface TranslateContext {
  existing(id: string): ExistingModel | undefined;
  authored(id: string): ExistingModel | undefined;
}

// An alias or router follows its catalog row's model. When the row now names a
// model whose file has another base_model, the alias takes that file's facts
// (keeping its own display name) so it doesn't keep the old lab's.
function aliasRetarget(
  model: FireworksCatalogModel,
  existing: ExistingModel,
  context: TranslateContext,
): { existing: ExistingModel; notice: string } | undefined {
  if (model.catalogId === model.id || existing.base_model === undefined) return undefined;
  const target = context.existing(model.id);
  if (target?.base_model === undefined || target.base_model === existing.base_model) return undefined;
  const name = context.authored(model.catalogId)?.name;
  return {
    existing: {
      ...target,
      ...(name === undefined ? {} : { name }),
      provider: existing.provider,
      experimental: existing.experimental,
    } satisfies ExistingModel,
    notice: `Fireworks AI \`${model.catalogId}\` now serves \`${model.id}\`, so its base_model moved from \`${existing.base_model}\` to \`${target.base_model}\`. Check its header comments and v2-only flags (system_updates, tools.updates), which the sync keeps.`,
  };
}

// Serverless text models are also served on the Responses API (POST /inference/v1/responses)
// and the Anthropic Messages API (POST /inference/v1/messages), under the same model IDs:
// https://docs.fireworks.ai/guides/response-api
// https://docs.fireworks.ai/api-reference/anthropic-messages
const EXTRA_APIS = {
  responses: { sdk: { aisdk: "@ai-sdk/openai", opencodeai: "@opencode/ai/providers/openai-compatible/responses" } },
  messages: { sdk: { aisdk: "@ai-sdk/anthropic", opencodeai: "@opencode/ai/providers/anthropic-compatible" } },
};

// A model's APIs: its own first table (what v1 reads; an empty table takes the
// provider's Chat Completions API), then Responses and Messages. Decision
// models such as Rune only serve System One; Responses and Messages return
// 400 "This model only serves /v1/systemone" for them.
export function chatApis(current: unknown): Record<string, unknown> {
  const { responses, messages, ...own } =
    current !== null && typeof current === "object" && !Array.isArray(current)
      ? current as Record<string, unknown>
      : {};
  if ("systemone" in own) return own;
  // Other fields on an existing table, such as the US routes' base_url, stay.
  return {
    ...(Object.keys(own).length > 0 ? own : { "chat-completions": {} }),
    responses: { ...asTable(responses), ...structuredClone(EXTRA_APIS.responses) },
    messages: { ...asTable(messages), ...structuredClone(EXTRA_APIS.messages) },
  };
}

function asTable(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export async function fetchFireworksModels(
  key: string,
  fetcher: typeof fetch = fetch,
) {
  const response = await fetcher(API_ENDPOINT, {
    headers: { Authorization: `Bearer ${key}` },
  });
  if (!response.ok) {
    throw new Error(`Fireworks AI models request failed: ${response.status} ${response.statusText}`);
  }
  return FireworksResponse.parse(await response.json());
}

export async function fetchFireworksInventory(
  key: string,
  fetcher: typeof fetch = fetch,
  pageToken?: string,
): Promise<FireworksInventoryModel[]> {
  const url = new URL(INVENTORY_ENDPOINT);
  url.searchParams.set("filter", "supports_serverless=true");
  url.searchParams.set("pageSize", "200");
  if (pageToken !== undefined) url.searchParams.set("pageToken", pageToken);
  const response = await fetcher(url, {
    headers: { Authorization: `Bearer ${key}` },
  });
  if (!response.ok) {
    throw new Error(`Fireworks AI inventory request failed: ${response.status} ${response.statusText}`);
  }
  const page = FireworksInventoryResponse.parse(await response.json());
  if (page.nextPageToken === undefined || page.nextPageToken.length === 0) return page.models;
  return [...page.models, ...await fetchFireworksInventory(key, fetcher, page.nextPageToken)];
}

export function mergeFireworksModels(
  serverless: FireworksModel[],
  inventory: FireworksInventoryModel[],
): Array<FireworksCatalogModel | FireworksInventoryCatalogModel> {
  if (serverless.length === 0 || inventory.length === 0) {
    throw new Error("Fireworks AI returned an empty serverless source; refusing destructive sync");
  }
  // A model with a deprecation date stays deprecated, even past that date, for
  // as long as List Models still flags it as serverless; it is removed only
  // once Fireworks stops listing it.
  const available = inventory.filter((model) => model.supportsServerless);
  const deprecated = new Set(
    available
      .filter((model) =>
        (model.deprecationDate != null && DEPRECATION_WITHDRAWN[model.name] !== isoDate(model.deprecationDate)) ||
        DEPRECATION_DATE_FALLBACK[model.name] !== undefined
      )
      .map((model) => model.name),
  );
  // Pricing rows can outlive serverless deployments. Only expand modes and
  // aliases for models that the availability inventory still lists.
  const availableIds = new Set(available.map((model) => model.name));
  const expanded = expandFireworksModels(serverless.filter((model) => availableIds.has(model.id)))
    .map((model) => deprecated.has(model.id) ? { ...model, deprecated: true as const } : model);
  const ids = new Set(expanded.map((model) => model.catalogId));
  const inventoryOnly = available.filter((model) => model.kind === "HF_BASE_MODEL" && !ids.has(model.name));
  if (!expanded.some(supportsCatalogModel) && inventoryOnly.length === 0) {
    throw new Error("Fireworks AI returned an empty active serverless inventory; refusing destructive sync");
  }
  return [
    ...expanded,
    ...inventoryOnly
      .map((model): FireworksInventoryCatalogModel => ({
        catalogId: model.name,
        inventoryOnly: true,
        ...(deprecated.has(model.name) ? { deprecated: true as const } : {}),
      })),
  ];
}

export function expandFireworksModels(models: FireworksModel[]): FireworksCatalogModel[] {
  const expanded = new Map<string, FireworksCatalogModel>();
  const grouped = Map.groupBy(models, (model) => model.id);
  for (const rows of grouped.values()) {
    const defaultRow = rows.find((model) =>
      model.usage_identifier === undefined && model.service_tier === undefined
    );
    // A row with its own usage identifier is selected by that ID, even when
    // Fireworks also reports a service tier for it (Spot on some models).
    const flagModes = rows.filter((model) =>
      model.service_tier !== undefined && model.usage_identifier === undefined
    );

    // A default row owns the base model ID and exposes flag-based paths such as
    // Priority as experimental modes. A priority-only model still needs to be
    // discoverable, so its service-tier recipe becomes the base invocation.
    const baseRow = defaultRow ?? flagModes[0];
    if (baseRow !== undefined) add(baseRow.id, baseRow, defaultRow === undefined ? [] : flagModes);

    // A routed ID (US-only) can list a standard row and a Priority row under
    // the same usage identifier: the standard row owns the ID and Priority
    // becomes its flag mode, as on the base model.
    for (const model of rows) {
      if (model.usage_identifier !== undefined) {
        const routed = rows.filter((row) => row.usage_identifier === model.usage_identifier);
        const routeDefault = routed.find((row) => row.service_tier === undefined);
        add(
          model.usage_identifier,
          routeDefault ?? model,
          routeDefault === undefined ? [] : routed.filter((row) => row.service_tier !== undefined),
        );
      }
      for (const alias of model.aliases ?? []) {
        add(alias, model, model === defaultRow ? flagModes : []);
      }
    }
  }
  return [...expanded.values()];

  function add(catalogId: string, model: FireworksModel, flagModes: FireworksModel[]) {
    if (!expanded.has(catalogId)) expanded.set(catalogId, { ...model, catalogId, flagModes });
  }
}

function isoDate(date: { year: number; month: number; day: number }) {
  return [date.year, date.month, date.day].map((part, index) => String(part).padStart(index === 0 ? 4 : 2, "0")).join("-");
}

// A deprecation date in List Models marks the model deprecated until it is
// removed; a model whose date was withdrawn is no longer deprecated.
function lifecycleStatus(model: FireworksCatalogModel | FireworksInventoryCatalogModel, status: ExistingModel["status"]): ExistingModel["status"] {
  if (model.deprecated === true) return "deprecated";
  return status === "deprecated" ? undefined : status;
}

function supportsCatalogModel(model: FireworksSourceModel) {
  if ("legacyEmbedding" in model) return false;
  if ("documented" in model) return true;
  return "inventoryOnly" in model || model.output_modalities.includes("text");
}

type Modality = SyncedFullModel["modalities"]["input"][number];

const MODALITIES = new Set<Modality>(["text", "audio", "image", "video", "pdf"]);

function catalogModalities(values: string[], fallback: Modality[]): Modality[] {
  const modalities = values.filter((value): value is Modality => MODALITIES.has(value as Modality));
  return modalities.length === 0 ? fallback : modalities;
}

// GET /v1/serverless/models under-lists some inputs (GLM 5.3 Flash and MiniMax
// M3.1 Flash list text and image while Fireworks docs and live MP4 probes show
// video works; MiniMax M3 lists text only while docs and live probes show image
// and video work), so a kind a file adds by hand is kept. The catalog's kinds
// are always written.
export function withHandAddedKinds(listed: string[], current: Record<string, unknown> | undefined) {
  const input = (current?.modalities as { input?: unknown } | undefined)?.input;
  if (!Array.isArray(input)) return listed;
  const kinds = new Set(listed.map((value) => value.toLowerCase()));
  const added = input
    .filter((value): value is string => typeof value === "string")
    .map(mimeKind)
    .filter((kind) => !kinds.has(kind));
  return [...listed, ...new Set(added)];
}

function pricing(
  model: Pick<FireworksModel, "id" | "pricing" | "serverless_mode">,
  existing?: NonNullable<SyncedFullModel["cost"]>,
  catalogId?: string,
  today = new Date().toISOString().slice(0, 10),
): NonNullable<SyncedFullModel["cost"]> {
  const bySku = new Map(model.pricing.map((price) => [price.sku, Number(price.amount)]));
  const input = bySku.get("LLM input tokens (uncached)") ?? existing?.input;
  const output = bySku.get("LLM output tokens") ?? existing?.output;
  if (input === undefined || output === undefined) {
    throw new Error(
      `Fireworks AI model ${model.id} ${model.serverless_mode} mode has incomplete token pricing`,
    );
  }
  const rawCacheRead = bySku.get("LLM input tokens (cached)");
  const promo = catalogId === undefined ? undefined : PROMO_CACHE_READ[catalogId];
  const cacheRead = promo !== undefined && today < promo.until && rawCacheRead === promo.promo
    ? promo.standard
    : rawCacheRead;
  return {
    ...existing,
    input,
    cache_read: cacheRead ?? existing?.cache_read,
    output,
  };
}

function provider(
  model: FireworksCatalogModel,
  existing: ExistingModel["provider"],
): ExistingModel["provider"] {
  if (model.service_tier !== undefined && model.catalogId !== model.usage_identifier) {
    return {
      ...existing,
      body: {
        ...existing?.body,
        service_tier: model.service_tier,
      },
    };
  }
  if (existing === undefined) return undefined;

  const body = { ...existing.body };
  delete body.service_tier;
  const result = { ...existing };
  if (Object.keys(body).length === 0) delete result.body;
  else result.body = body;
  return Object.keys(result).length === 0 ? undefined : result;
}

function experimental(
  model: FireworksCatalogModel,
  cost: NonNullable<SyncedFullModel["cost"]>,
  existing: ExistingModel["experimental"],
): ExistingModel["experimental"] {
  const modes = { ...existing?.modes };
  // Priority is currently the only Fireworks flag-based serverless mode. A
  // Priority row in the endpoint sets the mode and its price. Without one, an
  // authored mode is kept: the pricing page is the source of truth for Priority
  // availability, and it lists Priority for some models the endpoint doesn't.
  // https://docs.fireworks.ai/serverless/pricing
  for (const mode of model.flagModes) {
    modes[mode.serverless_mode] = {
      cost: pricing(mode, cost),
      provider: { body: { service_tier: mode.service_tier! } },
    };
  }
  if (Object.keys(modes).length === 0) return undefined;
  return {
    ...existing,
    modes,
  };
}

export function buildFireworksModel(
  model: FireworksCatalogModel,
  existing: ExistingModel,
  authored?: ExistingModel,
  today = new Date().toISOString().slice(0, 10),
): SyncedModel {
  const name = existing.name;
  const description = existing.description;
  const releaseDate = existing.release_date;
  const lastUpdated = existing.last_updated;
  const reasoning = existing.reasoning;
  const toolCall = existing.tool_call;
  const openWeights = existing.open_weights;
  const limit = existing.limit;
  const modalities = existing.modalities;
  const cost = existing.cost;

  if (
    name === undefined
    || description === undefined
    || releaseDate === undefined
    || lastUpdated === undefined
    || reasoning === undefined
    || toolCall === undefined
    || openWeights === undefined
    || limit === undefined
    || limit.context === undefined
    || limit.output === undefined
    || modalities === undefined
  ) {
    throw new Error(`Fireworks AI model ${model.catalogId} has incomplete local TOML metadata required for sync`);
  }

  const modelCost = pricing(model, cost, model.catalogId, today);
  const input = catalogModalities(model.input_modalities, modalities.input);
  const outputModalities = catalogModalities(model.output_modalities, modalities.output);
  // Fireworks reports the advertised context window, while some deployments
  // reserve a few prompt tokens. Preserve a smaller verified local cap, but
  // immediately follow any lower ceiling reported by the API.
  const context = model.context_length === undefined
    ? limit.context
    : Math.min(limit.context, model.context_length);
  const output = Math.min(limit.output, context);
  const values = {
    name,
    description,
    family: existing.family,
    release_date: releaseDate,
    last_updated: lastUpdated,
    attachment: input.some((modality) => modality !== "text"),
    reasoning,
    reasoning_options: existing.reasoning_options,
    temperature: existing.temperature,
    tool_call: toolCall,
    structured_output: existing.structured_output,
    knowledge: existing.knowledge,
    open_weights: openWeights,
    status: lifecycleStatus(model, existing.status),
    interleaved: existing.interleaved,
    cost: modelCost,
    limit: {
      context,
      input: limit.input,
      output,
    },
    modalities: {
      input,
      output: outputModalities,
    },
    provider: provider(model, existing.provider),
    experimental: experimental(model, modelCost, existing.experimental),
  } satisfies SyncedFullModel;

  if (existing.base_model === undefined) return values;
  // Model facts belong to the lab file; a base_model file only carries host fields.
  const { family: _family, release_date: _release, last_updated: _updated, knowledge: _knowledge, open_weights: _open, ...host } = values;
  const factored = factorBaseModel(existing.base_model, host, values.limit, existing.base_model_omit);
  // A file that lists its own inputs keeps them even when its kinds match the lab's:
  // the lab's exact list can name formats Fireworks rejects or hasn't documented,
  // so dropping the table would widen the inputs.
  if (authored?.modalities !== undefined && factored.modalities === undefined) {
    return { ...factored, modalities: { input, output: outputModalities } };
  }
  return factored;
}
