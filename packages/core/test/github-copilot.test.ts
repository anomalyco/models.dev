import { afterEach, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  buildGitHubCopilotCost,
  githubCopilotModelSlug,
  githubCopilot,
  parseGitHubCopilotPricing,
  parseGitHubCopilotSource,
  type GitHubCopilotPricingModel,
  type GitHubCopilotPricingRow,
} from "../src/sync/providers/github-copilot.js";
import { syncProvider, type ExistingModel } from "../src/sync/index.js";

function row(overrides: Partial<GitHubCopilotPricingRow>): GitHubCopilotPricingRow {
  return {
    model: "GPT-5.6 Terra",
    provider: "openai",
    release_status: "GA",
    category: "Versatile",
    input: "$2.00",
    cached_input: "$0.20",
    output: "$12.00",
    ...overrides,
  };
}

test("slugifies display names into catalog filenames", () => {
  expect(githubCopilotModelSlug("GPT-5.6 Sol[^gpt-56-sol-promo]")).toBe("gpt-5.6-sol");
  expect(githubCopilotModelSlug("GPT-5 mini")).toBe("gpt-5-mini");
  expect(githubCopilotModelSlug("GPT-5.3-Codex")).toBe("gpt-5.3-codex");
  expect(githubCopilotModelSlug("Claude Opus 4.8 (fast mode) (preview)")).toBe("claude-opus-4.8-fast-mode-preview");
  expect(githubCopilotModelSlug("MAI-Code-1.1-Flash")).toBe("mai-code-1.1-flash");
  expect(githubCopilotModelSlug("Kimi K2.7 Code")).toBe("kimi-k2.7-code");
});

test("groups tier rows under one model", () => {
  const models = parseGitHubCopilotPricing([
    row({ threshold: "≤ 272K", tier: "Default" }),
    row({ threshold: "> 272K", tier: "Long context", input: "$4.00", cached_input: "$0.40", output: "$18.00" }),
    row({ model: "Claude Sonnet 5", provider: "anthropic", input: "$2.00", output: "$10.00", cache_write: "$2.50" }),
  ]);
  expect(models.map((model) => model.slug)).toEqual(["gpt-5.6-terra", "claude-sonnet-5"]);
  expect(models[0]?.rows).toHaveLength(2);
});

test("builds flat cost with cache_write and Not applicable handling", () => {
  const [model] = parseGitHubCopilotPricing([
    row({ model: "GPT-5.4 mini", input: "$0.75", cached_input: "$0.075", output: "$4.50", cache_write: "Not applicable" }),
  ]);
  expect(buildGitHubCopilotCost(model!)).toEqual({
    input: 0.75,
    output: 4.5,
    cache_read: 0.075,
    cache_write: undefined,
    tiers: undefined,
  });
});

test("builds long-context tiers from threshold rows", () => {
  const [model] = parseGitHubCopilotPricing([
    row({ threshold: "≤ 272K", tier: "Default", cache_write: "$2.50" }),
    row({ threshold: "> 272K", tier: "Long context", input: "$4.00", cached_input: "$0.40", output: "$18.00", cache_write: "$5.00" }),
  ]);
  expect(buildGitHubCopilotCost(model!)).toEqual({
    input: 2,
    output: 12,
    cache_read: 0.2,
    cache_write: 2.5,
    tiers: [{
      tier: { type: "context", size: 272_000 },
      input: 4,
      output: 18,
      cache_read: 0.4,
      cache_write: 5,
    }],
  });
});

test("rejects malformed tables instead of writing garbage", () => {
  const build = (rows: GitHubCopilotPricingRow[]) => {
    const models = parseGitHubCopilotPricing(rows);
    return models.map((model) => buildGitHubCopilotCost(model));
  };
  // Unknown tier label.
  expect(() => build([row({ tier: "Standard" })])).toThrow(/Unknown pricing tier/u);
  // Two default rows for one model.
  expect(() => build([row({}), row({})])).toThrow(/exactly one default pricing row/u);
  // Long-context row without a parseable threshold.
  expect(() => build([
    row({ threshold: "≤ 272K", tier: "Default" }),
    row({ threshold: "272K+", tier: "Long context" }),
  ])).toThrow(/Unparseable long-context threshold/u);
  // Price strings are schema-validated before translation.
  expect(() => build([row({ input: "$1,000.00" })])).toThrow();
  expect(() => build([row({ input: "Included" })])).toThrow();
});

