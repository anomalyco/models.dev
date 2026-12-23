import { expect, test } from "bun:test";

import type { ExistingModel } from "../src/sync/index.js";
import { azure, buildAzureModel, modelKey, parseFireworksMeter, parseMeter, parsePartnerMeter, partnerRows, priceRows, unmatchedPartnerLabels } from "../src/sync/providers/azure.js";

test("Azure reduces meter and file names to the same model key", () => {
  expect(["6.1-sol", "61sol", "gpt-6.1-sol"].map(modelKey)).toEqual(["61sol", "61sol", "61sol"]);
  expect(modelKey("61 terra")).toBe(modelKey("gpt-6.1-terra"));
});

test("Azure reads kind, context band, tier and route from a meter", () => {
  expect(parseMeter("6.1-sol LongCo Cd Inp Std Gl")).toEqual({ key: "61sol", kind: "cache_read", longContext: true, tier: "standard", global: true });
  expect(parseMeter("61 terra ShortCo Opt std Gl")).toMatchObject({ key: "61terra", kind: "output", tier: "standard" });
  expect(parseMeter("5.6 luna ShortCo Cd Wr PP DZ")).toMatchObject({ kind: "cache_write", tier: "priority", global: false });
  expect(parseMeter("61sol ShCo Cd Wr 12hr Gl")).toBeUndefined();
  expect(parseMeter("5.4 inp Gl")).toBeUndefined();
});

test("Azure updates global standard prices and the long-context band", () => {
  const item = (skuName: string, unitPrice: number) => ({ productName: "Azure OpenAI GPT6", skuName, unitPrice, unitOfMeasure: "1M", type: "Consumption" });
  const rows = priceRows([
    item("6.1-sol ShortCo Inp Std Gl", 2), item("6.1-sol ShortCo Inp Std DZ", 2.2), item("6.1-sol ShortCo Opt Std Gl", 10),
    item("6.1-sol ShortCo Cd Inp Std Gl", 0.1), item("6.1-sol ShortCo Cd Wr Std Gl", 2.5), item("6.1-sol ShortCo Inp Flex Gl", 1),
    item("6.1-sol LongCo Inp Std Gl", 4), item("6.1-sol LongCo Opt Std Gl", 15), item("6.1-sol LongCo Cd Inp Std Gl", 0.2),
  ]);
  const authored = {
    cost: { input: 9, output: 9, cache_read: 9, cache_write: 9, tiers: [{ tier: { type: "context", size: 272_000 }, input: 9, output: 9, cache_read: 9 }] },
  } as unknown as ExistingModel;
  const built = buildAzureModel({ id: "gpt-6.1-sol", prices: rows.get("61sol")! }, authored) as unknown as ExistingModel;
  expect(built.cost).toEqual({
    input: 2, output: 10, cache_read: 0.1, cache_write: 2.5,
    tiers: [{ tier: { type: "context", size: 272_000 }, input: 4, output: 15, cache_read: 0.2 }],
  });
});

test("Azure reads partner meters by label, kind, route and long-context flag", () => {
  expect(parsePartnerMeter("4.7 Inp glbl L")).toEqual({ label: "4.7", kind: "input", longContext: true, tier: "standard", global: true });
  expect(parsePartnerMeter("K2.7 Code cached DZ")).toMatchObject({ label: "k2.7 code", kind: "cache_read", global: false });
  expect(parsePartnerMeter("V4.1 Flash Output Glbl")).toMatchObject({ label: "v4.1 flash", kind: "output" });
  expect(parsePartnerMeter("Provisioned Managed Global")).toBeUndefined();
});

test("Azure matches partner rows to their file by exact label and converts per-1K prices", () => {
  const item = (skuName: string, unitPrice: number, unitOfMeasure = "1K") => ({ productName: "Azure Deepseek Models", skuName, unitPrice, unitOfMeasure, type: "Consumption" });
  const rows = partnerRows([item("V4 Flash Inp glbl", 0.00019), item("V4 Flash 0731 Inp glbl", 0.00044), item("V4 Flash cached glbl", 0.000028)]);
  expect(rows.get("deepseek-v4-flash")).toEqual([
    { kind: "input", longContext: false, tier: "standard", global: true, usd: 0.19 },
    { kind: "cache_read", longContext: false, tier: "standard", global: true, usd: 0.028 },
  ]);
});

