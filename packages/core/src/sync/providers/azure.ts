import path from "node:path";
import { z } from "zod";

import type { ExistingModel, SyncProvider, SyncedModel } from "../index.js";

// Azure Retail Prices API, no key: https://learn.microsoft.com/en-us/rest/api/cost-management/retail-prices/azure-retail-prices
const API_BASE = "https://prices.azure.com/api/retail/prices";
// GPT-5.6 and later share one meter format. Other recent models are listed in PARTNER_MODELS below.
const PRODUCTS = [
  "Azure OpenAI GPT6", "Azure OpenAI GPT5", "Azure Grok Models", "Azure Kimi", "Azure Deepseek Models", "Azure Fireworks Models",
  "Azure Mistral Models", "MAI Models",
];
const GPT_PRODUCTS = new Set(["Azure OpenAI GPT6", "Azure OpenAI GPT5"]);
const FIREWORKS = "Azure Fireworks Models";

// Partner models name their meters by a display label (`4.7 Inp glbl L`, `K2.7 Code cached DZ`, `V4.1 Flash Output Glbl`)
// with no model ID, so each local file lists the labels its meters use. Only models from the last few months are here;
// older ones keep hand-written prices.
// `dataZone` marks a model sold only in the US data zone, whose file publishes the data-zone meters as its base rate.
export const PARTNER_MODELS: Record<string, { product: string; labels: string[]; dataZone?: boolean }> = {
  "grok-4-1-fast-reasoning": { product: "Azure Grok Models", labels: ["Grok 4.1"] },
  "grok-4-1-fast-non-reasoning": { product: "Azure Grok Models", labels: ["Grok 4.1"] },
  "grok-4-20-reasoning": { product: "Azure Grok Models", labels: ["Grok 4.2"] },
  "grok-4-20-non-reasoning": { product: "Azure Grok Models", labels: ["Grok 4.2"] },
  "grok-4.3": { product: "Azure Grok Models", labels: ["4.3"] },
  "grok-4.6": { product: "Azure Grok Models", labels: ["4.6"] },
  "grok-4.7": { product: "Azure Grok Models", labels: ["4.7"] },
  "kimi-k2.5": { product: "Azure Kimi", labels: ["K2.5 Thinking", "K2.5"] },
  "kimi-k2.6": { product: "Azure Kimi", labels: ["K2.6 Thinking", "K2.6"] },
  "kimi-k2.7-code": { product: "Azure Kimi", labels: ["K2.7 Code"] },
  // Its cached-input meter drops "Pro": "Kimi 3.1 Cached Inp Glbl".
  "kimi-k3.1-pro": { product: "Azure Kimi", labels: ["Kimi 3.1 Pro", "Kimi 3.1"] },
  "deepseek-v3.2": { product: "Azure Deepseek Models", labels: ["V3.2"] },
  "deepseek-v3.2-speciale": { product: "Azure Deepseek Models", labels: ["V3.2 SP"] },
  "deepseek-v4-flash": { product: "Azure Deepseek Models", labels: ["V4 Flash"] },
  "deepseek-v4-flash-0731": { product: "Azure Deepseek Models", labels: ["V4 Flash 0731"] },
  "deepseek-v4-pro": { product: "Azure Deepseek Models", labels: ["V4 Pro"] },
  "deepseek-v4.1-flash": { product: "Azure Deepseek Models", labels: ["V4.1 Flash"] },
  // Its global and data-zone meters space the label differently: `V4.1 Flash1017 In Glbl`, `V4.1Flash 1017 Inp DZ`.
  "deepseek-v4.1-flash-1017": { product: "Azure Deepseek Models", labels: ["V4.1 Flash1017", "V4.1Flash 1017"] },
  "codestral-2501": { product: "Azure Mistral Models", labels: ["Codestral"] },
  "mistral-large-3": { product: "Azure Mistral Models", labels: ["Large 3"] },
  "mistral-large-4-latest": { product: "Azure Mistral Models", labels: ["Large 4"] },
  "mistral-medium-3-5": { product: "Azure Mistral Models", labels: ["MM3.5"] },
  // Fireworks labels are compared without spaces, dashes or dots, so `FW Kimi-K3 Gl Inp` and `FW Kimi K3 Inp DZ` share one label.
  "fw-deepseek-v4.1-flash": { product: FIREWORKS, labels: ["FW DS V4.1 Flash"] },
  "fw-glm-5.3": { product: FIREWORKS, labels: ["FW GLM 5.3"] },
  "fw-glm-5.3-flash": { product: FIREWORKS, labels: ["FW GLM 5.3 Flash"] },
  "fw-kimi-k3": { product: FIREWORKS, labels: ["FW Kimi K3"] },
  // Its global meters drop the FW prefix (`Kimi K3.1 Pro Inp - Global`), while its USA DZ meters keep it (`FW Kimi K3.1 Pro Inp - USA DZ`).
  "fw-kimi-k3.1-pro": { product: FIREWORKS, labels: ["Kimi K3.1 Pro", "FW Kimi K3.1 Pro"] },
  "fw-nemotron-3-ultra-nvfp4": { product: FIREWORKS, labels: ["FW NVIDIA Nemotron 3U"], dataZone: true },
  "fw-nemotron-lightning-3.5-30b-a3b": { product: FIREWORKS, labels: ["FW NVIDIA Nemotron 3.5 LN"], dataZone: true },
};
// Priced global token meters that no file is expected to use, so they aren't reported as unmatched. MAI-Image meters (`Image 2.6 Text
// Input Glbl`, `Img 2.6 Flash Text In Glbl`) are skipped by prefix: image models carry per-modality prices written by hand.
const IGNORED_LABELS: Record<string, Record<string, string>> = {
  "Azure Deepseek Models": Object.fromEntries(["mai-ds-r1", "r1", "v3", "v3-0324", "v3.1"].map((label) => [label, "retired"])),
  "Azure Grok Models": {
    "grok-3": "retired", "grok-3 mini": "retired", "grok4 fast": "retired",
    "grok-4": "registration required", "code fast 1": "registration required",
  },
  "Azure Kimi": { "k2 thinking": "retired", "model 6": "meter names no model", "model 7": "meter names no model" },
  // MAI Cyber deploys only after an approved request, for Codename MDASH; MAI-Code-2-Flash shows only for approved subscriptions.
  // Priced Fireworks meters not listed in the Foundry Pay-per-token catalog yet: https://learn.microsoft.com/en-us/azure/foundry/how-to/fireworks/fireworks-model-catalog#pay-per-token
  [FIREWORKS]: Object.fromEntries(
    ["fwglm54", "fwhy4flash", "fwqwen4max", "fwinkling2small", "fwnemotron35supervl"].map((label) => [label, "not in pay-per-token catalog"]),
  ),
  "MAI Models": {
    "cyber 1.1": "approval required", "cyber-2-flash": "approval required", "mai-cyber-1-flash": "approval required",
    "mai-code-2-flash": "approved subscriptions only",
  },
};
const IGNORED_PREFIXES: Record<string, RegExp> = { "MAI Models": /^(image|img) / };
const REGION = "eastus2";
const MODELS_DIR = path.resolve(import.meta.dir, "../../../../../providers/azure/models");

