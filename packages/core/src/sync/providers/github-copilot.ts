import { z } from "zod";

import type { ExistingModel, SyncProvider, SyncedModel } from "../index.js";

const TABLES = "https://raw.githubusercontent.com/github/docs/main/data/tables/copilot";
const PRICING_ENDPOINT = `${TABLES}/models-and-pricing.yml`;
// https://docs.github.com/en/copilot/reference/ai-models/supported-models#model-retirement-history
const RETIREMENTS_ENDPOINT = `${TABLES}/model-deprecation-history.yml`;
// The page the pricing table renders on. Its footnotes state launch promotions (`[^mai-code-2-promo]` on a row's model name).
const PRICING_PAGE_ENDPOINT = "https://raw.githubusercontent.com/github/docs/main/content/copilot/reference/copilot-billing/models-and-pricing.md";

const NOT_APPLICABLE = "Not applicable";

const Price = z.string().regex(/^\$\d+(?:\.\d+)?$/u);

export const GitHubCopilotPricingRow = z.object({
  model: z.string().min(1),
  provider: z.string().min(1),
  release_status: z.string().min(1),
  category: z.string().min(1),
  threshold: z.string().optional(),
  tier: z.string().optional(),
  input: Price,
  cached_input: Price,
  output: Price,
  cache_write: z.union([Price, z.literal(NOT_APPLICABLE)]).optional(),
  notes: z.string().optional(),
}).passthrough();

export type GitHubCopilotPricingRow = z.infer<typeof GitHubCopilotPricingRow>;

export const GitHubCopilotRetirementRow = z.object({
  name: z.string().min(1),
  retirement_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u),
}).passthrough();

export type GitHubCopilotRetirementRow = z.infer<typeof GitHubCopilotRetirementRow>;

export interface GitHubCopilotPricingModel {
  slug: string;
  releaseStatus: string;
  rows: GitHubCopilotPricingRow[];
  /** The retirement table's date, when GitHub lists the model there. */
  retirementDate?: string;
  /** The retirement date has passed. */
  retired?: boolean;
  /** A launch promotion from a row's footnote. The table lists the promotional prices. */
  promo?: GitHubCopilotPromo;
}

export interface GitHubCopilotPromo {
  /** First day of standard pricing (YYYY-MM-DD). */
  until: string;
  /** Promotional price ÷ standard price, the same for every listed price. */
  factor: number;
  standard: { input: number; cached_input: number; output: number };
  /** `until` hasn't come yet. */
  active: boolean;
}

const IGNORED_ROWS = new Set([
  // Retired 2026-11-30; it was never a separate catalog file
  "claude-opus-4.8-fast-mode-preview",
  // Retired 2026-10-19 with no annual-plan exception (live 400 model_deprecated on 2026-12-29),
  // but github/docs still carries a stale row and omits it from model-deprecation-history.yml:
  // https://blog.github.com/changelog/2026-10-19-github-copilot-models-deprecated-on-october-19-2026/
  "grok-4.5",
]);

// Retired, but GitHub keeps them for individual subscribers on annual plans (footnotes on the retirement table).
const ANNUAL_PLAN_MODELS = new Set(["claude-sonnet-4.6", "claude-opus-4.8", "claude-haiku-4.5"]);

export function githubCopilotModelSlug(name: string) {
  return name
    .replace(/\[\^[^\]]*\]/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9.]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
}

function price(value: string) {
  return value === NOT_APPLICABLE ? undefined : Number(value.slice(1));
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const PROMO_PRICES = String.raw`\$(\d+(?:\.\d+)?) per 1M input tokens, \$(\d+(?:\.\d+)?) per 1M cached input tokens, and \$(\d+(?:\.\d+)?) per 1M output tokens`;
const PROMO_DATE = String.raw`((?:${MONTHS.join("|")}) \d{1,2}, \d{4})`;
// "{% data variables.copilot.mai_code_2 %} is available at the promotional pricing of $0.50 per 1M input tokens, $0.025 per 1M
// cached input tokens, and $2.50 per 1M output tokens until May 17, 2027. Starting May 17, 2027, pricing is $1.00 per 1M input
// tokens, $0.05 per 1M cached input tokens, and $5.00 per 1M output tokens."
const PROMO_FOOTNOTE = new RegExp(
  String.raw`^(?:\{% data variables\.[\w.]+ %\}|[^{}.]+) is available at the promotional pricing of ${PROMO_PRICES} until ${PROMO_DATE}\. Starting ${PROMO_DATE}, pricing is ${PROMO_PRICES}\.$`,
  "u",
);
const FOOTNOTE_REF = /\[\^([^\]]+)\]/gu;