function translationContext(files: Record<string, ExistingModel>) {
  return {
    existing: (id: string) => files[id],
    authored: (id: string) => files[id],
  };
}

const authoredTerra: ExistingModel = {
  base_model: "openai/gpt-5.6-terra",
  cost: { input: 1, output: 1, cache_read: 1 },
};

test("updates cost on the authored file and preserves audio rates", () => {
  const [model] = parseGitHubCopilotPricing([row({ cache_write: "$2.50" })]);
  const translated = githubCopilot.translateModel(model!, translationContext({
    "gpt-5.6-terra": {
      ...authoredTerra,
      cost: { input: 1, output: 1, reasoning: 3, cache_read: 1, input_audio: 1.5, output_audio: 6 },
    },
  }));
  expect(translated?.id).toBe("gpt-5.6-terra");
  expect(translated?.model.cost).toMatchObject({
    input: 2,
    output: 12,
    reasoning: 3,
    cache_read: 0.2,
    cache_write: 2.5,
    input_audio: 1.5,
    output_audio: 6,
  });
  expect((translated?.model as ExistingModel).base_model).toBe("openai/gpt-5.6-terra");
});

test("clears authored tiers and cache_write the table no longer lists", () => {
  const [model] = parseGitHubCopilotPricing([row({ cache_write: "Not applicable" })]);
  const translated = githubCopilot.translateModel(model!, translationContext({
    "gpt-5.6-terra": {
      ...authoredTerra,
      cost: {
        input: 1,
        output: 1,
        cache_read: 1,
        cache_write: 9,
        tiers: [{ tier: { type: "context", size: 272_000 }, input: 9, output: 9 }],
      },
    },
  }));
  const cost = translated?.model.cost;
  expect(cost?.input).toBe(2);
  // Stale authored values must not survive the spread; the runner strips the
  // explicit undefineds before writing.
  expect(cost?.cache_write).toBeUndefined();
  expect(cost?.tiers).toBeUndefined();
});

test("resolves preview filenames", () => {
  const preview = parseGitHubCopilotPricing([
    row({ model: "Example Model", release_status: "Public preview" }),
  ]);
  expect(githubCopilot.translateModel(preview[0]!, translationContext({
    "example-model-preview": authoredTerra,
  }))?.id).toBe("example-model-preview");

  // An exact slug match wins over the preview fallback.
  expect(githubCopilot.translateModel(preview[0]!, translationContext({
    "example-model": authoredTerra,
    "example-model-preview": authoredTerra,
  }))?.id).toBe("example-model");
});

test("skips ignored rows silently and unmatched rows with an ID", () => {
  const [fastMode] = parseGitHubCopilotPricing([
    row({ model: "Claude Opus 4.8 (fast mode) (preview)", provider: "anthropic" }),
  ]);
  expect(githubCopilot.translateModel(fastMode!, translationContext({}))).toBeUndefined();
  expect(githubCopilot.sourceID(fastMode!)).toBeUndefined();

  const [unmatched] = parseGitHubCopilotPricing([row({ model: "Brand New Model" })]);
  expect(githubCopilot.translateModel(unmatched!, translationContext({}))).toBeUndefined();
  expect(githubCopilot.sourceID(unmatched!)).toBe("brand-new-model");
});

function retirement(name: string, date: string) {
  return { name, retirement_date: date, suggested_alternative: "Latest model" };
}

const today = "2026-11-24";

