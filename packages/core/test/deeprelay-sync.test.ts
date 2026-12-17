import { afterAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { groups, providers, syncProvider, type ExistingModel, type SyncProvider } from "../src/sync/index.js";
import { MissingReasoningOptionsError } from "../src/sync/missing-reasoning-options.js";
import {
  basePrices,
  buildDeeprelayModel,
  deeprelay,
  fetchDeeprelayModels,
  offPeakConditions,
  offPeakNotices,
  parseDeeprelayModels,
  type DeeprelayModel,
} from "../src/sync/providers/deeprelay.js";

const PARAMS = ["model", "messages", "tools", "tool_choice", "response_format", "structured_outputs", "reasoning_effort", "vision"];
const WINDOWS = [
  { start: "01:00", end: "04:00", days: [1, 2, 3, 4, 5] },
  { start: "06:00", end: "10:00", days: [1, 2, 3, 4, 5] },
];

// Trimmed from GET https://api.deeprelay.ai/v1/models (2026-12-01).
function row(overrides: Partial<DeeprelayModel> = {}): DeeprelayModel {
  return {
    id: "deeprelay/kimi-k3",
    modality: "chat",
    status: "active",
    context_length: 1_048_576,
    max_completion_tokens: 131_072,
    supported_parameters: PARAMS,
    pricing: {
      input_per_1m_tokens_cents: 300,
      output_per_1m_tokens_cents: 1500,
      cached_input_per_1m_tokens_cents: 30,
      cached_input_per_1m_tokens_microcents: 30_000_000,
      per_search_microcents: 200_000,
    },
    web_search: true,
    ...overrides,
  };
}

function peakRow(overrides: Partial<DeeprelayModel> = {}): DeeprelayModel {
  return row({
    id: "deeprelay/deepseek-v4.1-flash",
    max_completion_tokens: 393_216,
    pricing: {
      input_per_1m_tokens_cents: 12,
      output_per_1m_tokens_cents: 48,
      cached_input_per_1m_tokens_microcents: 240_000,
      per_search_microcents: 200_000,
      peak_windows_utc: WINDOWS,
      peak: {
        input_per_1m_tokens_cents: 12,
        input_per_1m_tokens_microcents: 12_000_000,
        cached_input_per_1m_tokens_microcents: 240_000,
        output_per_1m_tokens_cents: 48,
        output_per_1m_tokens_microcents: 48_000_000,
      },
      off_peak: {
        input_per_1m_tokens_cents: 6,
        input_per_1m_tokens_microcents: 6_000_000,
        cached_input_per_1m_tokens_microcents: 120_000,
        output_per_1m_tokens_cents: 24,
        output_per_1m_tokens_microcents: 24_000_000,
      },
    },
    ...overrides,
  });
}

const authored: ExistingModel = {
  base_model: "moonshotai/kimi-k3",
  reasoning_options: [{ type: "effort", values: ["low", "high"] }],
  interleaved: { field: "reasoning_content" },
  structured_output: true,
  limit: { output: 131_072 } as ExistingModel["limit"],
  cost: { input: 3, output: 15, cache_read: 0.3 },
};

const existing: ExistingModel = {
  ...authored,
  name: "Kimi K3",
  reasoning: true,
  tool_call: true,
  attachment: true,
  modalities: { input: ["text", "image"], output: ["text"] },
  limit: { context: 1_048_576, output: 131_072 },
};

test("deeprelay sync is registered for direct runs and never creates files", () => {
  expect(providers.deeprelay).toBe(deeprelay);
  expect(groups.direct).toContain("deeprelay");
  expect(deeprelay.skipCreates).toBe(true);
  expect((deeprelay as SyncProvider<any>).deleteMissing).toBeUndefined();
});

test("fetches with the API key and requires one", async () => {
  let headers: RequestInit["headers"];
  const fetcher = (async (_url: string, init?: RequestInit) => {
    headers = init?.headers;
    return Response.json({ object: "list", data: [row()] });
  }) as unknown as typeof fetch;
  await fetchDeeprelayModels("test-key", fetcher);
  expect(headers).toEqual({ Authorization: "Bearer test-key" });
  await expect(fetchDeeprelayModels("", fetcher)).rejects.toThrow("DEEPRELAY_API_KEY");
  await expect(fetchDeeprelayModels(undefined, fetcher)).rejects.toThrow("DEEPRELAY_API_KEY");
  const failing = (async () => new Response("no", { status: 401, statusText: "Unauthorized" })) as unknown as typeof fetch;
  await expect(fetchDeeprelayModels("test-key", failing)).rejects.toThrow("401");
});

test("refuses a catalog without chat models or with duplicate IDs", () => {
  expect(parseDeeprelayModels({ data: [row(), row({ id: "deeprelay/flux-3", modality: "video" })] })).toHaveLength(2);
  expect(() => parseDeeprelayModels({ data: [] })).toThrow("no active chat models");
  expect(() => parseDeeprelayModels({ data: [row({ modality: "image" })] })).toThrow("no active chat models");
  expect(() => parseDeeprelayModels({ data: [row(), row()] })).toThrow("twice");
});

test("base prices are the peak rates and prefer exact microcents", () => {
  expect(basePrices(row().pricing!)).toEqual({ input: 3, output: 15, cacheRead: 0.3 });
  expect(basePrices(peakRow().pricing!)).toEqual({ input: 0.12, output: 0.48, cacheRead: 0.0024 });
  // Microcents win over the rounded cents field.
  expect(basePrices({ input_per_1m_tokens_cents: 1, input_per_1m_tokens_microcents: 1_325_600, output_per_1m_tokens_cents: 2 }))
    .toEqual({ input: 0.013256, output: 0.02, cacheRead: undefined });
});

test("syncs catalog fields and keeps authored reasoning controls", () => {
  const { model, v2Set } = buildDeeprelayModel(
    row({ context_length: 262_144, max_completion_tokens: 65_536, pricing: { ...row().pricing!, input_per_1m_tokens_cents: 250, cached_input_per_1m_tokens_microcents: 25_000_000 } }),
    existing,
    { capabilities: { cache: { implicit: true } } },
  );
  expect(model).toMatchObject({
    base_model: "moonshotai/kimi-k3",
    reasoning_options: [{ type: "effort", values: ["low", "high"] }],
    interleaved: { field: "reasoning_content" },
    structured_output: true,
    limit: { context: 262_144, output: 65_536 },
    cost: { input: 2.5, output: 15, cache_read: 0.25 },
  });
  // Authored cache details stay; web search is $2 per 1,000 searches.
  expect(v2Set).toEqual({ "cost.web_search": { price: 2 } });
});

test("drops capabilities the catalog no longer lists", () => {
  const { model, v2Set } = buildDeeprelayModel(
    row({ supported_parameters: ["model", "messages"], web_search: false, pricing: { input_per_1m_tokens_cents: 300, output_per_1m_tokens_cents: 1500 } }),
    existing,
    { capabilities: { cache: { implicit: true } } },
  );
  expect(model).toMatchObject({ tool_call: false, structured_output: false, attachment: false, modalities: { input: ["text"] } });
  expect(model.cost?.cache_read).toBeUndefined();
  expect(v2Set).toEqual({ "cost.web_search": undefined, modalities: { input: ["text"], output: ["text"] } });
});

test("adds an implicit cache next to the reasoning control when a cache price appears", () => {
  const { v2Set } = buildDeeprelayModel(row(), existing, { capabilities: { reasoning: { supported: true }, structured_output: true } });
  const capabilities = (v2Set?.capabilities as (current: unknown) => Record<string, unknown>)({ reasoning: { supported: true }, structured_output: true });
  expect(Object.keys(capabilities)).toEqual(["reasoning", "cache", "structured_output"]);
  expect(capabilities.cache).toEqual({ implicit: true });
});

test("a file without authored reasoning controls goes to the missing-model flow", () => {
  const { reasoning_options: _drop, ...bare } = existing;
  expect(() => buildDeeprelayModel(row(), bare)).toThrow(MissingReasoningOptionsError);
});

test("skips non-chat, inactive, excluded and unknown models", () => {
  const context = { existing: (id: string) => (id === "deeprelay/kimi-k3" ? existing : undefined), authored: () => authored };
  expect(deeprelay.translateModel(row(), context)?.id).toBe("deeprelay/kimi-k3");
  for (const model of [
    row({ modality: "image" }),
    row({ modality: "embedding" }),
    row({ status: "inactive" }),
    row({ id: "deeprelay/deepseek-v4.1-flash-1017-fast" }),
  ]) {
    expect(deeprelay.translateModel(model, context)).toBeUndefined();
    expect(deeprelay.sourceID(model)).toBeUndefined();
  }
  // A new chat model is reported for manual authoring, never created.
  const fresh = row({ id: "deeprelay/new-model" });
  expect(deeprelay.translateModel(fresh, context)).toBeUndefined();
  expect(deeprelay.sourceID(fresh)).toBe("deeprelay/new-model");
  expect(deeprelay.skippedNotice(["deeprelay/new-model"]).join(" ")).toContain("live probe");
});

test("works out the off-peak windows the generator writes", () => {
  expect(offPeakConditions(WINDOWS)).toEqual([
    { utc_days: { in: ["mon", "tue", "wed", "thu", "fri"] }, utc_hours: { lt: "01:00" } },
    { utc_days: { in: ["mon", "tue", "wed", "thu", "fri"] }, all: [{ utc_hours: { gte: "04:00" } }, { utc_hours: { lt: "06:00" } }] },
    { utc_days: { in: ["mon", "tue", "wed", "thu", "fri"] }, utc_hours: { gte: "10:00" } },
    { utc_days: { in: ["sat", "sun"] } },
  ]);
  // A window past midnight spills into the next day.
  expect(offPeakConditions([{ start: "22:00", end: "02:00" }])).toEqual([
    { utc_days: { in: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] }, all: [{ utc_hours: { gte: "02:00" } }, { utc_hours: { lt: "22:00" } }] },
  ]);
});