/** The page's footnotes by ID (`[^id]: text`). */
export function parseGitHubCopilotFootnotes(page: string) {
  const notes = new Map<string, string>();
  for (const line of page.split("\n")) {
    const match = line.match(/^\[\^([^\]]+)\]:\s*(.*?)\s*$/u);
    if (!match) continue;
    if (notes.has(match[1]!)) throw new Error(`Duplicate Copilot pricing footnote [^${match[1]}]`);
    notes.set(match[1]!, match[2]!);
  }
  return notes;
}

function isPromoFootnote(id: string, text: string) {
  return /promo/iu.test(id) || /promotion/iu.test(text);
}

function footnoteDate(text: string, id: string) {
  const [month, day, year] = text.replace(",", "").split(" ");
  const iso = `${year}-${String(MONTHS.indexOf(month!) + 1).padStart(2, "0")}-${day!.padStart(2, "0")}`;
  const parsed = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== iso) {
    throw new Error(`Invalid date in Copilot pricing footnote [^${id}]: ${text}`);
  }
  return iso;
}

// Dollar amounts as integer millionths, so ratios compare exactly.
function micros(value: string, id: string) {
  const [whole, fraction = ""] = value.split(".");
  if (fraction.length > 6) throw new Error(`Price with more than 6 decimals in Copilot pricing footnote [^${id}]: ${value}`);
  return Number(whole) * 1_000_000 + Number(fraction.padEnd(6, "0"));
}

/**
 * The promotion a footnote states. The prices it lists must be the table row's, every standard price must be the listed
 * one divided by the same factor (exact to the millionth of a dollar, with a factor of at most 6 decimals), and the
 * promotion must end on the day standard pricing starts. Anything else throws.
 */
export function parseGitHubCopilotPromo(
  id: string,
  text: string,
  model: Pick<GitHubCopilotPricingModel, "slug" | "rows">,
  today: string,
): GitHubCopilotPromo {
  const match = text.match(PROMO_FOOTNOTE);
  if (!match) throw new Error(`Unparseable Copilot promotion footnote [^${id}] on ${model.slug}: ${text}`);
  const groups = match.slice(1);
  const listed = groups.slice(0, 3).map((value) => micros(value!, id));
  const standard = groups.slice(5, 8).map((value) => micros(value!, id));
  const until = footnoteDate(groups[3]!, id);
  if (footnoteDate(groups[4]!, id) !== until) {
    throw new Error(`Copilot promotion footnote [^${id}] on ${model.slug} ends on ${groups[3]} but standard pricing starts on ${groups[4]}`);
  }
  const [row, ...rest] = model.rows;
  if (row === undefined || rest.length > 0) {
    throw new Error(`Copilot promotion footnote [^${id}] needs exactly one pricing row for ${model.slug}, found ${model.rows.length}`);
  }
  if (row.cache_write !== undefined && row.cache_write !== NOT_APPLICABLE) {
    throw new Error(`Copilot promotion footnote [^${id}] states no cache write price for ${model.slug}, which the table prices`);
  }
  const table = [row.input, row.cached_input, row.output].map((value) => micros(value.slice(1), id));
  if (table.some((value, at) => value !== listed[at])) {
    throw new Error(`Copilot promotion footnote [^${id}] lists other prices than the table for ${model.slug}: ${text}`);
  }
  const factorMicros = (listed[0]! * 1_000_000) / standard[0]!;
  const exact = Number.isInteger(factorMicros) && factorMicros > 0 && factorMicros < 1_000_000
    && standard.every((value, at) => value * factorMicros === listed[at]! * 1_000_000);
  if (!exact) {
    throw new Error(`Copilot promotion footnote [^${id}] on ${model.slug} isn't one discount factor on every price: ${text}`);
  }
  const [input, cached_input, output] = standard.map((value) => value / 1_000_000);
  return {
    until,
    factor: factorMicros / 1_000_000,
    standard: { input: input!, cached_input: cached_input!, output: output! },
    active: today < until,
  };
}