test("marks models retired once their retirement date has passed", () => {
  const models = parseGitHubCopilotSource({
    pricing: [row({ model: "Claude Sonnet 4", provider: "anthropic" }), row({ model: "Grok 4.5", provider: "xai" })],
    page: "",
    retirements: [
      retirement("Claude Sonnet 4", "2026-05-01"),
      retirement("Kimi K2.7 Code", "2026-11-24"),
      retirement("Grok 4.5", "2026-12-15"),
    ],
  }, today);
  expect(models.map(({ slug, rows, retirementDate, retired }) => ({ slug, rows: rows.length, retirementDate, retired }))).toEqual([
    { slug: "claude-sonnet-4", rows: 1, retirementDate: "2026-05-01", retired: true },
    { slug: "grok-4.5", rows: 1, retirementDate: "2026-12-15", retired: false },
    { slug: "kimi-k2.7-code", rows: 0, retirementDate: "2026-11-24", retired: true },
  ]);
  expect(githubCopilot.retiredIDs(models)).toEqual(["claude-sonnet-4", "kimi-k2.7-code"]);
});

test("a retired model is neither translated nor reported as missing, even when still priced", () => {
  const [model] = parseGitHubCopilotSource({
    pricing: [row({ model: "Claude Sonnet 4", provider: "anthropic", release_status: "Public preview" })],
    page: "",
    retirements: [retirement("Claude Sonnet 4", "2026-05-01")],
  }, today);
  expect(githubCopilot.sourceID(model!)).toBeUndefined();
  expect(githubCopilot.translateModel(model!, translationContext({ "claude-sonnet-4": authoredTerra }))).toBeUndefined();
  expect(githubCopilot.retiredIDs([model!])).toEqual(["claude-sonnet-4", "claude-sonnet-4-preview"]);
});

test("ignores stale grok-4.5 pricing row absent from the retirement table", () => {
  const [model] = parseGitHubCopilotSource({
    pricing: [row({ model: "Grok 4.5", provider: "xai" })],
    page: "",
    retirements: [],
  }, today);
  expect(githubCopilot.sourceID(model!)).toBeUndefined();
  expect(githubCopilot.translateModel(model!, translationContext({ "grok-4.5": authoredTerra }))).toBeUndefined();
});

test("a model with a future retirement date keeps its status, keeps syncing prices and emits a notice", () => {
  const [priced, unpriced] = parseGitHubCopilotSource({
    pricing: [row({})],
    page: "",
    retirements: [retirement("GPT-5.6 Terra", "2026-12-15"), retirement("GPT-5.4", "2026-12-15")],
  }, today);
  expect(githubCopilot.sourceID(priced!)).toBe("gpt-5.6-terra");
  expect(githubCopilot.sourceID(unpriced!)).toBeUndefined();
  expect(githubCopilot.retiredIDs([priced!, unpriced!])).toEqual([]);
  const translatedPriced = githubCopilot.translateModel(priced!, translationContext({ "gpt-5.6-terra": authoredTerra }));
  expect(translatedPriced?.model).toMatchObject({ cost: { input: 2, output: 12, cache_read: 0.2 } });
  expect(translatedPriced?.model.status).toBeUndefined();
  expect(translatedPriced?.notices).toEqual([
    "GitHub Copilot schedules `gpt-5.6-terra` for retirement on 2026-12-15; it is removed once that date passes.",
  ]);
  // Preserves an authored status and keeps last prices when no longer in the pricing table.
  const translatedUnpriced = githubCopilot.translateModel(
    unpriced!,
    translationContext({ "gpt-5.4": { ...authoredTerra, status: "beta" } }),
  );
  expect(translatedUnpriced?.model).toMatchObject({ status: "beta", cost: authoredTerra.cost });
  expect(translatedUnpriced?.notices).toEqual([
    "GitHub Copilot schedules `gpt-5.4` for retirement on 2026-12-15; it is removed once that date passes.",
  ]);
  expect(githubCopilot.translateModel(unpriced!, translationContext({}))).toBeUndefined();
});