test("Azure prices DeepSeek V4.1 Flash 1017 from its own meters, not V4.1 Flash's", () => {
  const item = (skuName: string, unitPrice: number) => ({ productName: "Azure Deepseek Models", skuName, unitPrice, unitOfMeasure: "1M", type: "Consumption" });
  const rows = partnerRows([
    item("V4.1 Flash1017 In Glbl", 0.3), item("V4.1 Flash1017 cached Glbl", 0.006), item("V4.1 Flash1017 Opt Glbl", 1.2),
    item("V4.1Flash 1017 Inp DZ", 0.33), item("V4.1 Flash Input Glbl", 0.9),
  ]);
  const built = buildAzureModel({ id: "deepseek-v4.1-flash-1017", prices: rows.get("deepseek-v4.1-flash-1017")! }, { cost: { input: 9, output: 9 } } as unknown as ExistingModel) as unknown as ExistingModel;
  expect(built.cost).toEqual({ input: 0.3, output: 1.2, cache_read: 0.006 });
  expect(rows.get("deepseek-v4.1-flash")).toEqual([{ kind: "input", longContext: false, tier: "standard", global: true, usd: 0.9 }]);
});

test("Azure reads GPT-6.2's ShCo/LoCo meters but not its 12-hour cache writes", () => {
  expect(parseMeter("6.2-sol LoCo Cd Inp Std Gl")).toEqual({ key: "62sol", kind: "cache_read", longContext: true, tier: "standard", global: true });
  expect(parseMeter("6.2-astra ShCo Opt Std Gl")).toMatchObject({ key: "62astra", kind: "output", longContext: false, tier: "standard" });
  expect(parseMeter("6.2 astra ShCo Cd Wr 12hr Gl")).toBeUndefined();
  expect(parseMeter("6.3 astra ShortCo Inp Std Gl 1M Tokens")).toEqual({ key: "63astra", kind: "input", longContext: false, tier: "standard", global: true });
  expect(parseMeter("6.3 astra ShCo Cd Wr 12hr Std Gl 1M Tokens")).toBeUndefined();
});

test("Azure resolves GPT-6.3 Astra from meterName when skuName is a reused placeholder, without misattributing to the placeholder key", () => {
  // eastus2 rows from https://prices.azure.com/api/retail/prices, product Azure OpenAI GPT6 (2026-12-21).
  const item = (skuName: string, unitPrice: number, meterName?: string) => ({
    productName: "Azure OpenAI GPT6",
    skuName,
    ...(meterName === undefined ? {} : { meterName }),
    unitPrice,
    unitOfMeasure: "1M",
    type: "Consumption",
  });
  const rows = priceRows([
    item("61 terra ShortCo Inp Flex Gl", 8, "6.3 astra ShortCo Inp Std Gl 1M Tokens"),
    item("61 terra ShortCo Opt Flex Gl", 40, "6.3 astra ShortCo Opt Std Gl 1M Tokens"),
    item("61 terra ShortCo Cd Inp Flex Gl", 0.4, "6.3 astra ShortCo Cd Inp Std Gl 1M Tokens"),
    item("61 terra ShortCo Cd Wr Flex Gl", 10, "6.3 astra ShortCo Cd Wr Std Gl 1M Tokens"),
    item("61 terra ShortCo Inp Flex DZ", 8.8, "6.3 astra ShortCo Inp Std DZ 1M Tokens"),
    item("61 terra LongCo Inp Flex Gl", 16, "6.3 astra LongCo Inp Std Gl 1M Tokens"),
    item("61 terra LongCo Opt Flex Gl", 60, "6.3 astra LongCo Opt Std Gl 1M Tokens"),
    item("61 terra LongCo Cd Inp Flex Gl", 0.8, "6.3 astra LongCo Cd Inp Std Gl 1M Tokens"),
    item("61 terra LongCo Cd Wr Flex Gl", 20, "6.3 astra LongCo Cd Wr Std Gl 1M Tokens"),
    // 12hr cache writes reuse 6-astraMI Flex DZ skuNames; must be ignored rather than falling back to skuName.
    item("6-astraMI ShCo Cd Inp Flex DZ", 20, "6.3 astra ShCo Cd Wr 12hr Std Gl 1M Tokens"),
    item("6-astraMI LoCo Cd Inp Flex DZ", 40, "6.3 astra LoCo Cd Wr 12hr Std Gl 1M Tokens"),
    // Real 6.1-terra standard rows (with matching meterName, omitted meterName, or blank placeholder meterName).
    item("61 terra ShortCo Inp Std Gl", 1, "61 terra ShortCo Inp Std Gl 1M Tokens"),
    item("61 terra ShortCo Opt Std Gl", 5),
    item("61 terra ShortCo Cd Inp Std Gl", 0.05, "- 1M Tokens"),
  ]);
  expect(rows.has("6astrami")).toBe(false);
  expect(rows.get("61terra")).toEqual([
    { kind: "input", longContext: false, tier: "standard", global: true, usd: 1 },
    { kind: "output", longContext: false, tier: "standard", global: true, usd: 5 },
    { kind: "cache_read", longContext: false, tier: "standard", global: true, usd: 0.05 },
  ]);
  const authored = {
    cost: { input: 9, output: 9, cache_read: 9, cache_write: 9, tiers: [{ tier: { type: "context", size: 272_000 }, input: 9, output: 9, cache_read: 9, cache_write: 9 }] },
  } as unknown as ExistingModel;
  const built = buildAzureModel({ id: "gpt-6.3-astra", prices: rows.get("63astra")! }, authored) as unknown as ExistingModel;
  expect(built.cost).toEqual({
    input: 8, output: 40, cache_read: 0.4, cache_write: 10,
    tiers: [{ tier: { type: "context", size: 272_000 }, input: 16, output: 60, cache_read: 0.8, cache_write: 20 }],
  });
});