/** Attaches each model's promotion footnote. A footnote a row references that the page lacks throws. */
function withPromos(models: GitHubCopilotPricingModel[], page: string, today: string) {
  const notes = parseGitHubCopilotFootnotes(page);
  for (const model of models) {
    const refs = new Set(model.rows.flatMap((row) =>
      Object.values(row).flatMap((value) => (typeof value === "string" ? [...value.matchAll(FOOTNOTE_REF)].map((ref) => ref[1]!) : []))
    ));
    for (const id of refs) {
      const text = notes.get(id);
      if (text === undefined) throw new Error(`Copilot pricing footnote [^${id}] on ${model.slug} is missing from the pricing page`);
      if (!isPromoFootnote(id, text)) continue;
      if (model.promo !== undefined) throw new Error(`More than one Copilot promotion footnote on ${model.slug}`);
      model.promo = parseGitHubCopilotPromo(id, text, model, today);
    }
  }
  return models;
}

function isPromoRule(rule: unknown) {
  if (typeof rule !== "object" || rule === null) return false;
  const when = (rule as { when?: unknown }).when;
  if (typeof when !== "object" || when === null || Object.keys(when).length !== 1) return false;
  const date = (when as { date?: unknown }).date;
  return typeof date === "object" && date !== null && Object.keys(date).length === 1 && "lt" in date;
}

/**
 * The file's multipliers with the promotion's. The sync owns the ones whose only condition is `date < …`: replaced
 * while a promotion runs, removed once it ends or its footnote goes. Other multipliers are kept.
 */
export function withPromoMultiplier(current: unknown, promo: GitHubCopilotPromo | undefined) {
  const list = Array.isArray(current) ? current : [];
  const kept = list.filter((rule) => !isPromoRule(rule));
  if (promo === undefined || !promo.active) return kept.length > 0 ? kept : undefined;
  const rule = { when: { date: { lt: promo.until } }, factor: { text: promo.factor } };
  const index = list.findIndex(isPromoRule);
  if (index === -1) return [...kept, rule];
  return list.flatMap((item, at) => (at === index ? [rule] : isPromoRule(item) ? [] : [item]));
}
function rowCost(row: GitHubCopilotPricingRow) {
  return {
    input: price(row.input),
    output: price(row.output),
    cache_read: price(row.cached_input),
    cache_write: row.cache_write === undefined ? undefined : price(row.cache_write),
  };
}

function longContextThresholdSize(threshold: string | undefined, slug: string) {
  const match = threshold?.match(/^>\s*(\d+(?:\.\d+)?)\s*([KM])$/u);
  if (!match) throw new Error(`Unparseable long-context threshold for ${slug}: ${threshold}`);
  return Number(match[1]) * (match[2] === "K" ? 1_000 : 1_000_000);
}

export function buildGitHubCopilotCost(model: GitHubCopilotPricingModel) {
  const defaults: GitHubCopilotPricingRow[] = [];
  const longContext: GitHubCopilotPricingRow[] = [];
  for (const row of model.rows) {
    const tier = row.tier ?? "Default";
    if (tier === "Default") defaults.push(row);
    else if (tier === "Long context") longContext.push(row);
    else throw new Error(`Unknown pricing tier for ${model.slug}: ${row.tier}`);
  }
  const base = defaults[0];
  if (base === undefined || defaults.length > 1) {
    throw new Error(`Expected exactly one default pricing row for ${model.slug}, found ${defaults.length}`);
  }

  const tiers = longContext
    .map((row) => ({
      tier: { type: "context" as const, size: longContextThresholdSize(row.threshold, model.slug) },
      ...rowCost(row),
    }))
    .sort((a, b) => a.tier.size - b.tier.size);

  // The table lists promotional prices; the base is the standard price, and the promotion is a dated multiplier.
  const standard = model.promo === undefined
    ? {}
    : { input: model.promo.standard.input, cache_read: model.promo.standard.cached_input, output: model.promo.standard.output };
  return { ...rowCost(base), ...standard, tiers: tiers.length > 0 ? tiers : undefined };
}

export function parseGitHubCopilotPricing(raw: unknown) {
  const rows = z.array(GitHubCopilotPricingRow).parse(raw);
  const models = new Map<string, GitHubCopilotPricingModel>();
  for (const row of rows) {
    const slug = githubCopilotModelSlug(row.model);
    const model = models.get(slug) ?? { slug, releaseStatus: row.release_status, rows: [] };
    model.rows.push(row);
    models.set(slug, model);
  }
  return [...models.values()];
}