test.each(["Claude Sonnet 4.6", "Claude Opus 4.8", "Claude Haiku 4.5"])("keeps %s for annual-plan subscribers despite its retirement", (name) => {
  const models = parseGitHubCopilotSource({
    pricing: [row({ model: name, provider: "anthropic" })],
    page: "",
    retirements: [retirement(name, "2026-09-01")],
  }, today);
  expect(models).toHaveLength(1);
  const [model] = models;
  expect(githubCopilot.retiredIDs(models)).toEqual([]);
  expect(githubCopilot.sourceID(model!)).toBe(model!.slug);
  const translated = githubCopilot.translateModel(model!, translationContext({ [model!.slug]: authoredTerra }));
  expect(translated?.id).toBe(model!.slug);
  expect(translated?.model.status).toBeUndefined();
});

const pricingYaml = `
- model: 'GPT-5.6 Sol[^gpt-56-sol-promo]'
  provider: openai
  release_status: GA
  category: Powerful
  threshold: '≤ 272K'
  tier: Default
  input: $2.00
  cached_input: $0.20
  output: $10.00
  cache_write: $2.50

- model: 'GPT-5.6 Sol[^gpt-56-sol-promo]'
  provider: openai
  release_status: GA
  category: Powerful
  threshold: '> 272K'
  tier: 'Long context'
  input: $4.00
  cached_input: $0.40
  output: $15.00
  cache_write: $5.00
`;

test("parses rows straight from the docs YAML format", () => {
  const models = parseGitHubCopilotPricing(Bun.YAML.parse(pricingYaml));
  expect(models).toHaveLength(1);
  expect(models[0]?.slug).toBe("gpt-5.6-sol");
  expect(buildGitHubCopilotCost(models[0]!)).toEqual({
    input: 2,
    output: 10,
    cache_read: 0.2,
    cache_write: 2.5,
    tiers: [{
      tier: { type: "context", size: 272_000 },
      input: 4,
      output: 15,
      cache_read: 0.4,
      cache_write: 5,
    }],
  });
});

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function scratchProvider(files: Record<string, string>, labs: string[]) {
  const root = await mkdtemp(path.join(os.tmpdir(), "github-copilot-sync-v2-test-"));
  roots.push(root);
  const modelsDir = path.join(root, "providers/github-copilot/models");
  await mkdir(modelsDir, { recursive: true });
  await Bun.write(path.join(root, "providers/github-copilot/provider.toml"), await Bun.file("providers/github-copilot/provider.toml").text());
  for (const lab of labs) {
    await Bun.write(path.join(root, "models", `${lab}.toml`), await Bun.file(`models/${lab}.toml`).text());
  }
  for (const [file, text] of Object.entries(files)) await Bun.write(path.join(modelsDir, file), text);
  return modelsDir;
}

test("runner patches prices in v2 files in place and keeps MIME, flags, status and API tables", async () => {
  const haiku = await Bun.file("providers/github-copilot/models/claude-haiku-4.5.toml").text();
  const sol = await Bun.file("providers/github-copilot/models/gpt-5.6-sol.toml").text();
  const retired = 'schema = 2\nbase_model = "openai/gpt-5.5"\nstatus = "deprecated"\n\n[capabilities]\nreasoning = { supported = true, effort = ["low", "medium", "high"] }\n\n[cost.text.input]\nprice = 5\n\n[cost.text.output]\nprice = 30\n';
  const modelsDir = await scratchProvider({
    "claude-haiku-4.5.toml": haiku.replace("[cost.text.output]\nprice = 5", "[cost.text.output]\nprice = 6"),
    "gpt-5.6-sol.toml": sol.replace("when = { context = { gt = 272_000 } }\nprice = 30", "when = { context = { gt = 272_000 } }\nprice = 31"),
    "gpt-5.5.toml": retired,
  }, ["anthropic/claude-haiku-4-5", "openai/gpt-5.6-sol", "openai/gpt-5.5"]);
  const rows = [
    row({ model: "Claude Haiku 4.5", provider: "anthropic", input: "$1.00", cached_input: "$0.10", cache_write: "$1.25", output: "$5.00" }),
    row({ model: "GPT-5.6 Sol", threshold: "≤ 272K", tier: "Default", input: "$4.00", cached_input: "$0.40", cache_write: "$5.00", output: "$20.00" }),
    row({ model: "GPT-5.6 Sol", threshold: "> 272K", tier: "Long context", input: "$8.00", cached_input: "$0.80", cache_write: "$10.00", output: "$30.00" }),
  ];
  const provider = { ...githubCopilot, modelsDir, fetchModels: async () => ({ pricing: rows, page: "", retirements: [] }) };

  expect(await syncProvider(provider)).toMatchObject({ created: 0, updated: 2, deleted: 0, unchanged: 1 });
  expect(await Bun.file(path.join(modelsDir, "claude-haiku-4.5.toml")).text()).toBe(haiku);
  expect(await Bun.file(path.join(modelsDir, "gpt-5.6-sol.toml")).text()).toBe(sol);
  expect(await Bun.file(path.join(modelsDir, "gpt-5.5.toml")).text()).toBe(retired);
  expect(await syncProvider(provider)).toMatchObject({ created: 0, updated: 0, deleted: 0, unchanged: 3 });
});