test("Azure prices Kimi K2.5 from its Thinking and cached meters", () => {
  const item = (skuName: string, unitPrice: number) => ({ productName: "Azure Kimi", skuName, unitPrice, unitOfMeasure: "1K", type: "Consumption" });
  const rows = partnerRows([item("K2.5 Thinking Inp glbl", 0.0006), item("K2.5 cached glbl", 0.0001), item("K2.5 Thinking Outp glbl", 0.003), item("K2.6 Thinking Inp glbl", 0.00095)]);
  const built = buildAzureModel({ id: "kimi-k2.5", prices: rows.get("kimi-k2.5")! }, { cost: { input: 9, output: 9 } } as unknown as ExistingModel) as unknown as ExistingModel;
  expect(built.cost).toEqual({ input: 0.6, output: 3, cache_read: 0.1 });
});

test("Azure prices Kimi K3.1 Pro including the cached meter that drops Pro", () => {
  const item = (skuName: string, unitPrice: number) => ({ productName: "Azure Kimi", skuName, unitPrice, unitOfMeasure: "1M", type: "Consumption" });
  const rows = partnerRows([item("Kimi 3.1 Pro Inp Glbl", 2.3), item("Kimi 3.1 Cached Inp Glbl", 0.23), item("Kimi 3.1 Pro Outp Glbl", 11.5), item("Kimi 3.1 Pro Inp DZ", 2.53)]);
  const built = buildAzureModel({ id: "kimi-k3.1-pro", prices: rows.get("kimi-k3.1-pro")! }, { cost: { input: 9, output: 9 } } as unknown as ExistingModel) as unknown as ExistingModel;
  expect(built.cost).toEqual({ input: 2.3, output: 11.5, cache_read: 0.23 });
});

test("Azure prices both Grok 4.20 files from the Grok 4.2 meters, not Grok 4.1", () => {
  const item = (skuName: string, unitPrice: number) => ({ productName: "Azure Grok Models", skuName, unitPrice, unitOfMeasure: "1K", type: "Consumption" });
  const rows = partnerRows([item("Grok 4.2 Inp glbl", 0.00125), item("Grok 4.2 Outp glbl", 0.0025), item("Grok 4.2 Inp Dzone", 0.001375), item("Grok 4.1 Inp Glbl", 0.0002)]);
  for (const id of ["grok-4-20-reasoning", "grok-4-20-non-reasoning"]) {
    const built = buildAzureModel({ id, prices: rows.get(id)! }, { cost: { input: 2, output: 6 } } as unknown as ExistingModel) as unknown as ExistingModel;
    expect(built.cost).toEqual({ input: 1.25, output: 2.5 });
  }
});