/**
 * Adds the pricing page's promotion footnotes and the retirement table to the priced models. A model retired before `today` (YYYY-MM-DD, UTC) is marked retired,
 * except the ones GitHub keeps for annual plans; retired models missing from the pricing table are added without rows.
 */
export function parseGitHubCopilotSource(raw: unknown, today = new Date().toISOString().slice(0, 10)) {
  const source = z.object({ pricing: z.unknown(), retirements: z.array(GitHubCopilotRetirementRow), page: z.string() }).parse(raw);
  const priced = withPromos(parseGitHubCopilotPricing(source.pricing), source.page, today);
  const models = new Map(priced.map((model) => [model.slug, model]));
  for (const row of source.retirements) {
    const slug = githubCopilotModelSlug(row.name);
    if (ANNUAL_PLAN_MODELS.has(slug)) continue;
    const model = models.get(slug) ?? { slug, releaseStatus: "GA", rows: [] };
    model.retirementDate = row.retirement_date;
    model.retired = row.retirement_date <= today;
    models.set(slug, model);
  }
  return [...models.values()];
}

function candidateIDs(model: GitHubCopilotPricingModel) {
  return [
    model.slug,
    model.releaseStatus === "Public preview" ? `${model.slug}-preview` : undefined,
  ].filter((candidate) => candidate !== undefined);
}

export function buildGitHubCopilotModel(
  model: GitHubCopilotPricingModel,
  authored: ExistingModel,
): SyncedModel {
  // Only update token rates, leaving audio/reasoning rates and all other
  // fields untouched. A model that's no longer priced keeps its last prices,
  // and a future retirement date keeps the authored status until it passes.
  const cost = model.rows.length === 0 ? authored.cost : { ...authored.cost, ...buildGitHubCopilotCost(model) };
  return { ...authored, cost } as SyncedModel;
}

export const githubCopilot = {
  id: "github-copilot",
  name: "GitHub Copilot",
  modelsDir: "providers/github-copilot/models",
  skipCreates: true,
  deleteMissing: false,
  sourceID(model) {
    // A model with a future retirement date is still reported while GitHub prices it.
    return IGNORED_ROWS.has(model.slug) || model.retired === true || model.rows.length === 0 ? undefined : model.slug;
  },
  retiredIDs(models) {
    return models.filter((model) => model.retired === true).flatMap(candidateIDs);
  },
  skippedNotice(ids) {
    if (ids.length === 0) return [];
    return [
      `${ids.length} Copilot pricing table models have no local catalog file: ${ids.map((id) => `\`${id}\``).join(", ")}`,
    ];
  },
  missingNotice(paths) {
    if (paths.length === 0) return [];
    return [
      `${paths.length} local Copilot models are missing from the docs pricing table and were retained: ${paths.map((path) => `\`${path}\``).join(", ")}`,
    ];
  },
  async fetchModels() {
    const urls = [PRICING_ENDPOINT, RETIREMENTS_ENDPOINT, PRICING_PAGE_ENDPOINT];
    const [pricing, retirements, page] = await Promise.all(urls.map(async (url) => {
      const response = await fetch(url);
      if (!response.ok) {
        throw new Error(`Copilot docs request failed for ${url}: ${response.status} ${response.statusText}`);
      }
      return response.text();
    }));
    return { pricing: Bun.YAML.parse(pricing!), retirements: Bun.YAML.parse(retirements!), page };
  },
  parseModels: (raw) => parseGitHubCopilotSource(raw),
  translateModel(model, context) {
    if (IGNORED_ROWS.has(model.slug) || model.retired === true) return undefined;
    const id = candidateIDs(model).find((candidate) => context.authored(candidate) !== undefined);
    const authored = id === undefined ? undefined : context.authored(id);
    if (id === undefined || authored === undefined) return undefined;
    return {
      id,
      model: buildGitHubCopilotModel(model, authored),
      header: "# Pricing: https://docs.github.com/en/copilot/reference/copilot-billing/models-and-pricing\n",
      // An unpriced model keeps its file's multipliers along with its last prices.
      v2Set: model.rows.length === 0
        ? undefined
        : { "cost.multipliers": (current: unknown) => withPromoMultiplier(current, model.promo) },
      notices: model.retirementDate === undefined
        ? undefined
        : [`GitHub Copilot schedules \`${id}\` for retirement on ${model.retirementDate}; it is removed once that date passes.`],
    };
  },
} satisfies SyncProvider<GitHubCopilotPricingModel>;