const PriceItem = z.object({
  productName: z.string(),
  skuName: z.string(),
  meterName: z.string().optional(),
  unitPrice: z.number(),
  unitOfMeasure: z.string(),
  type: z.string(),
}).passthrough();

const PricePage = z.object({
  Items: z.array(PriceItem),
  NextPageLink: z.string().nullable().optional(),
}).passthrough();

export interface AzurePrice {
  kind: "input" | "output" | "cache_read" | "cache_write";
  longContext: boolean;
  tier: "standard" | "flex" | "priority";
  global: boolean;
  usd: number;
}

export interface AzureModel {
  // The local file ID, e.g. `gpt-6.1-sol`.
  id: string;
  // Set on a priced meter label no file uses: only reported in the sync's notices.
  unmatched?: { product: string; label: string; meters: string[] };
  prices: AzurePrice[];
  // The file's base rate is the data-zone meter instead of the global one.
  dataZone?: boolean;
}

// `6.1-sol LongCo Cd Inp Std Gl`, `61 terra ShortCo Opt std Gl`, `5.6 luna ShortCo Cd Wr PP DZ`; GPT-6.2 shortens the band to
// ShCo/LoCo (`6.2-sol LoCo Cd Inp Std Gl`).
const METER = /^(.+?) (ShortCo|LongCo|ShCo|LoCo) (Cd Inp|Cd Wr|Inp|Opt) (Std|Flex|PP) (Gl|DZ)$/i;
const TOKEN_UNIT = /\s+(?:(?:1M|1K)\s+)?Tokens$/i;