test("Azure reads Fireworks meters with the route before, after or as a suffix", () => {
  expect(parseFireworksMeter("FW DS-V4.1-Flash Gl Cd Inp")).toEqual({ label: "fwdsv41flash", kind: "cache_read", longContext: false, tier: "standard", global: true });
  expect(parseFireworksMeter("FW DS V4.1 Flash Inp - US DZ")).toMatchObject({ label: "fwdsv41flash", kind: "input", global: false });
  expect(parseFireworksMeter("FW GLM 5.3 Inp")).toMatchObject({ label: "fwglm53", kind: "input", global: true });
  expect(parseFireworksMeter("FW GLM 5.3 DZ Opt")).toMatchObject({ label: "fwglm53", kind: "output", global: false });
  expect(parseFireworksMeter("FW Kimi K3 Cd Inp DZ")).toMatchObject({ label: "fwkimik3", kind: "cache_read", global: false });
  expect(parseFireworksMeter("Kimi K3.1 Pro Opt- Global")).toMatchObject({ label: "kimik31pro", kind: "output", global: true });
  expect(parseFireworksMeter("Kimi K3.1 Pro Cd inp - Global")).toMatchObject({ label: "kimik31pro", kind: "cache_read", global: true });
  expect(parseFireworksMeter("FW NVIDIA Nemotron 3.5 LN Cd In DZ")).toMatchObject({ label: "fwnvidianemotron35ln", kind: "cache_read", global: false });
  expect(parseFireworksMeter("FW Kimi K3.1 Pro Inp - USA DZ 1M Tokens")).toEqual({ label: "fwkimik31pro", kind: "input", longContext: false, tier: "standard", global: false });
  expect(parseFireworksMeter("FW GLM 5.4 Cd Inp- Global 1M Tokens")).toEqual({ label: "fwglm54", kind: "cache_read", longContext: false, tier: "standard", global: true });
  expect(parseFireworksMeter("Provisioned Managed Global")).toBeUndefined();
  expect(parseFireworksMeter("FW MiniMax 3 Outp DZ")).toBeUndefined();
});

test("Azure prices Fireworks models from real meters, data-zone-only ones from their data-zone rows", () => {
  // eastus2 rows from https://prices.azure.com/api/retail/prices, product Azure Fireworks Models (2026-11-27).
  const item = (skuName: string, unitPrice: number, unitOfMeasure = "1K") => ({ productName: "Azure Fireworks Models", skuName, unitPrice, unitOfMeasure, type: "Consumption" });
  const rows = partnerRows([
    item("FW DS-V4.1-Flash Gl Inp", 0.000375), item("FW DS-V4.1-Flash Gl Cd Inp", 0.000008), item("FW DS-V4.1-Flash Gl Opt", 0.0015),
    item("FW DS V4.1 Flash Inp - US DZ", 0.45, "1M"), item("FW DS V4.1 Flash Cd Inp - US DZ", 0.009, "1M"), item("FW DS V4.1 Flash Opt - US DZ", 1.8, "1M"),
    item("FW GLM 5.3 Inp", 0.00175), item("FW GLM 5.3 Cd Inp", 0.000325), item("FW GLM 5.3 Opt", 0.0055), item("FW GLM 5.3 DZ Inp", 0.0021),
    item("FW GLM-5.3-Flash Gl Inp", 0.000188), item("FW GLM-5.3-Flash Gl Cd Inp", 0.000038), item("FW GLM-5.3-Flash Gl Opt", 0.000625),
    item("GLM 5.3 Flash Inp - US DZ", 0.225, "1M"),
    item("FW Kimi-K3 Gl Inp", 0.003), item("FW Kimi-K3 Gl Cd Inp", 0.0003), item("FW Kimi-K3 Gl Opt", 0.015), item("FW Kimi K3 Inp DZ", 0.0033),
    item("Kimi K3.1 Pro Inp - Global", 2.5, "1M"), item("Kimi K3.1 Pro Cd inp - Global", 0.25, "1M"), item("Kimi K3.1 Pro Opt- Global", 12.5, "1M"),
    item("Kimi K3.1 Pro Inp - US DZ", 3, "1M"),
    item("FW NVIDIA Nemotron 3U Inp DZ", 0.00066), item("FW NVIDIA Nemotron 3U Cd Inp DZ", 0.00013), item("FW NVIDIA Nemotron 3U Opt DZ", 0.00264),
    item("FW NVIDIA Nemotron 3.5 LN In DZ", 0.00006), item("FW NVIDIA Nemotron 3.5 LN Cd In DZ", 0.00001), item("FW NVIDIA Nemotron 3.5 LN Opt DZ", 0.00022),
  ]);
  const expected: Record<string, { input: number; output: number; cache_read: number }> = {
    "fw-deepseek-v4.1-flash": { input: 0.375, output: 1.5, cache_read: 0.008 },
    "fw-glm-5.3": { input: 1.75, output: 5.5, cache_read: 0.325 },
    "fw-glm-5.3-flash": { input: 0.188, output: 0.625, cache_read: 0.038 },
    "fw-kimi-k3": { input: 3, output: 15, cache_read: 0.3 },
    "fw-kimi-k3.1-pro": { input: 2.5, output: 12.5, cache_read: 0.25 },
    "fw-nemotron-3-ultra-nvfp4": { input: 0.66, output: 2.64, cache_read: 0.13 },
    "fw-nemotron-lightning-3.5-30b-a3b": { input: 0.06, output: 0.22, cache_read: 0.01 },
  };
  for (const [id, cost] of Object.entries(expected)) {
    const dataZone = id.startsWith("fw-nemotron");
    const built = buildAzureModel({ id, prices: rows.get(id)!, dataZone }, { cost: { input: 9, output: 9 } } as unknown as ExistingModel) as unknown as ExistingModel;
    expect(built.cost).toEqual(cost);
  }
});