test("reports authored off-peak overrides that drift from the catalog", () => {
  const doc = (inputPrice: number) => ({
    cost: {
      text: {
        input: { price: 0.12, overrides: offPeakConditions(WINDOWS).map((when) => ({ when, price: inputPrice, cache: { read: 0.0012 } })) },
        output: { price: 0.48, overrides: offPeakConditions(WINDOWS).map((when) => ({ when, price: 0.24 })) },
      },
    },
  });
  expect(offPeakNotices(peakRow(), doc(0.06))).toEqual([]);
  expect(offPeakNotices(peakRow(), doc(0.07)).join()).toContain("off-peak overrides don't match");
  expect(offPeakNotices(peakRow(), { cost: { text: { input: { price: 0.12 }, output: { price: 0.48 } } } }).join()).toContain("don't match");
  expect(offPeakNotices(row(), doc(0.06)).join()).toContain("no longer lists peak/off-peak");
  expect(offPeakNotices(row(), undefined)).toEqual([]);
});

const roots: string[] = [];
afterAll(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

test("runner patches catalog fields and keeps headers, controls and off-peak overrides", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "deeprelay-sync-test-"));
  roots.push(root);
  const modelsDir = path.join(root, "providers/deeprelay/models");
  await mkdir(path.join(modelsDir, "deeprelay"), { recursive: true });
  for (const lab of ["moonshotai/kimi-k3", "deepseek/deepseek-v4.1-flash"]) {
    await mkdir(path.join(root, "models", path.dirname(lab)), { recursive: true });
    await Bun.write(path.join(root, "models", `${lab}.toml`), await Bun.file(`models/${lab}.toml`).text());
  }
  await Bun.write(path.join(root, "providers/deeprelay/provider.toml"), await Bun.file("providers/deeprelay/provider.toml").text());

  const shipped = {
    kimi: await Bun.file("providers/deeprelay/models/deeprelay/kimi-k3.toml").text(),
    flash: await Bun.file("providers/deeprelay/models/deeprelay/deepseek-v4.1-flash.toml").text(),
  };
  const kimi = path.join(modelsDir, "deeprelay/kimi-k3.toml");
  const flash = path.join(modelsDir, "deeprelay/deepseek-v4.1-flash.toml");
  const retired = path.join(modelsDir, "deeprelay/retired.toml");
  await Bun.write(kimi, shipped.kimi.replace("[cost.text.output]\nprice = 15", "[cost.text.output]\nprice = 9"));
  await Bun.write(flash, shipped.flash.replace("[cost.text.input]\nprice = 0.12", "[cost.text.input]\nprice = 0.5"));
  await Bun.write(retired, shipped.kimi);

  const catalog = {
    data: [
      row(),
      peakRow(),
      row({ id: "deeprelay/deepseek-v4.1-flash-1017-fast" }),
      row({ id: "deeprelay/brand-new" }),
      row({ id: "deeprelay/flux-3", modality: "video", pricing: undefined }),
    ],
  };
  const provider = { ...deeprelay, modelsDir, fetchModels: async () => catalog };
  const result = await syncProvider(provider);
  expect(result).toMatchObject({ created: 0, updated: 2, deleted: 1 });
  expect(result.notices.join("\n")).toContain("deeprelay/brand-new");
  expect(result.notices.join("\n")).not.toContain("1017-fast");
  // The runner rewrites only the synced fields: header comments, reasoning
  // controls, the reasoning field and off-peak overrides come back byte for byte.
  expect(await Bun.file(kimi).text()).toBe(shipped.kimi);
  expect(await Bun.file(flash).text()).toBe(shipped.flash);
  expect(await Bun.file(retired).exists()).toBe(false);
  expect(await Bun.file(path.join(modelsDir, "deeprelay/brand-new.toml")).exists()).toBe(false);
  expect(await syncProvider(provider)).toMatchObject({ created: 0, updated: 0, deleted: 0, unchanged: 2 });
});