// Microsoft sometimes reuses an old or generic skuName as a placeholder while putting the real model and tier in meterName
// (e.g. GPT-6.3 Astra uses `61 terra ... Flex` skuNames and Fireworks uses `Fireworks Model bc` skuNames with real meterNames).
// Prefer a real meterName when present, and fall back to skuName only when meterName is absent or blank.
const meterLabel = (item: z.infer<typeof PriceItem>) => {
  const rawMeter = item.meterName?.trim().replace(TOKEN_UNIT, "").trim();
  return rawMeter && rawMeter !== "-" ? rawMeter : item.skuName.trim();
};
const KINDS: Record<string, AzurePrice["kind"]> = { "cd inp": "cache_read", "cd wr": "cache_write", inp: "input", opt: "output" };
const TIERS: Record<string, AzurePrice["tier"]> = { std: "standard", flex: "flex", pp: "priority" };

/** The model key both meters and files reduce to: `6.1-sol`, `61 terra` and `gpt-6.1-sol` become `61sol`, `61terra`, `61sol`. */
export const modelKey = (value: string) => value.toLowerCase().replace(/^gpt-/, "").replace(/[^a-z0-9]/g, "");

export function parseMeter(name: string): ({ key: string } & Omit<AzurePrice, "usd">) | undefined {
  const match = METER.exec(name.trim().replace(TOKEN_UNIT, ""));
  if (match === null) return undefined;
  return {
    key: modelKey(match[1]!),
    kind: KINDS[match[3]!.toLowerCase()]!,
    longContext: ["longco", "loco"].includes(match[2]!.toLowerCase()),
    tier: TIERS[match[4]!.toLowerCase()]!,
    global: match[5]!.toLowerCase() === "gl",
  };
}

// `<label> <kind> <route>[ L]`, where L marks the long-context rate.
// MAI meters write the cached input as `Cd Input` or `Cd Inp` (`Code 1.1 Flash Cd Input glbl`, `MAI-Thinking-1 Cd Inp glbl`).
const PARTNER_METER = /^(.+?) (cached inp|cached|cd input|cd inp|inp|input|in|outp|output|opt) (glbl|dz)( l)?$/i;
const PARTNER_KINDS: Record<string, AzurePrice["kind"]> = {
  "cached inp": "cache_read", cached: "cache_read", "cd input": "cache_read", "cd inp": "cache_read",
  inp: "input", input: "input", in: "input", outp: "output", output: "output", opt: "output",
};

export function parsePartnerMeter(name: string): ({ label: string } & Omit<AzurePrice, "usd">) | undefined {
  const match = PARTNER_METER.exec(name.trim().replace(TOKEN_UNIT, "").trim());
  if (match === null) return undefined;
  return {
    label: match[1]!.toLowerCase(),
    kind: PARTNER_KINDS[match[2]!.toLowerCase()]!,
    longContext: match[4] !== undefined,
    tier: "standard",
    global: match[3]!.toLowerCase() === "glbl",
  };
}

// Fireworks meters put the route before the kind, after it, or as a `- Global` / `- US DZ` suffix, and a meter with no route
// is global: `FW DS-V4.1-Flash Gl Cd Inp`, `FW GLM 5.3 DZ Opt`, `FW GLM 5.3 Inp`, `FW Kimi K3 Cd Inp DZ`, `FW NVIDIA Nemotron 3.5 LN In DZ`,
// `Kimi K3.1 Pro Opt- Global`, `FW DS V4.1 Flash Inp - US DZ`.
const FIREWORKS_METER = /^(.+?)(?: (gl|dz))? (cd inp|cd in|inp|in|opt)(?: (dz))?$/i;
const FIREWORKS_SUFFIX = / ?- ?(global|usa? dz)$/i;
const FIREWORKS_KINDS: Record<string, AzurePrice["kind"]> = { "cd inp": "cache_read", "cd in": "cache_read", inp: "input", in: "input", opt: "output" };
const fireworksLabel = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, "");

export function parseFireworksMeter(name: string): ({ label: string } & Omit<AzurePrice, "usd">) | undefined {
  const trimmed = name.trim().replace(TOKEN_UNIT, "").trim();
  const suffix = FIREWORKS_SUFFIX.exec(trimmed);
  const match = FIREWORKS_METER.exec(suffix === null ? trimmed : trimmed.slice(0, suffix.index));
  if (match === null) return undefined;
  const routes = [suffix?.[1], match[2], match[4]].filter((route) => route !== undefined).map((route) => route.toLowerCase());
  if (routes.length > 1) return undefined;
  return {
    label: fireworksLabel(match[1]!),
    kind: FIREWORKS_KINDS[match[3]!.toLowerCase()]!,
    longContext: false,
    tier: "standard",
    global: routes.length === 0 || routes[0] === "gl" || routes[0] === "global",
  };
}