test("Azure reads MAI's Cd Input and Cd Inp cached meters", () => {
  expect(parsePartnerMeter("Code 1.1 Flash Cd Input glbl")).toEqual({ label: "code 1.1 flash", kind: "cache_read", longContext: false, tier: "standard", global: true });
  expect(parsePartnerMeter("MAI-Thinking-1 Cd Inp glbl")).toMatchObject({ label: "mai-thinking-1", kind: "cache_read", global: true });
  expect(parsePartnerMeter("MAI-Thinking-1 Inp glbl")).toMatchObject({ label: "mai-thinking-1", kind: "input" });
});

test("Azure prices the Mistral, Grok 4.3 and DeepSeek V4 Flash 0731 files from their own meters", () => {
  // eastus2 rows from https://prices.azure.com/api/retail/prices (2026-12-15).
  const item = (productName: string, skuName: string, unitPrice: number) => ({ productName, skuName, unitPrice, unitOfMeasure: "1K", type: "Consumption" });
  const mistral = (skuName: string, unitPrice: number) => item("Azure Mistral Models", skuName, unitPrice);
  const grok = (skuName: string, unitPrice: number) => item("Azure Grok Models", skuName, unitPrice);
  const deepseek = (skuName: string, unitPrice: number) => item("Azure Deepseek Models", skuName, unitPrice);
  const rows = partnerRows([
    mistral("Large 3 Inp glbl", 0.0005), mistral("Large 3 Outp glbl", 0.0015), mistral("Large 3 Inp Dzone", 0.00055),
    mistral("Large 4 Inp Glbl", 0.0007), mistral("Large 4 Cached Glbl", 0.00007), mistral("Large 4 Outp Glbl", 0.0021), mistral("Large 4 Inp DZ", 0.00077),
    mistral("MM3.5 Inp glbl", 0.0015), mistral("MM3.5 Outp glbl", 0.0075), mistral("Codestral Inp glbl", 0.0003), mistral("Codestral Outp glbl", 0.0009),
    grok("4.3 Inp Glbl", 0.00125), grok("4.3 Cached Inp Glbl", 0.0002), grok("4.3 Outp Glbl", 0.0025),
    grok("4.3 Inp Glbl L", 0.0025), grok("4.3 Cached Inp Glbl L", 0.0004), grok("4.3 Outp Glbl L", 0.005), grok("4.3 Inp DZ", 0.001375),
    deepseek("V4 Flash 0731 Inp glbl", 0.00044), deepseek("V4 Flash 0731 cached glbl", 0.000014), deepseek("V4 Flash 0731 Outp glbl", 0.00132),
    deepseek("V4 Flash Inp glbl", 0.00019),
  ]);
  const build = (id: string, authored: object): unknown => (buildAzureModel({ id, prices: rows.get(id)! }, authored as ExistingModel) as unknown as ExistingModel).cost;
  expect(build("mistral-large-3", { cost: { input: 9, output: 9 } })).toEqual({ input: 0.5, output: 1.5 });
  expect(build("mistral-large-4-latest", { cost: { input: 9, output: 9 } })).toEqual({ input: 0.7, output: 2.1, cache_read: 0.07 });
  expect(build("mistral-medium-3-5", { cost: { input: 9, output: 9 } })).toEqual({ input: 1.5, output: 7.5 });
  expect(build("codestral-2501", { cost: { input: 9, output: 9 } })).toEqual({ input: 0.3, output: 0.9 });
  expect(build("deepseek-v4-flash-0731", { cost: { input: 9, output: 9 } })).toEqual({ input: 0.44, output: 1.32, cache_read: 0.014 });
  const tier = { type: "context", size: 200_000 };
  expect(build("grok-4.3", { cost: { input: 9, output: 9, cache_read: 9, tiers: [{ tier, input: 9, output: 9, cache_read: 9 }] } })).toEqual({
    input: 1.25, output: 2.5, cache_read: 0.2, tiers: [{ tier, input: 2.5, output: 5, cache_read: 0.4 }],
  });
});

