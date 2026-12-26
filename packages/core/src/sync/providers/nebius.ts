import { z } from "zod";

import type { ExistingModel, SyncProvider, SyncedModel } from "../index.js";

// Token Factory's public catalog, no key. Each model lists one or more flavors (serving tiers), each with its own model ID
// and prices.
const PUBLIC_CATALOG = "https://tokenfactory.nebius.com/api/public/models_info";
const API_ENDPOINT = process.env.NEBIUS_MODELS_URL ?? PUBLIC_CATALOG;
const NOTICES = "https://docs.tokenfactory.nebius.com/llms-full.txt";

const Price = z.number().nonnegative();

export const NebiusFlavor = z.object({
  model_id: z.string().trim().min(1),
  deprecated: z.boolean().nullable().optional(),
  external_provider: z.boolean().nullable().optional(),
  input_price_per_million_tokens: Price,
  input_cached_price_per_million_tokens: Price.nullable().optional(),
  output_price_per_million_tokens: Price,
}).passthrough();

export const NebiusModel = z.object({
  name: z.string(),
  flavors: z.array(NebiusFlavor),
}).passthrough();

export type NebiusFlavor = z.infer<typeof NebiusFlavor>;

// Token prices only. Limits, controls and capabilities stay hand-written: several files carry a measured or documented
// context below the catalog's max_model_len.
export function buildNebiusModel(flavor: NebiusFlavor, authored: ExistingModel): SyncedModel {
  const cached = flavor.input_cached_price_per_million_tokens;
  const cost = {
    ...authored.cost,
    input: flavor.input_price_per_million_tokens,
    output: flavor.output_price_per_million_tokens,
    ...(cached === null || cached === undefined ? {} : { cache_read: cached }),
  };
  return { ...authored, cost } as SyncedModel;
}

type RetirementReport = { retired: string[]; notices: string[] };
type NebiusSource = NebiusFlavor | RetirementReport;

function skipRetirements(reason: string): RetirementReport {
  return { retired: [], notices: [`Nebius retirements skipped: ${reason}. Prices still sync.`] };
}

// Check the heading, effective date and removal sentence agree. August used
// "Token Factory" in the sentence, with Serverless specified in the callout.
function retirementDay(page: string): string | undefined {
  const title = /^Model Deprecations: ([A-Za-z]+) (\d{4})\nSource: https:\/\/docs\.tokenfactory\.nebius\.com\/[\w-]*deprecation[\w-]*$/m.exec(page);
  const date = /^> \*\*(?:On|Effective) ([A-Za-z]+ \d{1,2}, \d{4}):\*\*$/m.exec(page)?.[1];
  const removal = /^(?:These models will be|The following models were) removed from Token Factory(?: Serverless)? on \*\*([^*]+)\*\*\./m.exec(page)?.[1];
  if (!title || !date || removal !== date || !page.includes("Affected Serverless models")) return;
  if (!date.startsWith(`${title[1]} `) || !date.endsWith(`, ${title[2]}`)) return;
  const cutoff = new Date(`${date} 00:00:00 UTC`);
  if (cutoff.toLocaleDateString("en-US", { dateStyle: "long", timeZone: "UTC" }) !== date) return;
  return cutoff.toISOString().slice(0, 10);
}

// A temporary delisting is not a retirement. Require both a dated Serverless
// notice and absence from the raw catalog (including deprecated and external rows).
function retirements(docs: string | undefined, listed: Set<string>, today: string): RetirementReport {
  if (!docs) return skipRetirements("deprecation notices unavailable");

  const dates = new Map<string, string>();
  const pages = docs.replaceAll("\r\n", "\n").split(/^# /m);
  for (const page of pages) {
    if (!page.startsWith("Model Deprecations:")) continue;
    const day = retirementDay(page);
    if (!day) return skipRetirements("unrecognized Serverless notice");
    // The current table also links replacements. June's one-column table used bare code spans.
    const table = page.split("\n\n").find((block) =>
      block.startsWith("| Deprecated Models |\n| - |\n") ||
      block.replaceAll("**", "").startsWith("| Deprecating Model | Recommended Replacement |\n| - | - |\n")
    );
    if (!table) return skipRetirements("missing retirement table");
    const columns = table.startsWith("| Deprecated Models |") ? 1 : 2;
    const rows = table.trimEnd().split("\n").slice(2);
    if (!rows.length) return skipRetirements("empty retirement table");
    for (const row of rows) {
      const cells = row.split("|");
      if (cells.length !== columns + 2 || cells[0] !== "" || cells.at(-1) !== "") {
        return skipRetirements("unexpected retirement table columns");
      }
      const cell = cells[1]!.trim();
      const id = /^`([\w.-]+\/[\w.-]+)`$/.exec(cell)?.[1] ??
        /^\[`([\w.-]+\/[\w.-]+)`\]\(https:\/\/tokenfactory\.nebius\.com\/[^)]+\)$/.exec(cell)?.[1];
      if (!id) return skipRetirements("unrecognized retirement row");
      if (day > (dates.get(id) ?? "")) dates.set(id, day);
    }
  }

  if (!dates.size) return skipRetirements("no dated notices found");
  const retired = [...dates].filter(([id, day]) => day < today && !listed.has(id)).map(([id]) => id);
  return { retired, notices: [] };
}