test("a price update keeps the mid-conversation flags copied from Anthropic", async () => {
  const opus = await Bun.file("providers/github-copilot/models/claude-opus-4.8.toml").text();
  const modelsDir = await scratchProvider({
    "claude-opus-4.8.toml": opus.replace("[cost.text.output]\nprice = 25", "[cost.text.output]\nprice = 26"),
  }, ["anthropic/claude-opus-4-8"]);
  const rows = [
    row({ model: "Claude Opus 4.8", provider: "anthropic", input: "$5.00", cached_input: "$0.50", cache_write: "$6.25", output: "$25.00" }),
  ];
  const provider = { ...githubCopilot, modelsDir, fetchModels: async () => ({ pricing: rows, page: "", retirements: [] }) };

  expect(await syncProvider(provider)).toMatchObject({ updated: 1 });
  const synced = await Bun.file(path.join(modelsDir, "claude-opus-4.8.toml")).text();
  expect(Bun.TOML.parse(synced)).toMatchObject({
    api: { messages: { capabilities: { system_updates: true } } },
    cost: { text: { output: { price: 25 } } },
  });
  expect(synced).toBe(opus);
});

test("runner removes retired files, keeps scheduled ones active with a notice and keeps other unpriced files", async () => {
  const grok = 'schema = 2\nbase_model = "xai/grok-4.6"\n\n[capabilities]\nreasoning = { supported = true, effort = ["low", "medium", "high"] }\n\n[cost.text.input]\nprice = 2\ncache = { read = 0.5 }\n\n[cost.text.output]\nprice = 6\n';
  const sol = await Bun.file("providers/github-copilot/models/gpt-5.6-sol.toml").text();
  const kept = 'schema = 2\nbase_model = "openai/gpt-5.5"\n\n[capabilities]\nreasoning = { supported = true, effort = ["low", "medium", "high"] }\n\n[cost.text.input]\nprice = 5\n\n[cost.text.output]\nprice = 30\n';
  const modelsDir = await scratchProvider({
    "grok-4.6.toml": grok,
    "gpt-5.6-sol.toml": sol,
    "gpt-5.5.toml": kept,
    "kimi-k2.7-code.toml": kept,
  }, ["xai/grok-4.6", "openai/gpt-5.6-sol", "openai/gpt-5.5"]);
  const rows = [
    row({ model: "Grok 4.6", provider: "xai", input: "$2.00", cached_input: "$0.50", output: "$6.00" }),
    row({ model: "GPT-5.6 Sol", threshold: "≤ 272K", tier: "Default", input: "$4.00", cached_input: "$0.40", cache_write: "$5.00", output: "$20.00" }),
    row({ model: "GPT-5.6 Sol", threshold: "> 272K", tier: "Long context", input: "$8.00", cached_input: "$0.80", cache_write: "$10.00", output: "$30.00" }),
  ];
  const retirements = [retirement("Kimi K2.7 Code", "2026-10-02"), retirement("Grok 4.6", "2999-01-01")];
  const provider = { ...githubCopilot, modelsDir, fetchModels: async () => ({ pricing: rows, page: "", retirements }) };

  expect(await syncProvider(provider, { dryRun: true })).toMatchObject({ created: 0, updated: 0, deleted: 1, unchanged: 3 });
  expect(await Bun.file(path.join(modelsDir, "kimi-k2.7-code.toml")).exists()).toBe(true);

  const synced = await syncProvider(provider);
  expect(synced).toMatchObject({ created: 0, updated: 0, deleted: 1, unchanged: 3 });
  expect(synced.notices).toContain(
    "GitHub Copilot schedules `grok-4.6` for retirement on 2999-01-01; it is removed once that date passes.",
  );
  expect(await Bun.file(path.join(modelsDir, "kimi-k2.7-code.toml")).exists()).toBe(false);
  expect(await Bun.file(path.join(modelsDir, "gpt-5.5.toml")).text()).toBe(kept);
  expect(await Bun.file(path.join(modelsDir, "grok-4.6.toml")).text()).toBe(grok);
  expect(await Bun.file(path.join(modelsDir, "gpt-5.6-sol.toml")).text()).toBe(sol);
  expect(await syncProvider(provider)).toMatchObject({ created: 0, updated: 0, deleted: 0, unchanged: 3 });
});

