import { z } from "zod";

import type { ExistingModel, SyncProvider, SyncedModel } from "../index.js";
import { modelMetadata } from "./openrouter.js";

// Public catalog, no key: https://wormgpt.app/api-pricing.json
// It is the same table the human page (https://wormgpt.app/api-pricing) renders, and it owns exactly the fields these
// files hand-carry: retail token prices, context/output caps and the reasoning effort ladder per line.
const API_ENDPOINT = process.env.WORMGPT_PRICING_URL ?? "https://wormgpt.app/api-pricing.json";

// `null` marks a line that is not priced per token (image-credit metering).
const TokenPrice = z.number().nonnegative().nullable();

// A `reasoning_options` effort list must use the schema enum; anything else is dropped rather than written.
// `auto` is the gateway's own default and is not an effort level, so it never becomes a value here.
type EffortValue = "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "default";
const EFFORT_VALUES: EffortValue[] = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "default"];
const ReasoningDefault = z.enum(EFFORT_VALUES);

export const WormGPTModel = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1),
    input: TokenPrice,
    output: TokenPrice,
    context: z.number().int().nonnegative(),
    max_output: z.number().int().nonnegative(),
    reasoning_effort: z.array(z.string().min(1)).nullable().optional(),
    reasoning_default: z.string().min(1).nullable().optional(),
    thinking_toggle: z.boolean().optional(),
  })
  .passthrough();

export const WormGPTPricing = z
  .object({
    schema: z.literal("wormgpt.api-pricing/1"),
    currency: z.literal("USD"),
    unit: z.literal("per_1m_tokens"),
    models: z.array(WormGPTModel),
  })
  .passthrough()
  .refine((raw) => new Set(raw.models.map((model) => model.id)).size === raw.models.length, {
    message: "duplicate model IDs",
  });

export type WormGPTModel = z.infer<typeof WormGPTModel>;

// Reasoning travels through the runner's v1 contract (`reasoning_options`), not through `capabilities`: the authored
// model handed to a translate function is v1-shaped and has no `capabilities` key. An effort list that already carries
// `none` needs no separate toggle (AGENTS.md → Reasoning controls).
export function reasoningOptions(
  model: WormGPTModel,
  authored: NonNullable<ExistingModel["reasoning_options"]>,
): NonNullable<ExistingModel["reasoning_options"]> {
  const effort = (model.reasoning_effort ?? [])
    .filter((value): value is EffortValue => (EFFORT_VALUES as string[]).includes(value))
    .sort((a, b) => EFFORT_VALUES.indexOf(a) - EFFORT_VALUES.indexOf(b));
  const authoredToggle = authored.filter((option) => option.type === "toggle");
  const authoredEffort = authored.filter((option) => option.type === "effort");
  const authoredBudget = authored.filter((option) => option.type === "budget_tokens");

  // A row that switches the toggle off and publishes no ladder states that the line has no caller control: the
  // authored controls are cleared rather than kept as controls the host no longer documents. A budget the file already
  // carries is the only thing left that the row does not contradict.
  if (model.thinking_toggle === false && effort.length === 0) {
    return authoredEffort.length === 0 ? authoredBudget : [];
  }

  const options: NonNullable<ExistingModel["reasoning_options"]> = [];
  // Only an explicit `false` removes the toggle; a row that omits the field says nothing about it.
  if (model.thinking_toggle === true || (model.thinking_toggle === undefined && authoredToggle.length > 0)) {
    options.push({ type: "toggle" });
  }
  if (effort.length > 0) options.push({ type: "effort", values: effort });
  // The catalog enumerates a ladder for some lines only. A row that publishes none, or publishes values the schema
  // can't carry, says nothing about the wire, so the file's own ladder is kept instead of being cleared.
  else if (authoredEffort.length > 0) options.push(...authoredEffort);
  else options.push(...authoredBudget);
  if (options.some((option) => option.type === "effort" && option.values.includes("none"))) {
    return options.filter((option) => option.type !== "toggle");
  }
  return options;
}

// The catalog's `reasoning_default` is v2-only, so it is written through `v2Set` rather than the v1 contract.
function defaultEffort(model: WormGPTModel): EffortValue | undefined {
  const parsed = ReasoningDefault.safeParse(model.reasoning_default);
  return parsed.success ? parsed.data : undefined;
}