const perMillion = (item: z.infer<typeof PriceItem>) =>
  item.unitOfMeasure === "1M" ? item.unitPrice : item.unitOfMeasure === "1K" ? Number((item.unitPrice * 1000).toFixed(6)) : undefined;

/** Rows per GPT model key. */
export function priceRows(items: z.infer<typeof PriceItem>[]) {
  const byKey = new Map<string, AzurePrice[]>();
  for (const item of items) {
    const usd = item.type === "Consumption" ? perMillion(item) : undefined;
    if (usd === undefined) continue;
    const meter = parseMeter(meterLabel(item));
    if (meter === undefined) continue;
    const { key, ...row } = meter;
    byKey.set(key, [...(byKey.get(key) ?? []), { ...row, usd }]);
  }
  return byKey;
}

/** Rows for each PARTNER_MODELS file. */
export function partnerRows(items: z.infer<typeof PriceItem>[]) {
  const byID = new Map<string, AzurePrice[]>();
  for (const [id, { product, labels }] of Object.entries(PARTNER_MODELS)) {
    const fireworks = product === FIREWORKS;
    const wanted = new Set(labels.map((label) => fireworks ? fireworksLabel(label) : label.toLowerCase()));
    const rows: AzurePrice[] = [];
    for (const item of items) {
      if (item.productName !== product || item.type !== "Consumption") continue;
      const usd = perMillion(item);
      const meter = usd === undefined ? undefined : fireworks ? parseFireworksMeter(meterLabel(item)) : parsePartnerMeter(meterLabel(item));
      if (meter === undefined || !wanted.has(meter.label)) continue;
      const { label: _label, ...row } = meter;
      rows.push({ ...row, usd: usd! });
    }
    if (rows.length > 0) byID.set(id, rows);
  }
  return byID;
}

/** Priced global token meters of the partner products whose label no existing PARTNER_MODELS file lists, one entry per product and label. */
export function unmatchedPartnerLabels(items: z.infer<typeof PriceItem>[], files: string[]) {
  const existing = new Set(files);
  const wanted = new Set(Object.entries(PARTNER_MODELS).filter(([id]) => existing.has(id)).flatMap(([, { product, labels }]) =>
    labels.map((label) => `${product}|${product === FIREWORKS ? fireworksLabel(label) : label.toLowerCase()}`)));
  const unmatched = new Map<string, { product: string; label: string; meters: string[] }>();
  for (const item of items) {
    if (GPT_PRODUCTS.has(item.productName) || item.type !== "Consumption" || perMillion(item) === undefined) continue;
    const name = meterLabel(item);
    const meter = item.productName === FIREWORKS ? parseFireworksMeter(name) : parsePartnerMeter(name);
    if (meter === undefined || !meter.global) continue;
    const key = `${item.productName}|${meter.label}`;
    if (wanted.has(key) || IGNORED_LABELS[item.productName]?.[meter.label] !== undefined) continue;
    if (IGNORED_PREFIXES[item.productName]?.test(meter.label)) continue;
    const entry = unmatched.get(key) ?? { product: item.productName, label: meter.label, meters: [] };
    entry.meters.push(name);
    unmatched.set(key, entry);
  }
  return [...unmatched.values()].sort((a, b) => a.product.localeCompare(b.product) || a.label.localeCompare(b.label));
}

