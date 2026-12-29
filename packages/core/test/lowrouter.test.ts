import { expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { groups, providers, syncProvider, type ExistingModel, type SyncProvider } from "../src/sync/index.js";
import {
  buildLowRouterModel,
  fetchLowRouterModels,
  lowrouter,
  lowRouterModels,
  type LowRouterEntry,
  type LowRouterModel,
} from "../src/sync/providers/lowrouter.js";

const REPO = path.join(import.meta.dirname, "..", "..", "..");

const TODAY = "2026-12-09";

// Shapes as https://api.lowrouter.ai/v1/models?currency=usd served them on 2026-12-09.
const EUR_FX = [{ as_of: "2026-12-01", fixing: "monthly", pair: "EURUSD", rate: 1.0907, source: "ecb" }];

function pinned(id: string, regions: Record<string, Record<string, unknown>>, fx: unknown[] = []): LowRouterEntry {
  return {
    id,
    lifecycle: "active",
    fx,
    regions: Object.entries(regions).map(([locode, pricing]) => ({ locode, pricing: { currency: "USD", ...pricing }, fx: null })),
  } as LowRouterEntry;
}

function auto(id: string, routes: string[], extra: Record<string, unknown> = {}): LowRouterEntry {
  return {
    id,
    lifecycle: "active",
    auto_routing: { candidates: routes, default_routes: [routes[0]], routing_reason: "lowest_carbon_intensity" },
    ...extra,
  } as LowRouterEntry;
}

const gptOss = [
  auto("auto/openai/gpt-oss-120b", ["evroc/openai/gpt-oss-120b/se-sto", "scaleway/openai/gpt-oss-120b/fr-par"]),
  pinned("evroc/openai/gpt-oss-120b", { "se-sto": { prompt_per_1m_tokens: 0.2181, completion_per_1m_tokens: 0.8726, cache_read_per_1m_tokens: 0.0436 } }, EUR_FX),
  pinned("scaleway/openai/gpt-oss-120b", { "fr-par": { prompt_per_1m_tokens: 0.1636, completion_per_1m_tokens: 0.6544 } }, EUR_FX),
];

const gpt54 = [
  auto("auto/openai/gpt-5.4", ["openai/openai/gpt-5.4/global"], { auto_routing: { candidates: ["openai/openai/gpt-5.4/global"], default_routes: ["openai/openai/gpt-5.4/global"], routing_reason: "only_route" } }),
  pinned("openai/openai/gpt-5.4", {
    global: {
      prompt_per_1m_tokens: 2.5,
      completion_per_1m_tokens: 15,
      cache_read_per_1m_tokens: 0.25,
      context_tiers: [{ threshold_tokens: 272_000, prompt_per_1m_tokens: 5, completion_per_1m_tokens: 22.5, cache_read_per_1m_tokens: 0.5 }],
    },
  }),
];

const HEADER = [
  "# Source: https://api.lowrouter.ai/v1/models?currency=usd (read 2026-10-12): this ID has 21 routes.",
  "# Cost is the route a plain request resolved to on 2026-10-12 under the default routing profile:",
  "# Scaleway, fr-par endpoint;",
  "# USD 0.1695 in / 0.6779 out per MTok.",
  "# Effort: reasoning_effort = low|medium|high, forwarded unchanged to the OpenAI-compatible host.",
  "# Live check 2026-10-12 on this route: accepted low, medium, high.",
  "# Long-context tier over 272,000 tokens copied from OpenAI's published pricing.",
  "",
].join("\n");

function overlay(overrides: Record<string, unknown> = {}): ExistingModel {
  return {
    base_model: "openai/gpt-oss-120b",
    reasoning_options: [{ type: "effort", values: ["low", "medium", "high"] }],
    structured_output: true,
    cost: { input: 0.1695, output: 0.6779 },
    ...overrides,
  } as ExistingModel;
}

function model(id: string, entries: LowRouterEntry[]) {
  const found = lowRouterModels(entries).find((candidate) => candidate.id === id);
  if (found === undefined) throw new Error(`fixture has no ${id}`);
  return found;
}

test("lists only unscoped auto IDs and resolves their routes", () => {
  const models = lowRouterModels([
    ...gptOss,
    auto("auto/openai/gpt-oss-120b/eu", ["scaleway/openai/gpt-oss-120b/fr-par"]),
  ]);
  expect(models.map((entry) => entry.id)).toEqual(["auto/openai/gpt-oss-120b"]);
  expect(models[0]!.defaultRoute).toMatchObject({ provider: "evroc", locode: "se-sto", fx: { rate: 1.0907 } });
  expect(models[0]!.candidates.map((route) => route.id)).toEqual([
    "evroc/openai/gpt-oss-120b/se-sto",
    "scaleway/openai/gpt-oss-120b/fr-par",
  ]);
});

test("moves a price no route bills any more to the default route, keeping evidence lines", () => {
  const built = buildLowRouterModel(model("auto/openai/gpt-oss-120b", gptOss), overlay(), HEADER, TODAY);
  expect(built.model).toMatchObject({
    base_model: "openai/gpt-oss-120b",
    reasoning_options: [{ type: "effort", values: ["low", "medium", "high"] }],
    structured_output: true,
    cost: { input: 0.2181, output: 0.8726, cache_read: 0.0436 },
  });
  expect(built.header).toBe([
    "# Source: https://api.lowrouter.ai/v1/models?currency=usd (synced 2026-12-09): this ID has 2 routes.",
    "# Cost is the default route, evroc/openai/gpt-oss-120b/se-sto (routing_reason lowest_carbon_intensity);",
    "# that route bills in EUR, converted by LowRouter at 1.0907 USD/EUR (ECB monthly fixing, 2026-12-01).",
    "# Another route can serve a request (the key's routing policy, or a failover); usage.cost on the",
    "# response carries the amount debited.",
    "# Effort: reasoning_effort = low|medium|high, forwarded unchanged to the OpenAI-compatible host.",
    "# Live check 2026-10-12 on this route: accepted low, medium, high.",
    "",
  ].join("\n"));
});

test("keeps a price another route still bills, so a moving default route does not churn the file", () => {
  const authored = overlay({ cost: { input: 0.1636, output: 0.6544 } });
  const built = buildLowRouterModel(model("auto/openai/gpt-oss-120b", gptOss), authored, HEADER, TODAY);
  expect(built.model as unknown).toEqual({ ...authored, status: undefined });
  expect(built.header).toBe(HEADER);
});

test("leaves a file whose price matches untouched, context tiers included", () => {
  const authored = {
    base_model: "openai/gpt-5.4",
    reasoning_options: [{ type: "effort", values: ["none", "low", "medium", "high", "xhigh"] }],
    cost: {
      input: 2.5,
      output: 15,
      cache_read: 0.25,
      tiers: [{ tier: { type: "context", size: 272_000 }, input: 5, output: 22.5, cache_read: 0.5 }],
    },
  } as ExistingModel;
  const built = buildLowRouterModel(model("auto/openai/gpt-5.4", gpt54), authored, HEADER, TODAY);
  expect(built.model as unknown).toEqual({ ...authored, status: undefined });
  expect(built.header).toBe(HEADER);
});

test("writes the route's context tiers and USD billing when the price moves", () => {
  const authored = { base_model: "openai/gpt-5.4", cost: { input: 2, output: 12, cache_read: 0.2 } } as ExistingModel;
  const built = buildLowRouterModel(model("auto/openai/gpt-5.4", gpt54), authored, undefined, TODAY);
  expect(built.model.cost).toEqual({
    input: 2.5,
    output: 15,
    cache_read: 0.25,
    cache_write: undefined,
    tiers: [{ tier: { type: "context", size: 272_000 }, input: 5, output: 22.5, cache_read: 0.5, cache_write: undefined }],
  });
  expect(built.header).toContain("that route bills in USD, so this is its USD quote as the API returns it");
  expect(built.header).toContain("openai/openai/gpt-5.4/global (routing_reason only_route)");
});

test("marks a deprecated ID and keeps any other authored status", () => {
  const deprecated = [{ ...gptOss[0]!, lifecycle: "deprecated" }, ...gptOss.slice(1)];
  const priced = overlay({ cost: { input: 0.2181, output: 0.8726, cache_read: 0.0436 } });
  expect(buildLowRouterModel(model("auto/openai/gpt-oss-120b", deprecated), priced, HEADER, TODAY).model.status)
    .toBe("deprecated");
  expect(buildLowRouterModel(model("auto/openai/gpt-oss-120b", gptOss), overlay({ ...priced, status: "beta" }), HEADER, TODAY).model.status)
    .toBe("beta");
});

test("fails a model whose default route has no price instead of guessing one", () => {
  const unpriced = [gptOss[0]!, { ...gptOss[1]!, regions: [] }, gptOss[2]!];
  expect(() => buildLowRouterModel(model("auto/openai/gpt-oss-120b", unpriced), overlay(), HEADER, TODAY))
    .toThrow("no priced default route");
});

test("refuses a route quoted in another currency", () => {
  const eur = [gptOss[0]!, pinned("evroc/openai/gpt-oss-120b", { "se-sto": { currency: "EUR", prompt_per_1m_tokens: 0.2, completion_per_1m_tokens: 0.8 } }), gptOss[2]!];
  expect(() => buildLowRouterModel(model("auto/openai/gpt-oss-120b", eur), overlay(), HEADER, TODAY))
    .toThrow("quoted in EUR");
});

test("refuses a default route converted from a pair the header cannot describe", () => {
  const chf = [gptOss[0]!, pinned("evroc/openai/gpt-oss-120b", { "se-sto": { prompt_per_1m_tokens: 0.2181, completion_per_1m_tokens: 0.8726 } }, [{ ...EUR_FX[0], pair: "CHFUSD" }]), gptOss[2]!];
  expect(() => buildLowRouterModel(model("auto/openai/gpt-oss-120b", chf), overlay(), HEADER, TODAY))
    .toThrow("converted from CHFUSD");
});

test("keeps Toggle and Budget wire-path lines when the cost lines are regenerated", () => {
  const header = [
    "# Source: https://api.lowrouter.ai/v1/models?currency=usd (read 2026-10-12): this ID has 2 routes.",
    "# USD 0.1695 in / 0.6779 out per MTok.",
    "# Toggle: thinking.type = enabled|disabled",
    "# Budget: thinking.budget_tokens (integer reasoning tokens)",
    "# Effort: reasoning_effort = low|medium|high.",
    "",
  ].join("\n");
  const built = buildLowRouterModel(model("auto/openai/gpt-oss-120b", gptOss), overlay(), header, TODAY);
  expect(built.header).toEndWith([
    "# response carries the amount debited.",
    "# Toggle: thinking.type = enabled|disabled",
    "# Budget: thinking.budget_tokens (integer reasoning tokens)",
    "# Effort: reasoning_effort = low|medium|high.",
    "",
  ].join("\n"));
  expect(built.header).not.toContain("USD 0.1695 in");
});

test("keeps leading Toggle and Budget lines first and drops the stale cost lines after them", () => {
  const header = [
    "# Toggle: thinking.type = enabled|disabled",
    "# Budget: thinking.budget_tokens (integer reasoning tokens)",
    "# Source: https://api.lowrouter.ai/v1/models?currency=usd (read 2026-10-12): this ID has 2 routes.",
    "# Cost is the route a plain request resolved to on 2026-10-12 under the default routing profile:",
    "# USD 0.1695 in / 0.6779 out per MTok.",
    "# Effort: reasoning_effort = low|medium|high.",
    "",
  ].join("\n");
  const built = buildLowRouterModel(model("auto/openai/gpt-oss-120b", gptOss), overlay(), header, TODAY);
  expect(built.header).toBe([
    "# Toggle: thinking.type = enabled|disabled",
    "# Budget: thinking.budget_tokens (integer reasoning tokens)",
    "# Source: https://api.lowrouter.ai/v1/models?currency=usd (synced 2026-12-09): this ID has 2 routes.",
    "# Cost is the default route, evroc/openai/gpt-oss-120b/se-sto (routing_reason lowest_carbon_intensity);",
    "# that route bills in EUR, converted by LowRouter at 1.0907 USD/EUR (ECB monthly fixing, 2026-12-01).",
    "# Another route can serve a request (the key's routing policy, or a failover); usage.cost on the",
    "# response carries the amount debited.",
    "# Effort: reasoning_effort = low|medium|high.",
    "",
  ].join("\n"));
});

// gpt-6.1-terra's file authors OpenAI's cache write, which its route did not quote on 2026-10-26.
const terraAuthored = {
  base_model: "openai/gpt-6.1-terra",
  cost: {
    input: 1,
    output: 5,
    cache_read: 0.05,
    cache_write: 1.25,
    tiers: [{ tier: { type: "context", size: 272_000 }, input: 2, output: 7.5, cache_read: 0.1, cache_write: 2.5 }],
  },
} as ExistingModel;

function terra(pricing: Record<string, unknown>) {
  return [
    auto("auto/openai/gpt-6.1-terra", ["openai/openai/gpt-6.1-terra/global"]),
    pinned("openai/openai/gpt-6.1-terra", { global: pricing }),
  ];
}

test("keeps authored cost fields the route does not quote, and stays a fixed point", () => {
  const unquoted = terra({
    prompt_per_1m_tokens: 1,
    completion_per_1m_tokens: 5,
    cache_read_per_1m_tokens: 0.05,
    context_tiers: [{ threshold_tokens: 272_000, prompt_per_1m_tokens: 2, completion_per_1m_tokens: 7.5, cache_read_per_1m_tokens: 0.1 }],
  });
  const built = buildLowRouterModel(model("auto/openai/gpt-6.1-terra", unquoted), terraAuthored, HEADER, TODAY);
  expect(built.model as unknown).toEqual({ ...terraAuthored, status: undefined });
  expect(built.header).toBe(HEADER);
});

test("a repricing keeps unquoted authored fields and names them in the header", () => {
  const repriced = terra({
    prompt_per_1m_tokens: 1.1,
    completion_per_1m_tokens: 5.5,
    cache_read_per_1m_tokens: 0.055,
    context_tiers: [{ threshold_tokens: 272_000, prompt_per_1m_tokens: 2.2, completion_per_1m_tokens: 8.25, cache_read_per_1m_tokens: 0.11 }],
  });
  const built = buildLowRouterModel(model("auto/openai/gpt-6.1-terra", repriced), terraAuthored, HEADER, TODAY);
  expect(built.model.cost as unknown).toEqual({
    input: 1.1,
    output: 5.5,
    cache_read: 0.055,
    cache_write: 1.25,
    tiers: [{ tier: { type: "context", size: 272_000 }, input: 2.2, output: 8.25, cache_read: 0.11, cache_write: 2.5 }],
  });
  expect(built.header).toContain(
    "# response carries the amount debited.\n"
      + "# Not quoted by that route, so kept as authored before this sync: cache write, cache write over 272,000 tokens.\n"
      + "# Effort:",
  );
});

test("a repricing keeps the tier source line while the tiers stay authored, and drops it once the route quotes them", () => {
  const authored = {
    base_model: "openai/gpt-5.4",
    cost: { input: 2, output: 12, cache_read: 0.2, tiers: [{ tier: { type: "context", size: 272_000 }, input: 4, output: 18, cache_read: 0.4 }] },
  } as ExistingModel;
  const tierLine = "# Long-context tier over 272,000 tokens copied from OpenAI's published pricing.";
  const untiered = [gpt54[0]!, pinned("openai/openai/gpt-5.4", { global: { prompt_per_1m_tokens: 2.5, completion_per_1m_tokens: 15, cache_read_per_1m_tokens: 0.25 } })];
  const kept = buildLowRouterModel(model("auto/openai/gpt-5.4", untiered), authored, HEADER, TODAY);
  expect(kept.model.cost?.tiers).toEqual(authored.cost!.tiers);
  expect(kept.header).toContain(`# Not quoted by that route, so kept as authored before this sync: context tiers.\n# Effort:`);
  expect(kept.header).toContain(`accepted low, medium, high.\n${tierLine}\n`);

  const replaced = buildLowRouterModel(model("auto/openai/gpt-5.4", gpt54), authored, HEADER, TODAY);
  expect(replaced.model.cost?.tiers?.[0]).toMatchObject({ input: 5, output: 22.5, cache_read: 0.5 });
  expect(replaced.header).not.toContain("Long-context tier");
});

test("never creates a file, and patches the authored overlay rather than the merged model", () => {
  const source = model("auto/openai/gpt-oss-120b", gptOss);
  const none = { existing: () => undefined, authored: () => undefined, header: () => undefined };
  expect(lowrouter.translateModel(source, none)).toBeUndefined();

  const authored = overlay({ cost: { input: 0.1636, output: 0.6544 } });
  const merged = { ...authored, name: "gpt-oss-120b", limit: { context: 131_072, output: 32_768 } } as ExistingModel;
  const built = lowrouter.translateModel(source, {
    existing: () => merged,
    authored: () => authored,
    header: () => HEADER,
  });
  expect(built as unknown).toEqual({ id: "auto/openai/gpt-oss-120b", model: { ...authored, status: undefined }, header: HEADER });
  expect(lowrouter.skipCreates).toBe(true);
  expect(lowrouter.deleteMissing).toBe(false);
  expect(lowrouter.trackMissingModels).toBe(false);
});

test("reads the USD listing and refuses a truncated one", async () => {
  const urls: string[] = [];
  const many = Array.from({ length: 100 }, (_, index) => auto(`auto/lab/model-${index}`, [`host/lab/model-${index}/eu`]));
  const fetcher = (entries: LowRouterEntry[]) => (async (url: string) => {
    urls.push(url);
    return Response.json({ object: "list", data: entries });
  }) as unknown as typeof fetch;

  await fetchLowRouterModels(fetcher(many));
  expect(urls).toEqual(["https://api.lowrouter.ai/v1/models?currency=usd"]);
  await expect(fetchLowRouterModels(fetcher(many.slice(1)))).rejects.toThrow("below the 100 needed");
});

test("is registered with the aggregators", () => {
  expect(providers.lowrouter).toBe(lowrouter);
  expect(groups.aggregators).toContain("lowrouter");
});

// The shipped files, synced by the runner in a scratch catalog.
// Copies of the files as merged on dev (aff7c690d), so the hourly sync rewriting
// them later does not change what these tests assert.
const FILES: Record<string, string> = {
  "auto/openai/gpt-oss-120b": `# Source: https://api.lowrouter.ai/v1/models?currency=usd (read 2026-10-12): this ID has 21 routes on aki,
# aws-bedrock, deepinfra, groq, infercom, ionos, nebius, nscale, ovhcloud, regolo, scaleway.
# Cost is the route a plain request resolved to on 2026-10-12 under the default routing profile:
# Scaleway, fr-par endpoint;
# that route bills in EUR; converted at 1.1298 USD/EUR (ECB monthly fixing, 2026-10-01).
# USD 0.1695 in / 0.6779 out per MTok.
# Another route can serve a request (the key's routing policy, or a failover); usage.cost on the
# response carries the amount debited.
# Effort: reasoning_effort = low|medium|high, forwarded unchanged to the OpenAI-compatible host
# (https://lowrouter.ai/docs/guides/request-parameters); these are the levels gpt-oss documents and the
# other hosts of this model list. Live check 2026-10-12 on this route: accepted low, medium, high;
# disclosed as rejected_by_provider and served without the parameter: minimal, xhigh;
# refused upstream with a 400 that LowRouter passed through: none;
# max is refused by LowRouter itself with 400 'reasoning_effort "max" is not valid (expected one of: none,
# minimal, low, medium, high, xhigh)'.
schema = 2
base_model = "openai/gpt-oss-120b"

[capabilities]
reasoning = { supported = true, effort = ["low", "medium", "high"] }
structured_output = true

[cost.text.input]
price = 0.1695

[cost.text.output]
price = 0.6779
`,
  "auto/openai/gpt-5.4": `# Source: https://api.lowrouter.ai/v1/models?currency=usd (read 2026-10-12): this ID has 1 route on openai.
# Cost is the route a plain request resolved to on 2026-10-12 under the default routing profile:
# OpenAI's API, global endpoint;
# that route bills in USD, so this is its USD quote as the API returns it, with no currency conversion.
# USD 2.5 in / 15 out / 0.25 cache read per MTok.
# Another route can serve a request (the key's routing policy, or a failover); usage.cost on the
# response carries the amount debited.
# Effort: reasoning_effort = none|low|medium|high|xhigh, forwarded unchanged to OpenAI
# (https://lowrouter.ai/docs/guides/request-parameters). OpenAI's none turns reasoning off, so it is listed
# where OpenAI takes it. Live check 2026-10-12 on this ID: accepted none, low, medium, high, xhigh;
# disclosed as rejected_by_provider and served without the parameter: minimal;
# max is refused by LowRouter itself with 400 'reasoning_effort "max" is not valid (expected one of: none,
# minimal, low, medium, high, xhigh)'.
# Long-context tier over 272,000 tokens copied from OpenAI's published pricing (same as providers/openai).
schema = 2
base_model = "openai/gpt-5.4"

[capabilities]
reasoning = { supported = true, effort = ["none", "low", "medium", "high", "xhigh"] }
structured_output = true

[cost.text.input]
price = 2.5
cache = { read = 0.25 }

[[cost.text.input.overrides]]
when = { context = { gt = 272_000 } }
price = 5
cache = { read = 0.5 }

[cost.text.output]
price = 15

[[cost.text.output.overrides]]
when = { context = { gt = 272_000 } }
price = 22.5
`,
};
const SHIPPED = Object.keys(FILES);

async function inRoot(run: (modelsDir: string) => Promise<void>, files: Record<string, string> = FILES) {
  const root = await mkdtemp(path.join(tmpdir(), "models-dev-lowrouter-"));
  const modelsDir = path.join(root, "providers", "lowrouter", "models");
  try {
    for (const [id, text] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(modelsDir, `${id}.toml`)), { recursive: true });
      await writeFile(path.join(modelsDir, `${id}.toml`), text);
      const base = (Bun.TOML.parse(text) as ExistingModel).base_model!;
      await mkdir(path.join(root, "models", path.dirname(base)), { recursive: true });
      await copyFile(path.join(REPO, "models", `${base}.toml`), path.join(root, "models", `${base}.toml`));
    }
    await run(modelsDir);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function lowrouterAt(modelsDir: string, source: () => unknown): SyncProvider<LowRouterModel> {
  return { ...lowrouter, modelsDir, async fetchModels() { return source(); } };
}

function shipped(id: string) {
  return FILES[id]!;
}

// gpt-oss-120b as shipped bills 0.1695 / 0.6779 on Scaleway; the default route is evroc.
function listing(scaleway = { prompt_per_1m_tokens: 0.1695, completion_per_1m_tokens: 0.6779 }, lifecycle = "active") {
  return {
    object: "list",
    data: [
      { ...gptOss[0]!, lifecycle },
      gptOss[1]!,
      pinned("scaleway/openai/gpt-oss-120b", { "fr-par": scaleway }, EUR_FX),
      ...gpt54,
      auto("auto/openai/gpt-new", ["openai/openai/gpt-5.4/global"]),
    ],
  };
}

test("the shipped files are a fixed point, and new IDs are only counted", async () => {
  await inRoot(async (modelsDir) => {
    const provider = lowrouterAt(modelsDir, () => listing());
    for (let run = 0; run < 2; run++) {
      const result = await syncProvider(provider);
      expect(result).toMatchObject({ created: 0, updated: 0, deleted: 0, unchanged: 2, files: [] });
      expect(result.notices).toEqual(["1 LowRouter auto IDs have no file here and were not created; new models are hand-authored."]);
    }
    for (const id of SHIPPED) {
      expect(await readFile(path.join(modelsDir, `${id}.toml`), "utf8")).toBe(shipped(id));
    }
  });
});

test("a repricing and a deprecation rewrite the cost lines, the status and nothing else", async () => {
  await inRoot(async (modelsDir) => {
    const provider = lowrouterAt(modelsDir, () => listing({ prompt_per_1m_tokens: 0.1636, completion_per_1m_tokens: 0.6544 }, "deprecated"));
    expect(await syncProvider(provider)).toMatchObject({ created: 0, updated: 1, deleted: 0, unchanged: 1 });
    expect(await syncProvider(provider)).toMatchObject({ updated: 0, unchanged: 2 });

    const before = shipped("auto/openai/gpt-oss-120b");
    const after = await readFile(path.join(modelsDir, "auto/openai/gpt-oss-120b.toml"), "utf8");
    const evidence = before.slice(before.indexOf("# Effort:"), before.indexOf("schema = 2"));
    expect(after).toContain("# Cost is the default route, evroc/openai/gpt-oss-120b/se-sto (routing_reason lowest_carbon_intensity);");
    expect(after).not.toContain("Scaleway, fr-par endpoint");
    expect(after).toContain(`response carries the amount debited.\n${evidence}schema = 2\nbase_model = "openai/gpt-oss-120b"\nstatus = "deprecated"\n`);
    expect(after.slice(after.indexOf("[capabilities]"), after.indexOf("[cost.text.input]")))
      .toBe(before.slice(before.indexOf("[capabilities]"), before.indexOf("[cost.text.input]")));
    expect(after.slice(after.indexOf("[cost.text.input]")))
      .toBe("[cost.text.input]\nprice = 0.2181\ncache = { read = 0.0436 }\n\n[cost.text.output]\nprice = 0.8726\n");
    expect(await readFile(path.join(modelsDir, "auto/openai/gpt-5.4.toml"), "utf8")).toBe(shipped("auto/openai/gpt-5.4"));
  });
});

// providers/lowrouter/models/auto/openai/gpt-6.1-terra.toml as shipped: its header cites the
// source of the cache-write prices the listing does not quote.
const TERRA = `# Source: https://api.lowrouter.ai/v1/models?currency=usd (read 2026-10-26): this ID has 1 route on openai
# (openai/openai/gpt-6.1-terra/global, routing_reason only_route).
# That route bills in USD, so this is its USD quote as the API returns it, with no currency conversion:
# USD 1 in / 5 out / 0.05 cache read per MTok; over 272,000 tokens 2 in / 7.5 out / 0.1 cache read.
# Another route can serve a request (the key's routing policy, or a failover); usage.cost on the
# response carries the amount debited.
# Cache write is not quoted by the catalog; OpenAI's published 1.25 (2.5 over 272K) is used, as on gpt-6.1-sol and gpt-5.6-terra here.
# Effort: reasoning_effort is forwarded unchanged to OpenAI (https://lowrouter.ai/docs/guides/request-parameters).
# LowRouter itself accepts none|minimal|low|medium|high|xhigh and refuses max with 400; OpenAI's GPT-6.1 Terra takes
# none..max and no minimal, so the overlap is none|low|medium|high|xhigh (same as gpt-5.6-terra here).
# Input modalities: the catalog lists text and image only for this ID (no document, unlike gpt-6.1-sol).
schema = 2
base_model = "openai/gpt-6.1-terra"

[modalities]
input = ["text", "image/jpeg", "image/png", "image/gif", "image/webp"]
output = ["text"]

[capabilities]
reasoning = { supported = true, effort = ["none", "low", "medium", "high", "xhigh"] }
structured_output = true

[cost.text.input]
price = 1
cache = { read = 0.05, write = 1.25 }

[[cost.text.input.overrides]]
when = { context = { gt = 272_000 } }
price = 2
cache = { read = 0.1, write = 2.5 }

[cost.text.output]
price = 5

[[cost.text.output.overrides]]
when = { context = { gt = 272_000 } }
price = 7.5
`;

// The fixed-point listing plus the terra ID, quoted as given.
function terraListing(pricing: Record<string, unknown>) {
  return {
    object: "list",
    data: [
      ...listing().data,
      auto("auto/openai/gpt-6.1-terra", ["openai/openai/gpt-6.1-terra/global"]),
      pinned("openai/openai/gpt-6.1-terra", { global: pricing }),
    ],
  };
}

const TERRA_TIER = { threshold_tokens: 272_000, prompt_per_1m_tokens: 2.2, completion_per_1m_tokens: 8.25, cache_read_per_1m_tokens: 0.11 };
const TERRA_CITATION = "# Cache write is not quoted by the catalog; OpenAI's published 1.25 (2.5 over 272K) is used, as on gpt-6.1-sol and gpt-5.6-terra here.";

test("a repricing keeps the source line of a cache write kept from the file, and a second sync is a no-op", async () => {
  await inRoot(async (modelsDir) => {
    const provider = lowrouterAt(modelsDir, () =>
      terraListing({ prompt_per_1m_tokens: 1.1, completion_per_1m_tokens: 5.5, cache_read_per_1m_tokens: 0.055, context_tiers: [TERRA_TIER] }));
    expect(await syncProvider(provider)).toMatchObject({ created: 0, updated: 1, deleted: 0 });
    const after = await readFile(path.join(modelsDir, "auto/openai/gpt-6.1-terra.toml"), "utf8");
    expect(after).toContain(
      "# Not quoted by that route, so kept as authored before this sync: cache write, cache write over 272,000 tokens.\n"
        + `${TERRA_CITATION}\n# Effort:`,
    );
    expect(after).toContain("cache = { read = 0.055, write = 1.25 }");
    expect(await syncProvider(provider)).toMatchObject({ updated: 0, unchanged: 3 });
    expect(await readFile(path.join(modelsDir, "auto/openai/gpt-6.1-terra.toml"), "utf8")).toBe(after);
  }, { ...FILES, "auto/openai/gpt-6.1-terra": TERRA });
});

test("a repricing drops the cache-write source line once the route quotes the cache write", async () => {
  await inRoot(async (modelsDir) => {
    const provider = lowrouterAt(modelsDir, () => terraListing({
      prompt_per_1m_tokens: 1.1,
      completion_per_1m_tokens: 5.5,
      cache_read_per_1m_tokens: 0.055,
      cache_write_per_1m_tokens: 1.375,
      context_tiers: [{ ...TERRA_TIER, cache_write_per_1m_tokens: 2.75 }],
    }));
    expect(await syncProvider(provider)).toMatchObject({ updated: 1 });
    const after = await readFile(path.join(modelsDir, "auto/openai/gpt-6.1-terra.toml"), "utf8");
    expect(after).not.toContain("Cache write is not quoted");
    expect(after).not.toContain("Not quoted by that route");
    expect(after).toContain("cache = { read = 0.055, write = 1.375 }");
    expect(await syncProvider(provider)).toMatchObject({ updated: 0, unchanged: 3 });
  }, { ...FILES, "auto/openai/gpt-6.1-terra": TERRA });
});