test("Azure reports priced global token meters no file uses, but not ignored, image or data-zone-only ones", () => {
  const item = (productName: string, skuName: string, unitPrice = 1, unitOfMeasure = "1M") => ({ productName, skuName, unitPrice, unitOfMeasure, type: "Consumption" });
  const items = [
    item("MAI Models", "MAI-Thinking-1 Inp glbl", 2), item("MAI Models", "MAI-Thinking-1 Cd Inp glbl", 0.2), item("MAI Models", "MAI-Thinking-1 Opt glbl", 8),
    item("MAI Models", "Image 2.6 Text Input Glbl", 5), item("MAI Models", "Img 2.6 Flash Text In Glbl", 1.75), item("MAI Models", "Provisioned Managed Global", 1, "1/Hour"),
    item("MAI Models", "MAI-Cyber-1-Flash Inp glbl", 0.6), item("MAI Models", "MAI-Code-2-Flash Inp glbl", 0.05),
    item("MAI Models", "Cyber 1.1 Inp glbl"), item("MAI Models", "Cyber-2-Flash Input glbl"),
    item("Azure Mistral Models", "Large 4 Inp Glbl", 0.7), item("Azure Mistral Models", "Large 5 Inp Glbl", 1),
    item("Azure Grok Models", "Grok-4 Inp glbl", 0.003, "1K"), item("Azure Grok Models", "4.8 Inp Glbl L", 4),
    item("Azure Deepseek Models", "R1 Inp glbl", 0.00135, "1K"),
    item("Azure Fireworks Models", "FW MiniMax 3 Inp DZ", 0.00033, "1K"), item("Azure Fireworks Models", "FW GLM 5.3 Inp", 0.00175, "1K"),
    item("Azure OpenAI GPT6", "6.1-sol ShortCo Inp Std Gl", 2),
  ];
  const files = ["mistral-large-4-latest", "fw-glm-5.3"];
  expect(unmatchedPartnerLabels(items, files)).toEqual([
    { product: "Azure Grok Models", label: "4.8", meters: ["4.8 Inp Glbl L"] },
    { product: "Azure Mistral Models", label: "large 5", meters: ["Large 5 Inp Glbl"] },
    { product: "MAI Models", label: "mai-thinking-1", meters: ["MAI-Thinking-1 Inp glbl", "MAI-Thinking-1 Cd Inp glbl", "MAI-Thinking-1 Opt glbl"] },
  ]);
  expect(unmatchedPartnerLabels(items, [])).toContainEqual({ product: "Azure Mistral Models", label: "large 4", meters: ["Large 4 Inp Glbl"] });
  const models = azure.parseModels({ items: [...items], files }).filter((model) => model.unmatched !== undefined);
  expect(models.map((model) => azure.sourceID(model))).toEqual([undefined, undefined, undefined]);
  expect(azure.sourceNotices(models)).toEqual([
    'Azure Grok Models has priced token meters no file uses (label "4.8": 4.8 Inp Glbl L); add a file and its PARTNER_MODELS entry, or list the label in IGNORED_LABELS.',
    'Azure Mistral Models has priced token meters no file uses (label "large 5": Large 5 Inp Glbl); add a file and its PARTNER_MODELS entry, or list the label in IGNORED_LABELS.',
    'MAI Models has priced token meters no file uses (label "mai-thinking-1": MAI-Thinking-1 Inp glbl, MAI-Thinking-1 Cd Inp glbl, MAI-Thinking-1 Opt glbl); add a file and its PARTNER_MODELS entry, or list the label in IGNORED_LABELS.',
  ]);
});