// Global standard-tier prices, which the files publish as their base rate (data-zone ones for data-zone-only models). Flex,
// priority and the data-zone uplift stay as hand-written multipliers, and the 12h cache write (its own meter) isn't read.
export function buildAzureModel(model: AzureModel, authored: ExistingModel): SyncedModel | undefined {
  const pick = (kind: AzurePrice["kind"], longContext: boolean) => {
    const values = [...new Set(model.prices
      .filter((row) => row.kind === kind && row.longContext === longContext && row.tier === "standard" && row.global !== (model.dataZone === true))
      .map((row) => row.usd))];
    return values.length === 1 ? values[0] : undefined;
  };
  const input = pick("input", false);
  const output = pick("output", false);
  if (input === undefined || output === undefined) return undefined;
  const cost = authored.cost ?? ({} as NonNullable<ExistingModel["cost"]>);
  const read = pick("cache_read", false);
  const write = pick("cache_write", false);
  const next = {
    ...cost,
    input,
    output,
    // A listed cache read is a real price, so it's added when the file has none.
    ...(read === undefined ? {} : { cache_read: read }),
    ...(cost.cache_write === undefined || write === undefined ? {} : { cache_write: write }),
  } as Record<string, unknown>;
  if (cost.tiers !== undefined && cost.tiers.length === 1) {
    const tier = cost.tiers[0]!;
    const longInput = pick("input", true);
    const longOutput = pick("output", true);
    if (longInput !== undefined && longOutput !== undefined) {
      const longRead = pick("cache_read", true);
      const longWrite = pick("cache_write", true);
      next.tiers = [{
        ...tier,
        input: longInput,
        output: longOutput,
        ...(tier.cache_read === undefined || longRead === undefined ? {} : { cache_read: longRead }),
        ...(tier.cache_write === undefined || longWrite === undefined ? {} : { cache_write: longWrite }),
      }];
    }
  }
  return { ...authored, cost: next } as SyncedModel;
}

// The price API rate-limits bursts (429), so requests run one at a time and a 429 waits for Retry-After (or backs off)
// up to four times.
async function fetchWithRetry(url: string, attempts = 5): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    const response = await fetch(url);
    if (response.status !== 429 || attempt >= attempts) return response;
    const retryAfter = Number(response.headers.get("retry-after"));
    await Bun.sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter, 60) * 1000 : 2 ** attempt * 1000);
  }
}

async function fetchProduct(product: string) {
  const items: z.infer<typeof PriceItem>[] = [];
  let url: string | null | undefined =
    `${API_BASE}?$filter=${encodeURIComponent(`serviceName eq 'Foundry Models' and productName eq '${product}' and armRegionName eq '${REGION}'`)}`;
  for (let page = 0; url && page < 50; page++) {
    const response = await fetchWithRetry(url);
    if (!response.ok) throw new Error(`Azure prices request failed: ${response.status} ${response.statusText}`);
    const parsed = PricePage.parse(await response.json());
    items.push(...parsed.Items);
    url = parsed.NextPageLink;
  }
  return items;
}

export const azure = {
  id: "azure",
  name: "Azure",
  modelsDir: "providers/azure/models",
  // Prices only, for files that exist. The price list has no model IDs to create or retire models from.
  skipCreates: true,
  trackMissingModels: false,
  deleteMissing: false,
  sourceID(model) {
    return model.unmatched === undefined ? model.id : undefined;
  },
  sourceNotices(models) {
    return models.flatMap(({ unmatched }) => unmatched === undefined
      ? []
      : [`${unmatched.product} has priced token meters no file uses (label "${unmatched.label}": ${unmatched.meters.join(", ")}); add a file and its PARTNER_MODELS entry, or list the label in IGNORED_LABELS.`]);
  },
  skippedNotice() {
    return [];
  },
  missingNotice() {
    return [];
  },
  async fetchModels() {
    const items: z.infer<typeof PriceItem>[] = [];
    for (const product of PRODUCTS) items.push(...await fetchProduct(product));
    const files: string[] = [];
    for await (const file of new Bun.Glob("*.toml").scan(MODELS_DIR)) files.push(file.slice(0, -".toml".length));
    return { items, files };
  },
  parseModels(raw) {
    const { items, files } = raw as { items: z.infer<typeof PriceItem>[]; files: string[] };
    const rows = priceRows(items);
    if (rows.size === 0) throw new Error("Azure prices had no GPT token meters; refusing to sync");
    const partners = partnerRows(items);
    const models: AzureModel[] = files.flatMap((id) => {
      const prices = partners.get(id) ?? (id.startsWith("gpt-") ? rows.get(modelKey(id)) : undefined);
      return prices === undefined ? [] : [{ id, prices, ...(PARTNER_MODELS[id]?.dataZone ? { dataZone: true } : {}) }];
    });
    for (const unmatched of unmatchedPartnerLabels(items, files)) {
      models.push({ id: `meter:${unmatched.product}:${unmatched.label}`, prices: [], unmatched });
    }
    return models;
  },
  translateModel(model, context) {
    const authored = context.authored(model.id);
    if (authored === undefined) return undefined;
    const built = buildAzureModel(model, authored);
    return built === undefined ? undefined : { id: model.id, model: built };
  },
} satisfies SyncProvider<AzureModel>;
