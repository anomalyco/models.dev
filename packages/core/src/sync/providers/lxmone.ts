import { z } from "zod";

import type { ExistingModel, SyncProvider, SyncedFullModel, SyncedModel } from "../index.js";

// Public live catalog, needs no API key.
const API_ENDPOINT = "https://lxmone.xyz/api/v1/docs/model-catalog?lang=en";

// The live catalog lists 30+ language rows; a much shorter list is a broken response and must not delete files.
const MIN_LANGUAGE_MODELS = 10;

// Catalog effort levels ordered low to high.
const EFFORT_VALUES = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
type EffortValue = (typeof EFFORT_VALUES)[number];

const Price = z.number().finite().positive();

const ThinkingControl = z
  .object({
    mode: z.string(),
    levels: z.array(z.string()).optional(),
    default: z.string().optional(),
    switch: z.object({ kind: z.string() }).passthrough().optional(),
    intensity: z
      .object({
        kind: z.string(),
        field: z.string().optional(),
        values: z.record(z.string(), z.string()).optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

const PricingUsd = z
  .object({
    currency: z.string(),
    billing_mode: z.string().optional(),
    unit: z.string().optional(),
    input_per_1m_usd: z.number().nullish(),
    output_per_1m_usd: z.number().nullish(),
  })
  .passthrough();

export const LxmoneModel = z
  .object({
    name: z.string().min(1),
    purpose: z.string(),
    billing_mode: z.string(),
    available: z.boolean(),
    protocol_id: z.string(),
    capabilities: z
      .object({
        thinking: ThinkingControl.optional(),
      })
      .passthrough()
      .optional(),
    pricing_usd: PricingUsd.nullish(),
  })
  .passthrough();

export type LxmoneModel = z.infer<typeof LxmoneModel>;

const CatalogRow = z.object({ name: z.string().min(1), purpose: z.string().optional() }).passthrough();

const CatalogResponse = z
  .object({
    code: z.literal(0),
    data: z
      .object({
        models: z.array(CatalogRow),
      })
      .passthrough(),
  })
  .passthrough();

export function parseLxmoneModels(raw: unknown): LxmoneModel[] {
  const rows = CatalogResponse.parse(raw).data.models;
  const seen = new Set<string>();
  for (const row of rows) {
    if (seen.has(row.name)) {
      throw new Error(`lxmone.xyz catalog returned duplicate model ID: ${row.name}`);
    }
    seen.add(row.name);
  }
  const languageRows = rows.filter((row) => row.purpose === "language");
  return z
    .array(LxmoneModel)
    .min(MIN_LANGUAGE_MODELS, "lxmone.xyz returned too few language models; refusing to touch local models")
    .parse(languageRows);
}

type ThinkingSpec = z.infer<typeof ThinkingControl>;

export interface MappedThinking {
  reasoningOptions: NonNullable<SyncedFullModel["reasoning_options"]>;
  reasoningDefault?: { type: "toggle"; value: boolean } | { type: "effort"; value: EffortValue };
}

function isEffortValue(value: string): value is EffortValue {
  return (EFFORT_VALUES as readonly string[]).includes(value);
}

function mapWireEffort(level: string, thinking: ThinkingSpec): string | undefined {
  if (level === "off") {
    return thinking.switch?.kind === "effort-none" ? "none" : undefined;
  }
  return thinking.intensity?.values?.[level] ?? level;
}

/**
 * Translates the catalog's `capabilities.thinking` object into models.dev reasoning options and v2 default.
 * Returns undefined when the catalog states `mode = "none"` or an unrecognized shape so callers fail closed
 * and keep authored controls instead of wiping them.
 */
export function mapLxmoneThinking(thinking: ThinkingSpec | undefined): MappedThinking | undefined {
  if (thinking === undefined || thinking.mode === "none") return undefined;

  const switchKind = thinking.switch?.kind;
  const intensityKind = thinking.intensity?.kind;

  if (
    thinking.mode === "toggle" &&
    intensityKind === "none" &&
    (switchKind === "thinking-type" || switchKind === "enable-flag")
  ) {
    return {
      reasoningOptions: [{ type: "toggle" }],
      reasoningDefault:
        thinking.default === undefined ? undefined : { type: "toggle", value: thinking.default !== "off" },
    };
  }

  if (
    (thinking.mode === "levels" || thinking.mode === "always") &&
    intensityKind === "effort" &&
    thinking.intensity?.field === "reasoning_effort" &&
    Array.isArray(thinking.levels)
  ) {
    const mapped = new Set<EffortValue>();
    for (const level of thinking.levels) {
      const wire = mapWireEffort(level, thinking);
      if (wire === undefined) continue;
      if (!isEffortValue(wire)) return undefined;
      mapped.add(wire);
    }
    const values = EFFORT_VALUES.filter((effort) => mapped.has(effort));
    if (values.length === 0) return undefined;

    const options: NonNullable<SyncedFullModel["reasoning_options"]> = [];
    const hasToggle =
      thinking.mode === "levels" &&
      !values.includes("none") &&
      (switchKind === "thinking-type" || switchKind === "enable-flag");
    if (hasToggle) options.push({ type: "toggle" });
    options.push({ type: "effort", values });

    let reasoningDefault: MappedThinking["reasoningDefault"];
    if (thinking.default !== undefined) {
      const defaultWire = mapWireEffort(thinking.default, thinking);
      if (defaultWire !== undefined && isEffortValue(defaultWire) && values.includes(defaultWire)) {
        reasoningDefault = { type: "effort", value: defaultWire };
      } else if (hasToggle && thinking.default === "off") {
        reasoningDefault = { type: "toggle", value: false };
      }
    }

    return { reasoningOptions: options, reasoningDefault };
  }

  return undefined;
}

function validTokenPricing(model: LxmoneModel): { input: number; output: number } | undefined {
  const pricing = model.pricing_usd;
  if (pricing == null || pricing.currency !== "USD" || pricing.unit !== "per_1m_tokens") return undefined;
  const input = Price.safeParse(pricing.input_per_1m_usd);
  const output = Price.safeParse(pricing.output_per_1m_usd);
  if (!input.success || !output.success) return undefined;
  return { input: input.data, output: output.data };
}

function isSyncableRoute(model: LxmoneModel): boolean {
  return model.available && model.protocol_id === "openai-chat" && model.billing_mode === "token";
}

export function buildLxmoneModel(
  model: LxmoneModel,
  authored: ExistingModel,
): { model: SyncedModel; v2Set?: Record<string, unknown>; notices: string[] } {
  const { id: _id, ...preserved } = authored;
  const notices: string[] = [];

  if (!isSyncableRoute(model)) {
    notices.push(
      `lxmone.xyz ${model.name}: available in catalog with protocol_id=${JSON.stringify(model.protocol_id)} and billing_mode=${JSON.stringify(model.billing_mode)}; existing file was kept as is.`,
    );
    return { model: preserved as SyncedModel, notices };
  }

  let cost = authored.cost;
  const prices = validTokenPricing(model);
  if (prices === undefined) {
    notices.push(`lxmone.xyz ${model.name}: catalog has no valid USD per-1M token price; existing prices were kept.`);
  } else {
    cost = { ...authored.cost, input: prices.input, output: prices.output };
  }

  let reasoningOptions = authored.reasoning_options;
  const v2Set: Record<string, unknown> = {};
  const mapped = mapLxmoneThinking(model.capabilities?.thinking);
  if (mapped !== undefined) {
    reasoningOptions = mapped.reasoningOptions;
    if (mapped.reasoningDefault !== undefined) {
      v2Set["capabilities.reasoning.default"] = mapped.reasoningDefault;
    }
  } else if (authored.reasoning_options !== undefined) {
    notices.push(
      `lxmone.xyz ${model.name}: catalog thinking spec (${model.capabilities?.thinking?.mode ?? "missing"}) could not be mapped; authored reasoning controls were kept.`,
    );
  }

  return {
    model: {
      ...preserved,
      ...(cost === undefined ? {} : { cost }),
      ...(reasoningOptions === undefined ? {} : { reasoning_options: reasoningOptions }),
    } as SyncedModel,
    v2Set: Object.keys(v2Set).length > 0 ? v2Set : undefined,
    notices,
  };
}

export const lxmone = {
  id: "lxmone",
  name: "lxmone.xyz",
  modelsDir: "providers/lxmone/models",
  // The public catalog lacks base_model links, context/output limits, modalities, and reasoning_field,
  // and includes channel variants (*-kiro), so new models stay hand-authored and are listed in notices.
  skipCreates: true,
  trackMissingModels: false,
  // Only rows absent from the catalog or marked available = false are removed.
  deleteMissing: true,
  sourceID(model) {
    if (!model.available) return undefined;
    return model.name;
  },
  skippedNotice(ids) {
    if (ids.length === 0) return [];
    return [
      `${ids.length} available lxmone.xyz language models are not yet in the local catalog and need hand-authored metadata.`,
      `Unlisted remote IDs: ${ids.map((id) => `\`${id}\``).join(", ")}`,
    ];
  },
  async fetchModels() {
    const response = await fetch(API_ENDPOINT, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) {
      throw new Error(`lxmone.xyz catalog request failed: ${response.status} ${response.statusText}`);
    }
    return response.json();
  },
  parseModels: parseLxmoneModels,
  translateModel(model, context) {
    if (!model.available) return undefined;
    const authored = context.authored(model.name);
    if (authored === undefined) return undefined;
    return { id: model.name, ...buildLxmoneModel(model, authored) };
  },
} satisfies SyncProvider<LxmoneModel>;