test("runner removes nothing when a model fails to translate", async () => {
  const kept = await Bun.file("providers/github-copilot/models/gpt-5.6-sol.toml").text();
  const modelsDir = await scratchProvider({ "kimi-k2.7-code.toml": kept, "gpt-5.6-sol.toml": kept }, ["openai/gpt-5.6-sol"]);
  const rows = [row({ model: "GPT-5.6 Sol", tier: "Standard" })];
  const provider = { ...githubCopilot, modelsDir, fetchModels: async () => ({ pricing: rows, page: "", retirements: [retirement("Kimi K2.7 Code", "2026-10-02")] }) };

  expect(await syncProvider(provider)).toMatchObject({ deleted: 0 });
  expect(await Bun.file(path.join(modelsDir, "kimi-k2.7-code.toml")).exists()).toBe(true);
});

test("runner still reports a model scheduled for retirement that has no local file", async () => {
  const sol = await Bun.file("providers/github-copilot/models/gpt-5.6-sol.toml").text();
  const modelsDir = await scratchProvider({ "gpt-5.6-sol.toml": sol }, ["openai/gpt-5.6-sol"]);
  const rows = [
    row({ model: "GPT-5.6 Sol", threshold: "≤ 272K", tier: "Default", input: "$4.00", cached_input: "$0.40", cache_write: "$5.00", output: "$20.00" }),
    row({ model: "GPT-5.6 Sol", threshold: "> 272K", tier: "Long context", input: "$8.00", cached_input: "$0.80", cache_write: "$10.00", output: "$30.00" }),
    row({ model: "Grok 4.7", provider: "xai" }),
  ];
  const retirements = [retirement("Grok 4.7", "2999-01-01"), retirement("Kimi K2.7 Code", "2999-01-01")];
  const provider = { ...githubCopilot, modelsDir, fetchModels: async () => ({ pricing: rows, page: "", retirements }) };

  const result = await syncProvider(provider, { dryRun: true });
  expect(result).toMatchObject({ created: 0, updated: 0, deleted: 0 });
  // Priced and scheduled for retirement: reported. Only in the retirement table: not.
  expect(result.notices.join("\n")).toContain("`grok-4.7`");
  expect(result.notices.join("\n")).not.toContain("kimi-k2.7-code");
});

// The footnotes on https://docs.github.com/en/copilot/reference/copilot-billing/models-and-pricing (2026-12-18), verbatim.
const promoPage = `
## Footnotes

[^mai-code-2-promo]: {% data variables.copilot.mai_code_2 %} is available at the promotional pricing of $0.50 per 1M input tokens, $0.025 per 1M cached input tokens, and $2.50 per 1M output tokens until May 17, 2027. Starting May 17, 2027, pricing is $1.00 per 1M input tokens, $0.05 per 1M cached input tokens, and $5.00 per 1M output tokens.
[^mai-code-2-flash-promo]: {% data variables.copilot.mai_code_2_flash %} is available at the promotional pricing of $0.05 per 1M input tokens, $0.005 per 1M cached input tokens, and $0.25 per 1M output tokens until May 17, 2027. Starting May 17, 2027, pricing is $0.10 per 1M input tokens, $0.01 per 1M cached input tokens, and $0.50 per 1M output tokens.
`;

