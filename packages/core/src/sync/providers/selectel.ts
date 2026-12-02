import { z } from "zod";

import type { ExistingModel, SyncProvider, SyncedModel } from "../index.js";
import { modelMetadata } from "./openrouter.js";

const MODELS_ENDPOINT = "https://api.selectel.ru/aig/v1/models";
const USD_RUB_ENDPOINT = "https://www.cbr.ru/scripts/XML_daily.asp";
const MODEL_ID = "deepseek/deepseek-v4.1-flash-1017";

const Price = z.string().regex(/^\d+(?:\.\d+)?$/);
const CatalogModel = z.object({ id: z.string().min(1) }).passthrough();
const Catalog = z.object({ data: z.array(CatalogModel).min(1) }).passthrough().refine(
  ({ data }) => new Set(data.map((model) => model.id)).size === data.length,
  "Selectel returned duplicate model IDs",
);
const SelectelModel = z.object({
  id: z.literal(MODEL_ID),
  context_window: z.number().int().positive(),
  max_output: z.number().int().positive(),
  pricing: z.object({
    prompt: Price,
    completion: Price,
    input_cache_read: Price.optional(),
  }).passthrough(),
}).passthrough();

export function parseUsdRubRate(xml: string) {
  const date = /<ValCurs\s+Date="(\d{2})\.(\d{2})\.(\d{4})"/.exec(xml);
  const usd = /<Valute\b[^>]*>(?:(?!<\/Valute>).)*?<CharCode>USD<\/CharCode>(?:(?!<\/Valute>).)*?<VunitRate>([\d,]+)<\/VunitRate>(?:(?!<\/Valute>).)*?<\/Valute>/.exec(xml);
  if (date === null || usd === null) throw new Error("Bank of Russia response did not contain the dated USD rate");
  const rate = Number(usd[1]!.replace(",", "."));
  if (!Number.isFinite(rate) || rate <= 0) throw new Error("Bank of Russia returned an invalid USD rate");
  return { date: date[3] + "-" + date[2] + "-" + date[1], rate };
}

export function rubPerTokenToUsdPerMillion(price: string, usdRub: number) {
  return Number((Number(price) * 1_000_000 / usdRub).toPrecision(12));
}

export async function fetchSelectelModels(fetcher: typeof fetch = fetch, apiKey = process.env.SELECTEL_API_KEY) {
  if (!apiKey) throw new Error("Selectel sync requires SELECTEL_API_KEY");
  const [catalogResponse, rateResponse] = await Promise.all([
    fetcher(MODELS_ENDPOINT, {
      headers: { Authorization: "Bearer " + apiKey, Accept: "application/json" },
      signal: AbortSignal.timeout(30_000),
    }),
    fetcher(USD_RUB_ENDPOINT, { signal: AbortSignal.timeout(30_000) }),
  ]);
  if (!catalogResponse.ok) throw new Error("Selectel catalog request failed: " + catalogResponse.status + " " + catalogResponse.statusText);
  if (!rateResponse.ok) throw new Error("Bank of Russia USD rate request failed: " + rateResponse.status + " " + rateResponse.statusText);
  return { catalog: await catalogResponse.json(), rate: parseUsdRubRate(await rateResponse.text()) };
}

type SelectelModel = z.infer<typeof SelectelModel>;

export const selectel = {
  id: "selectel",
  name: "Selectel AI Router",
  modelsDir: "providers/selectel/models",
  skipCreates: true,
  deleteMissing: false,
  trackMissingModels: false,
  authoritativeHeaders: true,
  fetchModels: fetchSelectelModels,
  parseModels(raw) {
    const { catalog: rawCatalog, rate } = raw as { catalog: unknown; rate: ReturnType<typeof parseUsdRubRate> };
    const catalog = Catalog.parse(rawCatalog);
    const row = catalog.data.find((model) => model.id === MODEL_ID);
    if (row === undefined) throw new Error("Selectel no longer lists " + MODEL_ID + "; retaining its authored catalog entry");
    return [{ ...SelectelModel.parse(row), rate }];
  },
  translateModel({ rate, ...model }, context): { id: string; model: SyncedModel; header: string } | undefined {
    const authored = context.authored(model.id);
    if (authored === undefined) return undefined;
    const cacheRead = model.pricing.input_cache_read === undefined
      ? undefined
      : rubPerTokenToUsdPerMillion(model.pricing.input_cache_read, rate.rate);
    const baseLimit = authored.base_model === undefined
      ? undefined
      : modelMetadata(authored.base_model).limit as { context?: number; output?: number } | undefined;
    const output = Math.min(model.max_output, model.context_window);
    const synced: ExistingModel = {
      ...authored,
      cost: {
        ...authored.cost,
        input: rubPerTokenToUsdPerMillion(model.pricing.prompt, rate.rate),
        output: rubPerTokenToUsdPerMillion(model.pricing.completion, rate.rate),
        cache_read: cacheRead,
      },
      limit: {
        ...authored.limit,
        context: model.context_window === baseLimit?.context ? undefined : model.context_window,
        output: output === baseLimit?.output ? undefined : output,
      },
    };
    return {
      id: model.id,
      model: synced as SyncedModel,
      header: [
        "# Prices and limits are refreshed from Selectel's authenticated /aig/v1/models catalog.",
        "# Selectel prices are RUB per token; this sync converts them to USD per million tokens using the dated CBR USD rate.",
        "# CBR rate: " + rate.date + ", 1 USD = " + rate.rate + " RUB. Only " + MODEL_ID + " is synced from Selectel's catalog.",
        "# Reasoning controls and response compatibility are documented in the Selectel AI Router quick start and release notes.",
        "# https://docs.selectel.ru/ai-router/quickstart/",
        "# https://docs.selectel.ru/ai-router/release-notes/",
        "# https://docs.selectel.ru/ai-router/about/payment/",
        "# https://www.cbr.ru/scripts/XML_daily.asp",
      ].join("\n") + "\n",
    };
  },
} satisfies SyncProvider<SelectelModel & { rate: ReturnType<typeof parseUsdRubRate> }>;