// Prices are already USD per 1M tokens, so they are copied as-is. The effort ladder and the thinking toggle are synced
// because the catalog publishes them. Each provider file is a `base_model` override over `models/wormgpt/*`, which holds
// the provider-agnostic facts (name, description, modalities, limits, API surface): a value equal to the catalog entry's
// is inherited rather than restated (AGENTS.md → Override-only provider files), and a host-facing name published in the
// catalog entry can't be clobbered by a sync run.
export function buildWormGPTModel(
  model: WormGPTModel,
  authored: ExistingModel,
  base: ExistingModel | undefined,
): SyncedModel {
  const next: Record<string, unknown> = { ...authored };

  if (model.input !== null && model.output !== null) {
    next.cost = { ...authored.cost, input: model.input, output: model.output };
  } else {
    // A per-credit line publishes no token price; keeping a 0.00 pair would publish it as free.
    delete next.cost;
  }

  // A limit equal to the catalog entry's is inherited, not restated; only real deltas are written.
  const baseLimit = base?.limit as { context?: number; output?: number } | undefined;
  const writeContext = authored.limit?.context !== undefined || baseLimit?.context !== model.context;
  const writeOutput = authored.limit?.output !== undefined || baseLimit?.output !== model.max_output;
  if (writeContext || writeOutput) {
    next.limit = {
      ...authored.limit,
      ...(writeContext ? { context: model.context } : {}),
      ...(writeOutput ? { output: model.max_output } : {}),
    };
  }

  // Written even when empty: a row that says the line has no caller control must clear an authored one.
  next.reasoning_options = reasoningOptions(model, authored.reasoning_options ?? []);

  return next as unknown as SyncedModel;
}

export async function fetchWormGPTModels(fetcher: typeof fetch = fetch): Promise<unknown> {
  const response = await fetcher(API_ENDPOINT, {
    headers: { "user-agent": "models.dev sync (wormgpt)" },
  });
  if (!response.ok) throw new Error(`WormGPT pricing request failed: ${response.status} ${response.text ? response.statusText : ""}`.trim());
  return response.json();
}

export const wormgpt = {
  id: "wormgpt",
  name: "WormGPT",
  modelsDir: "providers/wormgpt/models",
  // A new model needs hand-written capabilities, modalities and API tables, so it is reported instead of created.
  skipCreates: true,
  // A pricing catalog is not a served-lines inventory: a line can be missing because it is temporarily unpriced or
  // plan-scoped. Files for lines the catalog drops are retained and reported instead of deleted.
  deleteMissing: false,
  sourceID(model) {
    return model.id;
  },
  skippedNotice(ids) {
    if (ids.length === 0) return [];
    return [`${ids.length} WormGPT catalog models have no local file: ${ids.map((id) => `\`${id}\``).join(", ")}`];
  },
  missingNotice(paths) {
    if (paths.length === 0) return [];
    return [
      `${paths.length} local WormGPT models are missing from the public catalog and were kept (pricing catalogs are not a served-lines inventory): ${paths.map((path) => `\`${path}\``).join(", ")}`,
    ];
  },
  fetchModels() {
    return fetchWormGPTModels();
  },
  parseModels(raw) {
    const models = WormGPTPricing.parse(raw).models;
    if (models.length === 0) throw new Error("WormGPT returned no models; refusing to sync an empty catalog");
    return models;
  },
  translateModel(model, context) {
    const authored = context.authored(model.id);
    if (authored === undefined) return undefined;
    // A default is only written for a line whose file already says it reasons; `capabilities.reasoning` is strict and
    // would reject a `default` next to `supported = false`.
    const defaultValue = authored.reasoning === true ? defaultEffort(model) : undefined;
    const base = authored.base_model === undefined
      ? undefined
      : (modelMetadata(authored.base_model) as ExistingModel | undefined);
    return {
      id: model.id,
      model: buildWormGPTModel(model, authored, base),
      ...(defaultValue === undefined
        ? {}
        : {
            v2Set: {
              "capabilities.reasoning.default": () => ({ type: "effort" as const, value: defaultValue }),
            },
          }),
    };
  },
} satisfies SyncProvider<WormGPTModel>;