const maiRows = [
  row({ model: "MAI Code 2[^mai-code-2-promo]", provider: "microsoft", category: "Powerful", input: "$0.50", cached_input: "$0.025", output: "$2.50" }),
  row({ model: "MAI Code 2 Flash[^mai-code-2-flash-promo]", provider: "microsoft", category: "Lightweight", input: "$0.05", cached_input: "$0.005", output: "$0.25" }),
];

const promoRule = { when: { date: { lt: "2027-05-17" } }, factor: { text: 0.5 } };

function promoSource(page = promoPage, pricing: GitHubCopilotPricingRow[] = maiRows, day = "2026-12-18") {
  return parseGitHubCopilotSource({ pricing, retirements: [], page }, day);
}

function promoV2Set(model: GitHubCopilotPricingModel, slug: string) {
  const set = githubCopilot.translateModel(model, translationContext({ [slug]: authoredTerra }))?.v2Set;
  return set?.["cost.multipliers"] as (current: unknown) => unknown;
}

test("reads MAI Code 2 and MAI Code 2 Flash launch promotions from the pricing page's footnotes", () => {
  const models = promoSource();
  expect(models.map(({ slug, promo }) => ({ slug, promo }))).toEqual([
    { slug: "mai-code-2", promo: { until: "2027-05-17", factor: 0.5, standard: { input: 1, cached_input: 0.05, output: 5 }, active: true } },
    { slug: "mai-code-2-flash", promo: { until: "2027-05-17", factor: 0.5, standard: { input: 0.1, cached_input: 0.01, output: 0.5 }, active: true } },
  ]);
  expect(githubCopilot.translateModel(models[0]!, translationContext({ "mai-code-2": authoredTerra }))?.model.cost)
    .toMatchObject({ input: 1, cache_read: 0.05, output: 5 });
  expect(githubCopilot.translateModel(models[1]!, translationContext({ "mai-code-2-flash": authoredTerra }))?.model.cost)
    .toMatchObject({ input: 0.1, cache_read: 0.01, output: 0.5 });
  expect(promoV2Set(models[0]!, "mai-code-2")(undefined)).toEqual([promoRule]);
});

test("the promotion multiplier replaces an old one, keeps other multipliers and goes once the promotion ends", () => {
  const tier = { when: { service_tier: { equals: "priority" } }, factor: 2 };
  const old = { when: { date: { lt: "2027-01-01" } }, factor: { text: 0.8 } };
  const [running] = promoSource();
  expect(promoV2Set(running!, "mai-code-2")([tier, old])).toEqual([tier, promoRule]);
  expect(promoV2Set(running!, "mai-code-2")([old, tier, old])).toEqual([promoRule, tier]);

  const [ended] = promoSource(promoPage, maiRows, "2027-05-17");
  expect(ended?.promo).toMatchObject({ active: false });
  expect(githubCopilot.translateModel(ended!, translationContext({ "mai-code-2": authoredTerra }))?.model.cost)
    .toMatchObject({ input: 1, cache_read: 0.05, output: 5 });
  expect(promoV2Set(ended!, "mai-code-2")([tier, promoRule])).toEqual([tier]);
  expect(promoV2Set(ended!, "mai-code-2")([promoRule])).toBeUndefined();
  expect(promoSource(promoPage, maiRows, "2027-05-16")[0]?.promo).toMatchObject({ active: true });

  // No promotion footnote: an owned date multiplier left in the file goes too.
  const [plain] = promoSource("", [row({ model: "MAI Code 2", provider: "microsoft", input: "$1.00", cached_input: "$0.05", output: "$5.00" })]);
  expect(plain?.promo).toBeUndefined();
  expect(promoV2Set(plain!, "mai-code-2")([promoRule, tier])).toEqual([tier]);
});