test("Azure resolves partner and Fireworks meters from meterName when skuName is a placeholder", () => {
  // eastus2 rows from https://prices.azure.com/api/retail/prices, product Azure Fireworks Models (2026-12-22).
  const item = (productName: string, skuName: string, unitPrice: number, meterName?: string) => ({
    productName,
    skuName,
    ...(meterName === undefined ? {} : { meterName }),
    unitPrice,
    unitOfMeasure: "1M",
    type: "Consumption",
  });
  const items = [
    // Placeholder skuNames with real Fireworks meterNames (including USA DZ suffix).
    item("Azure Fireworks Models", "Fireworks Model al", 2.5, "FW Kimi K3.1 Pro Inp - USA DZ 1M Tokens"),
    item("Azure Fireworks Models", "Fireworks Model am", 0.25, "FW Kimi K3.1 Pro Cd inp - USA DZ 1M Tokens"),
    item("Azure Fireworks Models", "Fireworks Model an", 12.5, "FW Kimi K3.1 Pro Opt - USA DZ 1M Tokens"),
    item("Azure Fireworks Models", "Kimi K3.1 Pro Inp - Global", 2.5, "Kimi K3.1 Pro Inp - Global 1M Tokens"),
    item("Azure Fireworks Models", "Kimi K3.1 Pro Opt- Global", 12.5, "Kimi K3.1 Pro Opt- Global 1M Tokens"),
    // Held/unlisted Fireworks meters should be suppressed via IGNORED_LABELS.
    item("Azure Fireworks Models", "Fireworks Model bc", 1.4, "FW GLM 5.4 Inp - Global 1M Tokens"),
    item("Azure Fireworks Models", "Fireworks Model bd", 0.18, "FW GLM 5.4 Cd Inp- Global 1M Tokens"),
    item("Azure Fireworks Models", "Fireworks Model be", 4.4, "FW GLM 5.4 Opt - Global 1M Tokens"),
    // A truly new placeholder-sku Fireworks model and partner model should surface by real meterName.
    item("Azure Fireworks Models", "Fireworks Model zz", 0.9, "FW NewModel 2 Inp - Global 1M Tokens"),
    item("Azure Mistral Models", "Mistral Model zz", 0.8, "Large 6 Inp Glbl Tokens"),
    // Placeholder meterName "-" falls back to skuName.
    item("Azure Deepseek Models", "V4.1 Flash Input Glbl", 0.3, "- 1M Tokens"),
  ];
  const rows = partnerRows(items);
  expect(rows.get("fw-kimi-k3.1-pro")).toEqual([
    { kind: "input", longContext: false, tier: "standard", global: false, usd: 2.5 },
    { kind: "cache_read", longContext: false, tier: "standard", global: false, usd: 0.25 },
    { kind: "output", longContext: false, tier: "standard", global: false, usd: 12.5 },
    { kind: "input", longContext: false, tier: "standard", global: true, usd: 2.5 },
    { kind: "output", longContext: false, tier: "standard", global: true, usd: 12.5 },
  ]);
  expect(rows.get("deepseek-v4.1-flash")).toEqual([
    { kind: "input", longContext: false, tier: "standard", global: true, usd: 0.3 },
  ]);
  expect(unmatchedPartnerLabels(items, ["fw-kimi-k3.1-pro", "deepseek-v4.1-flash"])).toEqual([
    { product: "Azure Fireworks Models", label: "fwnewmodel2", meters: ["FW NewModel 2 Inp - Global"] },
    { product: "Azure Mistral Models", label: "large 6", meters: ["Large 6 Inp Glbl"] },
  ]);
});
