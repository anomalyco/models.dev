import { z } from "zod";

import { roundPrice } from "../../translate.js";
import type { ExistingModel, SyncedFullModel, SyncedModel, SyncProvider } from "../index.js";
import { factorBaseModel, modelMetadata } from "./openrouter.js";

// OpenKodo's public catalog (no key). `/v1/models` needs an API key; this endpoint is the
// catalog the website renders, with one row per served ID.
const API_ENDPOINT = "https://api.openkodo.dev/api/public/models";

// A fetch that hangs must not stall the sync.
const FETCH_TIMEOUT_MS = 30_000;

// A response with fewer usable rows than this is a bad fetch (an empty or truncated list),
// not a catalog that shrank overnight. Failing before writes keeps a glitch from deleting files.
const MIN_CATALOG_ROWS = 10;

// Deleting more than a third of the local files, or leaving fewer than this many, means the
// source was truncated or filtered: the run fails instead of mass-deleting.
const MIN_LOCAL_FILES = 5;

// The runner resolves `modelsDir` from the working directory (the repo root); the glob needs the
// same base, so the two stay in step without depending on where this file lives.
const MODELS_DIR = "providers/openkodo/models";

// The catalog's `provider` slug is not always the metadata lab directory: GLM is `glm` upstream
// and `zhipuai` in models/. A slug with no lab (an unlabelled `other` row) addresses no file.
const PROVIDER_LABS: Record<string, string> = {
  anthropic: "anthropic",
  deepseek: "deepseek",
  glm: "zhipuai",
  minimax: "minimax",
  openai: "openai",
  tencent: "tencent",
};

// Prices are micros (1e-6 USD) per 1M tokens; the catalog also uses 0 to mean "no published
// rate" for the peak and high-context columns.
const Micros = z.number().nonnegative();

export const OpenKodoModel = z.object({
  code: z.string().min(1),
  provider: z.string().min(1),
  // "chat" or "video" today. Kept as a string so a new kind lists rather than fails the run.
  kind: z.string().min(1),
  is_active: z.boolean().optional(),
  // Rows outside the public plans (a video model OpenKodo tags `chat`).
  wallet_only: z.boolean().optional(),
  context_window: z.number().int().nonnegative(),
  max_output: z.number().int().nonnegative(),
  input_price_micros_per_mtok: Micros,
  output_price_micros_per_mtok: Micros,
  cached_input_price_micros_per_mtok: Micros.optional(),
  cache_write_price_micros_per_mtok: Micros.optional(),
  // The long-context band: the price above `high_rate_threshold_tokens`. The threshold is 0
  // when the model has no band, and the high prices are then 0 too.
  high_rate_threshold_tokens: Micros.optional(),
  high_input_price_micros_per_mtok: Micros.optional(),
  high_output_price_micros_per_mtok: Micros.optional(),
  high_cached_input_price_micros_per_mtok: Micros.optional(),
  high_cache_write_price_micros_per_mtok: Micros.optional(),
  // The off-peak (standard) rate. DeepSeek's primary columns are the 2x peak rate; the catalog
  // states 0 for every model without off-peak pricing.
  offpeak_input_price_micros_per_mtok: Micros.optional(),
  offpeak_output_price_micros_per_mtok: Micros.optional(),
  offpeak_cached_input_price_micros_per_mtok: Micros.optional(),
}).passthrough();

export const OpenKodoResponse = z.object({
  models: z.array(OpenKodoModel),
}).passthrough();

export type OpenKodoModel = z.infer<typeof OpenKodoModel>;