test("throws on a promotion footnote it can't read exactly", () => {
  const footnote = promoPage.split("\n").find((line) => line.startsWith("[^mai-code-2-promo]"))!;
  const page = (text: string) => promoPage.replace(footnote, text);
  const cases: Array<[string, string, RegExp]> = [
    ["reworded", page(footnote.replace("promotional pricing of", "promotional price of")), /Unparseable/],
    ["no single factor", page(footnote.replace("$0.05 per 1M cached input tokens", "$0.06 per 1M cached input tokens")), /one discount factor/],
    ["not a discount", page(footnote.replace("pricing is $1.00", "pricing is $0.25")), /one discount factor/],
    ["other listed prices", page(footnote.replace("$2.50 per 1M output", "$2.60 per 1M output")), /other prices than the table/],
    ["other start date", page(footnote.replace("Starting May 17, 2027", "Starting May 18, 2027")), /standard pricing starts/],
    ["impossible date", page(footnote.replaceAll("May 17, 2027", "February 30, 2027")), /Invalid date/],
    ["missing footnote", page(""), /missing from the pricing page/],
  ];
  for (const [, text, error] of cases) expect(() => promoSource(text)).toThrow(error);

  const tiered = [
    row({ model: "MAI Code 2[^mai-code-2-promo]", tier: "Default", input: "$0.50", cached_input: "$0.025", output: "$2.50" }),
    row({ model: "MAI Code 2[^mai-code-2-promo]", tier: "Long context", threshold: "> 200K", input: "$1.00", cached_input: "$0.05", output: "$5.00" }),
  ];
  expect(() => promoSource(promoPage, tiered)).toThrow(/exactly one pricing row/);
  const withCacheWrite = [row({ ...maiRows[0], cache_write: "$0.60" })];
  expect(() => promoSource(promoPage, withCacheWrite)).toThrow(/cache write/);
});

test("runner writes MAI Code 2's standard prices with the promotion multiplier, then drops it once the promotion ends", async () => {
  const synced = await Bun.file("providers/github-copilot/models/mai-code-2.toml").text();
  const promoBase = synced
    .replace("[cost.text.input]\nprice = 1\ncache = { read = 0.05 }", "[cost.text.input]\nprice = 0.5\ncache = { read = 0.025 }")
    .replace("[cost.text.output]\nprice = 5\n", "[cost.text.output]\nprice = 2.5\n")
    .replace(/\n\[\[cost\.multipliers\]\]\nwhen = \{ date = \{ lt = "2027-05-17" \} \}\nfactor = \{ text = 0\.5 \}\n/u, "");
  expect(promoBase).not.toBe(synced);
  const modelsDir = await scratchProvider({ "mai-code-2.toml": promoBase }, ["microsoft/mai-code-2"]);
  const source = async () => ({ pricing: [maiRows[0]!], retirements: [], page: promoPage });
  const running = { ...githubCopilot, modelsDir, fetchModels: source, parseModels: (raw: unknown) => parseGitHubCopilotSource(raw, "2026-12-18") };

  expect(await syncProvider(running)).toMatchObject({ updated: 1 });
  expect(await Bun.file(path.join(modelsDir, "mai-code-2.toml")).text()).toBe(synced);
  expect(await syncProvider(running)).toMatchObject({ updated: 0, unchanged: 1 });

  const ended = { ...running, parseModels: (raw: unknown) => parseGitHubCopilotSource(raw, "2027-05-17") };
  expect(await syncProvider(ended)).toMatchObject({ updated: 1 });
  const after = Bun.TOML.parse(await Bun.file(path.join(modelsDir, "mai-code-2.toml")).text()) as { cost: Record<string, unknown> };
  expect(after.cost.multipliers).toBeUndefined();
  expect(after.cost).toMatchObject({ text: { input: { price: 1, cache: { read: 0.05 } }, output: { price: 5 } } });
});