export function parseNebiusModels(raw: unknown, today = new Date().toISOString().slice(0, 10)): NebiusSource[] {
  const { catalog, docs } = z.object({ catalog: z.array(NebiusModel), docs: z.string().optional() }).parse(raw);
  const flavors = catalog.flatMap((model) => model.flavors);
  if (flavors.length === 0) throw new Error("Nebius returned no models; refusing to sync an empty catalog");
  const listed = new Set(flavors.map((flavor) => flavor.model_id));
  if (listed.size !== flavors.length) throw new Error("Nebius returned duplicate model IDs");
  // A short or incomplete response isn't reliable evidence of absence.
  if (listed.size < 10 || catalog.some((model) => !model.flavors.length)) {
    return [...flavors, skipRetirements("fewer than 10 IDs or an empty flavor list")];
  }
  return [...flavors, retirements(docs, listed, today)];
}

export const nebius = {
  id: "nebius",
  name: "Nebius Token Factory",
  modelsDir: "providers/nebius/models",
  // New models need hand-written controls and limits, so they're reported instead of created.
  skipCreates: true,
  deleteMissing: false,
  retiredIDs(models) {
    return models.flatMap((model) => "model_id" in model ? [] : model.retired);
  },
  sourceNotices(models) {
    return models.flatMap((model) => "model_id" in model ? [] : model.notices);
  },
  sourceID(flavor) {
    if (!("model_id" in flavor)) return undefined;
    return flavor.deprecated === true || flavor.external_provider === true ? undefined : flavor.model_id;
  },
  skippedNotice(ids) {
    if (ids.length === 0) return [];
    return [`${ids.length} Token Factory models have no local file: ${ids.map((id) => `\`${id}\``).join(", ")}`];
  },
  missingNotice(paths) {
    if (paths.length === 0) return [];
    return [`${paths.length} local Nebius models are missing from the public catalog and were retained: ${paths.map((item) => `\`${item}\``).join(", ")}`];
  },
  async fetchModels() {
    const response = await fetch(API_ENDPOINT);
    if (!response.ok) throw new Error(`Nebius models request failed: ${response.status} ${response.statusText}`);
    const type = response.headers.get("content-type") ?? "";
    // Token Factory sits behind Cloudflare; a challenge page must fail the sync, not parse as an empty catalog.
    if (!type.includes("json")) throw new Error(`Nebius models request returned ${type || "no content type"}, not JSON`);
    const catalog = await response.json();
    // Never use production notices to remove models from a custom catalog.
    if (API_ENDPOINT !== PUBLIC_CATALOG) return { catalog };
    // One public export covers all the monthly notices. Keep price updates independent of docs availability.
    const docs = await fetch(NOTICES, { signal: AbortSignal.timeout(10_000) })
      .then((res) => res.ok ? res.text() : undefined)
      .catch(() => undefined);
    return { catalog, docs };
  },
  parseModels: parseNebiusModels,
  translateModel(flavor, context) {
    if (!("model_id" in flavor)) return undefined;
    if (flavor.deprecated === true || flavor.external_provider === true) return undefined;
    const authored = context.authored(flavor.model_id);
    if (authored === undefined) return undefined;
    return { id: flavor.model_id, model: buildNebiusModel(flavor, authored) };
  },
} satisfies SyncProvider<NebiusSource>;
