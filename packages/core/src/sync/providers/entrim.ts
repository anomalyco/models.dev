import { z } from "zod";

import type { ExistingModel, SyncedModel, SyncProvider } from "../index.js";

const API_ENDPOINT = "https://api.entrim.ai/v1/models";

// Per-token USD, usually a string. An empty or non-numeric string must fail the
// run, not be written as a free model.
const Price = z.union([
  z.number().nonnegative(),
  z.string().regex(/^\d+(?:\.\d+)?(?:e[-+]?\d+)?$/i, "entrim price is not a non-negative number"),
]);

const Pricing = z
  .object({
    prompt: Price,
    completion: Price,
    input_cache_read: Price.optional(),
  })
  .passthrough();

const LifecycleStatus = z.enum(["stable", "beta", "alpha", "deprecated"]);

export const EntrimModel = z
  .object({
    id: z.string().min(1),
    // Zero and negative values parse; updateBound treats them as missing.
    max_input_tokens: z.number().int().optional(),
    max_output_tokens: z.number().int().optional(),
    status: LifecycleStatus,
    retires_at: z.string().regex(/^\d{4}-\d{2}-\d{2}(?:$|[T ])/).nullable().optional(),
    pricing: Pricing.optional(),
  })
  .passthrough();

export const EntrimResponse = z
  .object({
    object: z.literal("list").optional(),
    data: z.array(EntrimModel),
  })
  .passthrough();

export type EntrimModel = z.infer<typeof EntrimModel>;
export type EntrimSourceModel = EntrimModel & { retired: boolean };

export const entrim = {
  id: "entrim",
  name: "Entrim",
  modelsDir: "providers/entrim/models",
  // Reasoning controls, cache kinds, capabilities, API tables and headers are
  // reviewed by hand. A created file would guess them.
  skipCreates: true,
  trackMissingModels: true,
  // The list is about ten rows, so a response cut short looks like a real one. Only
  // a row whose retires_at date has arrived (retiredIDs) removes a file.
  deleteMissing: false,
  sourceID(model) {
    return isRetired(model) ? undefined : model.id;
  },
  retiredIDs(models) {
    return models.filter((model) => isRetired(model)).map((model) => model.id);
  },
  skippedNotice(ids) {
    if (ids.length === 0) return [];
    return [
      `${ids.length} Entrim models have no local catalog file and were not created; author their capabilities and controls from live probes: ${ids.map((id) => `\`${id}\``).join(", ")}`,
    ];
  },
  missingNotice(paths) {
    if (paths.length === 0) return [];
    return [
      `${paths.length} local Entrim models are missing from the public list and were retained; a human removes retired models: ${paths.map((path) => `\`${path}\``).join(", ")}`,
    ];
  },
  async fetchModels() {
    return fetchEntrimModels();
  },
  parseModels(raw) {
    return parseEntrimModels(raw);
  },
  translateModel(model, context) {
    if (isRetired(model)) return undefined;
    const authored = context.authored(model.id);
    if (authored === undefined) return undefined;
    const existing = context.existing(model.id);
    return {
      id: model.id,
      model: buildEntrimModel(model, authored, existing),
    };
  },
} satisfies SyncProvider<EntrimSourceModel>;

export async function fetchEntrimModels(fetcher: typeof fetch = fetch) {
  const response = await fetcher(API_ENDPOINT);
  if (!response.ok) {
    throw new Error(`Entrim models request failed: ${response.status} ${response.statusText}`);
  }
  return response.json();
}

export function parseEntrimModels(raw: unknown, today = todayUTC()): EntrimSourceModel[] {
  const rows = EntrimResponse.parse(raw).data;
  if (rows.length === 0) throw new Error("Entrim model list is empty");
  const seen = new Set<string>();
  return rows.map((model) => {
    if (seen.has(model.id)) throw new Error(`Duplicate Entrim model ID: ${model.id}`);
    seen.add(model.id);
    return { ...model, retired: isEntrimModelRetired(model, today) };
  });
}

export function buildEntrimModel(
  model: EntrimModel | EntrimSourceModel,
  authored: ExistingModel,
  existing: ExistingModel | undefined = authored,
): SyncedModel {
  const cost = buildCost(model, authored.cost);
  const limit = buildLimit(model, authored, existing);
  const { cost: _cost, limit: _limit, status: _status, ...rest } = authored;
  return {
    ...rest,
    ...(cost === undefined ? {} : { cost }),
    ...(limit === undefined ? {} : { limit }),
    status: lifecycleStatus(model),
  } as SyncedModel;
}

function buildCost(model: EntrimModel, authored: ExistingModel["cost"]): ExistingModel["cost"] {
  const pricing = model.pricing;
  if (pricing === undefined) return authored;
  const cost = {
    ...(authored ?? {}),
    input: perMillion(pricing.prompt),
    output: perMillion(pricing.completion),
  };
  const cacheRead = pricing.input_cache_read === undefined ? undefined : perMillion(pricing.input_cache_read);
  if (cacheRead !== undefined && cacheRead > 0) cost.cache_read = cacheRead;
  else delete cost.cache_read;
  return cost;
}

type Limit = Partial<NonNullable<ExistingModel["limit"]>>;

function buildLimit(
  model: EntrimModel,
  authored: ExistingModel,
  existing: ExistingModel | undefined,
): Limit | undefined {
  const limit: Limit = { ...(authored.limit ?? {}) };
  updateBound("context", model.max_input_tokens);
  updateBound("output", model.max_output_tokens);
  return Object.keys(limit).length === 0 ? undefined : limit;

  function updateBound(key: "context" | "output", api: number | undefined) {
    // A non-positive limit is a bad row, not a smaller window: treat it as missing.
    if (api === undefined || api <= 0) return;
    const current = limit[key];
    if (current === api) return;
    const resolved = existing?.limit?.[key];
    // A field inherited from the lab matches the API: keep it inherited.
    if (current === undefined && resolved === api) return;
    // Entrim renders a decimal window such as 1M or 384K in binary
    // (1,048,576 / 393,216); keep the lab's decimal value.
    if (resolved !== undefined && binaryRenderingAsDecimal(api) === resolved) return;
    limit[key] = api;
  }
}

function binaryRenderingAsDecimal(value: number): number | undefined {
  if (!Number.isInteger(value) || value <= 0 || value % 1024 !== 0) return undefined;
  const kib = value / 1024;
  return kib % 1024 === 0 ? (kib / 1024) * 1_000_000 : kib * 1_000;
}

// Only `status` says what the model is now; a future `retires_at` takes effect on that date.
function lifecycleStatus(model: EntrimModel): "alpha" | "beta" | "deprecated" | undefined {
  return model.status === "stable" ? undefined : model.status;
}

function isRetired(model: EntrimModel | EntrimSourceModel, today = todayUTC()) {
  if ("retired" in model && typeof model.retired === "boolean") return model.retired;
  return isEntrimModelRetired(model, today);
}

export function isEntrimModelRetired(
  model: Pick<EntrimModel, "retires_at">,
  today = todayUTC(),
) {
  if (model.retires_at == null) return false;
  return model.retires_at.slice(0, 10) <= today;
}

function todayUTC() {
  return new Date().toISOString().slice(0, 10);
}

// Prices are per-token decimal strings; the catalog stores USD per 1M tokens.
// Six decimals match the shipped prices and keep float error out of the diff.
function perMillion(value: z.infer<typeof Price>): number {
  const number = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(number) || number < 0) throw new Error(`Invalid Entrim price: ${value}`);
  return Math.round(number * 1e12) / 1e6;
}