export const openkodo = {
  id: "openkodo",
  name: "OpenKodo",
  modelsDir: MODELS_DIR,
  // A new ID needs a lab mapping, reasoning controls and API tables the catalog doesn't state,
  // so it opens a deduped missing-model issue instead of an incomplete file.
  skipCreates: true,
  trackMissingModels: true,
  // Files whose row disappears are removed through `retiredIDs`, which fails closed on a
  // truncated or filtered catalog. Rows the module merely skips keep their files.
  deleteMissing: false,
  retiredIDs(models) {
    return retiredModelIDs(models);
  },
  sourceID(model) {
    // The local path ID, so a missing-model issue names the file it expects
    // (`anthropic/claude-sonnet-5-5`, not the bare catalog code). Rows that address no local
    // path (video, inactive, wallet-only, unmapped provider, unknown kind) are silent.
    return localModelID(model);
  },
  skippedNotice(ids) {
    if (ids.length === 0) return [];
    return [
      `${ids.length} OpenKodo models have no local file; new models are not created automatically because their lab mapping, reasoning controls and API tables are hand-authored.`,
      `Skipped remote IDs: ${ids.map((id) => `\`${catalogID(id)}\``).join(", ")}`,
    ];
  },
  missingNotice(paths) {
    if (paths.length === 0) return [];
    const ids = paths.map(catalogID);
    return [
      `${ids.length} OpenKodo model files were retained (skipped row, translate failure or unlisted).`,
      `Retained IDs: ${ids.map((id) => `\`${id}\``).join(", ")}`,
    ];
  },
  async fetchModels() {
    return fetchOpenKodoModels();
  },
  parseModels(raw) {
    const models = OpenKodoResponse.parse(raw).models;
    // Only rows that resolve to a file count: video and wallet-only rows pad the list without
    // saying anything about the chat catalog.
    const usable = models.filter((model) => catalogCode(model) !== undefined).length;
    if (usable < MIN_CATALOG_ROWS) {
      throw new Error(`OpenKodo catalog returned ${usable} usable models; expected at least ${MIN_CATALOG_ROWS}`);
    }
    return models;
  },
  translateModel(model, context) {
    const id = localModelID(model);
    if (id === undefined) return undefined;
    // No file yet: skipCreates keeps it out of the desired set, and `sourceID` supplies the
    // local path ID the runner uses for the missing-model issue.
    const existing = context.existing(id);
    if (existing === undefined) return undefined;
    const { model: synced, notices } = buildOpenKodoModel(model, existing, id);
    return { id, model: synced, ...(notices.length > 0 ? { notices } : {}) };
  },
} satisfies SyncProvider<OpenKodoModel>;

export async function fetchOpenKodoModels(fetcher: typeof fetch = fetch) {
  const response = await fetcher(API_ENDPOINT, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!response.ok) {
    throw new Error(`OpenKodo models request failed: ${response.status} ${response.statusText}`);
  }
  return OpenKodoResponse.parse(await response.json());
}

// A `Bun.Glob` result, or any relative path, as a catalog ID: forward slashes, no extension.
// The glob keeps the host separator (backslashes on Windows), while catalog and local IDs use `/`.
export function catalogID(file: string) {
  return file.replaceAll("\\", "/").replace(/\.toml$/u, "");
}

// Local model files as catalog IDs (`openai/gpt-6.2-sol`). `modelsDir` is repo-relative, so the
// scan resolves from the working directory (the repo root), like the runner does.
export function localModelIDs() {
  return [...new Bun.Glob("**/*.toml").scanSync({ cwd: MODELS_DIR, dot: true })]
    .map(catalogID)
    .sort();
}

// Every row that names a local path, skipped or not: a video, inactive or wallet-only row still
// protects the file it names from removal. A row with no lab mapping also addresses its raw
// `<provider>/<code>` path, so a file under a non-lab directory is never retired under a live
// code. IDs compare case-insensitively, as the runner does for path collisions.
function addressedModelIDs(models: OpenKodoModel[]) {
  const ids = models.flatMap((model) => {
    const lab = PROVIDER_LABS[model.provider];
    return lab === undefined
      ? [`${model.provider}/${model.code}`]
      : [`${lab}/${model.code}`];
  });
  return new Set(ids.map((id) => id.toLowerCase()));
}

// Files whose row is absent from the catalog entirely. The run fails instead of mass-deleting
// when the local scan is below the file floor, the catalog lists fewer rows than the provider has
// files, would retire more than a third of them, or would leave fewer than MIN_LOCAL_FILES.
// `local` is injectable so tests do not depend on the checked-in files.
export function retiredModelIDs(models: OpenKodoModel[], local = localModelIDs()) {
  const addressed = addressedModelIDs(models);
  const retired = local.filter((id) => !addressed.has(id.toLowerCase()));
  // A scan below the floor means the run happened outside the repo root and compared a catalog
  // against an empty or partial tree: fail instead of silently protecting nothing.
  if (local.length < MIN_LOCAL_FILES) {
    throw new Error(
      `OpenKodo local scan found ${local.length} model files; expected at least ${MIN_LOCAL_FILES} (run from the repo root)`,
    );
  }
  if (retired.length === 0) return [];
  const usable = models.filter((model) => catalogCode(model) !== undefined).length;
  if (usable < local.length) {
    throw new Error(
      `OpenKodo catalog lists ${usable} usable models for ${local.length} local files; refusing to retire anything against a truncated or paginated catalog`,
    );
  }
  if (retired.length * 3 > local.length) {
    throw new Error(
      `OpenKodo catalog retires ${retired.length} of ${local.length} local models; refusing to delete more than a third`,
    );
  }
  if (local.length - retired.length < MIN_LOCAL_FILES) {
    throw new Error(
      `OpenKodo catalog retires ${retired.length} of ${local.length} local models, leaving fewer than ${MIN_LOCAL_FILES}; refusing to run`,
    );
  }
  return retired;
}

// The local file's ID: the lab directory plus the catalog code.
function localModelID(model: OpenKodoModel) {
  const code = catalogCode(model);
  const lab = PROVIDER_LABS[model.provider];
  return code === undefined || lab === undefined ? undefined : `${lab}/${code}`;
}

// The catalog code of a row this sync may drive. Video rows carry their own price units,
// inactive rows are not served, wallet-only rows sit outside the public plans (a video model
// OpenKodo tags `chat`), and a provider with no lab directory has no file to update.
function catalogCode(model: OpenKodoModel) {
  if (model.kind !== "chat" || model.is_active === false || model.wallet_only === true) return undefined;
  return PROVIDER_LABS[model.provider] === undefined ? undefined : model.code;
}

// OpenKodo states prices and limits; reasoning controls, structured output, API tables, the
// display name and every other lab fact stay as authored. The file's `base_model` and
// `base_model_omit` are kept and the synced fields are re-factored against the lab.
export function buildOpenKodoModel(
  model: OpenKodoModel,
  existing: ExistingModel,
  id: string,
): { model: SyncedModel; notices: string[] } {
  const notices: string[] = [];
  const { base_model: baseModel, base_model_omit: baseModelOmit, ...current } = existing;

  // Limits are capped by the lab, not by the file: the catalog may list more context than the
  // model has, the lab's output cap still applies, and an authored cap can be stale (a host that
  // now serves a larger window). Both are recomputed every run and reported when clamped.
  const lab = baseModel === undefined ? undefined : modelMetadata(baseModel);
  const labLimit = lab?.limit as { context?: unknown; output?: unknown } | undefined;
  const labContext = typeof labLimit?.context === "number" && labLimit.context > 0 ? labLimit.context : undefined;
  const labOutput = typeof labLimit?.output === "number" && labLimit.output > 0 ? labLimit.output : undefined;
  const context = Math.min(model.context_window, labContext ?? Number.POSITIVE_INFINITY);
  // A clamp that lands on the limit the file already publishes changes nothing, so it is not
  // reported as a change. `existing` is the resolved model, so a stated limit (its own, or one
  // inherited from `base_model`) is what gets compared; only a missing one falls back to the lab.
  const contextUnchanged = existing.limit?.context === undefined
    ? context === labContext
    : existing.limit.context === context;
  if (context < model.context_window && !contextUnchanged) {
    notices.push(`OpenKodo ${id}: context capped at ${context} (catalog lists ${model.context_window}).`);
  }
  // The output cap the lab enforces, before the context can bind below it.
  const labBoundedOutput = Math.min(model.max_output, labOutput ?? Number.POSITIVE_INFINITY);
  let output = Math.min(labBoundedOutput, context);
  const outputUnchanged = existing.limit?.output === undefined
    ? output === labOutput
    : existing.limit.output === output;
  // One notice covers both clamps: the lab's own output cap and the context that can bind below
  // it. The final value is what gets published, so a notice never quotes a number the file
  // doesn't carry.
  if (output < model.max_output && !outputUnchanged) {
    const why = output < labBoundedOutput ? " by the context" : "";
    notices.push(`OpenKodo ${id}: output capped at ${output}${why} (catalog lists ${model.max_output}).`);
  }
  const limit = { ...existing.limit, context, output };

  const cacheReadMicros = basePrice(
    model.cached_input_price_micros_per_mtok ?? 0,
    model.offpeak_cached_input_price_micros_per_mtok,
  );
  const cacheWriteMicros = model.cache_write_price_micros_per_mtok ?? 0;
  const outputPrice = usd(basePrice(model.output_price_micros_per_mtok, model.offpeak_output_price_micros_per_mtok));
  const tier = longContextTier(model);
  const cost = {
    ...existing.cost,
    input: usd(basePrice(model.input_price_micros_per_mtok, model.offpeak_input_price_micros_per_mtok)),
    output: outputPrice,
    // The catalog's 0 means "not priced", not "free": a price it doesn't publish keeps the
    // authored value, as the cache-write one does.
    ...(cacheReadMicros > 0 ? { cache_read: usd(cacheReadMicros) } : {}),
    ...(cacheWriteMicros > 0 ? { cache_write: usd(cacheWriteMicros) } : {}),
    // Reasoning tokens bill at the output rate on this host, so a file that publishes a v1
    // reasoning price keeps it in step with the output price. A file without one stays without.
    ...(existing.cost?.reasoning === undefined ? {} : { reasoning: outputPrice }),
    // Owned like the base prices: a model that loses its band loses the tier too. A context
    // override the catalog doesn't publish is dropped by the runner.
    tiers: tier === undefined ? undefined : [tier],
  };
  const values = { ...current, cost, limit } as SyncedFullModel;

  return {
    model: baseModel === undefined ? values : factorBaseModel(baseModel, values, limit, baseModelOmit),
    notices,
  };
}

// The catalog's primary input/output columns are the peak rate where it has one; the standard
// rate is the off-peak column. The file keeps the standard price and its peak multiplier.
function basePrice(primary: number, offpeak: number | undefined) {
  return offpeak !== undefined && offpeak > 0 ? offpeak : primary;
}

// USD per 1M tokens from the catalog's micros per 1M tokens, rounded like the writer's prices.
function usd(micros: number) {
  return roundPrice(micros / 1_000_000);
}

// The high-context band as v1's `cost.tiers`, which the runner writes as a
// `{ context: { gt } }` price override. No threshold or no high price means no band.
function longContextTier(model: OpenKodoModel) {
  const size = model.high_rate_threshold_tokens ?? 0;
  const input = model.high_input_price_micros_per_mtok ?? 0;
  const output = model.high_output_price_micros_per_mtok ?? 0;
  if (size <= 0 || (input <= 0 && output <= 0)) return undefined;
  const cacheRead = model.high_cached_input_price_micros_per_mtok ?? 0;
  const cacheWrite = model.high_cache_write_price_micros_per_mtok ?? 0;
  return {
    tier: { type: "context" as const, size },
    input: usd(input),
    output: usd(output),
    ...(cacheRead > 0 ? { cache_read: usd(cacheRead) } : {}),
    ...(cacheWrite > 0 ? { cache_write: usd(cacheWrite) } : {}),
  };
}
