import type { CostV2 } from "../../schema-v2.js";
import type { SyncProvider } from "../index.js";
import {
  parseTokenValleyCatalog,
  priceTokenValleyModel,
  tokenValleyExtraImagePrice,
  type TokenValleySourceModel,
} from "./tokenvalley-pricing.js";

const ENDPOINT = "https://tokenvalley.ai/api/model_directory";
const START = "# BEGIN TOKENVALLEY PRICING";
const END = "# END TOKENVALLEY PRICING";

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function timeCondition(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(timeCondition);
  return Object.entries(record(value)).some(([key, child]) =>
    key === "utc_days" || key === "utc_hours" || timeCondition(child));
}

// The feed owns token/video prices and their time-of-day multipliers. Keep
// unrelated manually authored charges and service-tier/region multipliers.
function mergeCost(previous: unknown, pricing: CostV2): Record<string, unknown> {
  const cost = { ...record(previous) };
  if (pricing.text !== undefined) cost.text = pricing.text;
  if (pricing.video !== undefined) cost.video = pricing.video;
  const otherMultipliers = Array.isArray(cost.multipliers)
    ? cost.multipliers.filter((item) => !timeCondition(record(item).when))
    : [];
  const multipliers = [...otherMultipliers, ...(pricing.multipliers ?? [])];
  if (multipliers.length > 0) cost.multipliers = multipliers;
  else delete cost.multipliers;
  return cost;
}

export function tokenValleyPricingHeader(
  previous: string | undefined,
  source: TokenValleySourceModel,
  pricing: CostV2,
): string {
  const lines = (previous ?? "").split(/\r?\n/);
  const start = lines.indexOf(START);
  const end = lines.indexOf(END);
  if (lines.filter((line) => line === START).length > 1 || lines.filter((line) => line === END).length > 1) {
    throw new Error("Duplicate TokenValley pricing headers");
  }
  if (start !== -1 || end !== -1) {
    if (start === -1 || end < start) throw new Error("Malformed TokenValley pricing header");
    lines.splice(start, end - start + 1);
  }
  const manual = lines.join("\n").trim();
  const block = [
    START,
    `# Source: ${ENDPOINT}; USD per million text tokens or per video second.`,
    `# Public group: ${JSON.stringify(source.selectedGroup)}; multiplier: ${source.groupRatio}.`,
    "# The website's lowest selectable channel is used; other groups/failover routes can cost more.",
  ];
  if (source.billing_mode === "tiered_expr") {
    block.push(`# Billing expression: ${source.billing_expr!.replace(/\s+/g, " ").trim()}`);
  } else {
    block.push(`# Legacy ratios: ${JSON.stringify({
      model: source.model_ratio,
      completion: source.completion_ratio,
      cache_read: source.cache_ratio,
      cache_write: source.create_cache_ratio,
    })}; input USD/MTok = model_ratio * 2 * group multiplier.`);
  }
  if (pricing.text !== undefined) {
    block.push(pricing.multipliers?.length
      ? "# Weekday surcharges are encoded in cost.multipliers; the source has no holiday exemption."
      : "# This source expression bills flat token rates, with no peak/off-peak multiplier.");
  }
  const imagePrice = tokenValleyExtraImagePrice(source);
  if (imagePrice !== undefined) {
    block.push("# The video base rate preserves the expression's fallback branch; named resolutions use overrides.");
    block.push(`# Additional reference images beyond the first five cost USD ${imagePrice} each.`);
    block.push("# That marginal allowance is documented here, not encoded as an all-images unit price.");
  }
  block.push(END);
  return `${block.join("\n")}\n${manual ? `${manual}\n` : ""}`;
}

function pricingError(source: TokenValleySourceModel): string | undefined {
  try {
    priceTokenValleyModel(source);
  } catch (error) {
    return `TokenValley ${source.model_name}: pricing not synchronized; ${error instanceof Error ? error.message : String(error)}`;
  }
}

export const tokenvalley = {
  id: "tokenvalley",
  name: "TokenValley",
  modelsDir: "providers/tokenvalley/models",
  // Refresh existing entries only. New models need reviewed metadata, and
  // entries absent from the catalog are retained pending manual availability review.
  skipCreates: true,
  trackMissingModels: false,
  deleteMissing: false,
  inheritPredecessorCapabilities: false,
  authoritativeHeaders: true,
  sourceID: (source) => source.model_name,
  skippedNotice: (ids) => ids.map((id) =>
    `TokenValley ${id}: not translated; review new model metadata or unsupported pricing manually.`),
  missingNotice: (paths) => paths.map((file) =>
    `TokenValley retained ${file} without a successful source translation; review availability and pricing.`),
  sourceNotices: (models) => models.flatMap((source) => {
    const error = pricingError(source);
    return error === undefined ? [] : [error];
  }),
  async fetchModels() {
    const response = await fetch(ENDPOINT, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`TokenValley catalog request failed: ${response.status}`);
    return response.json();
  },
  parseModels: parseTokenValleyCatalog,
  translateModel(source, context) {
    const current = context.v2?.(source.model_name);
    if (current === undefined || pricingError(source) !== undefined) return undefined;
    const pricing = priceTokenValleyModel(source);
    const currentType = current.type ?? context.existing(source.model_name)?.type ?? "chat";
    if ((pricing.video !== undefined && currentType !== "video")
      || (pricing.text !== undefined && currentType !== "chat")) return undefined;
    return {
      id: source.model_name,
      v2: {
        ...structuredClone(current),
        cost: mergeCost(current.cost, pricing),
      },
      header: tokenValleyPricingHeader(context.header?.(source.model_name), source, pricing),
    };
  },
} satisfies SyncProvider<TokenValleySourceModel>;
