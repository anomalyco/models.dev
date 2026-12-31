import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { groups, providers, syncProvider, type SyncProvider } from "../src/sync/index.js";
import { fetchRouterPlusModels, parseRouterPlusModels, routerplus, type RouterPlusModel } from "../src/sync/providers/routerplus.js";

const LAB = `schema = 2
name = "Test Model"
description = "Fixture lab model"
family = "glm"
open_weights = false
release_date = "2026-08-14"

[modalities]
input = ["text"]
output = ["text"]

[capabilities]
tools = { supported = true }
reasoning = { supported = true }
temperature = true
top_p = true
top_k = true

[limit]
context = 1_000_000
output = 128_000
`;

const FILE = `# Fixture header: the sync keeps it.
schema = 2
base_model = "lab/test"

[capabilities]
reasoning = { supported = true, effort = ["low", "high"] }
cache = { explicit = { ttl = ["5m"] } }

[cost.text.input]
price = 1
cache = { read = 0.1, write = { "5m" = 1.25 } }

[cost.text.output]
price = 5
`;

const TIERED = `${FILE.replace("\n[cost.text.output]", `
[[cost.text.input.overrides]]
when = { context = { gt = 272_000 } }
price = 2
cache = { read = 0.2, write = { "5m" = 2.5 } }

[cost.text.output]`)}
[[cost.text.output.overrides]]
when = { context = { gt = 272_000 } }
price = 7.5
`;

function row(overrides: Partial<RouterPlusModel> = {}): RouterPlusModel {
  return {
    id: "test",
    output_modalities: ["text"],
    context_length: 1_000_000,
    max_output_tokens: 128_000,
    pricing_usd_per_million: { prompt: "1", cached_prompt: "0.10", cache_write: "1.25", completion: "5" },
    ...overrides,
  };
}

/** Enough other chat rows to pass the truncation check. */
const filler = Array.from({ length: 60 }, (_, index) => row({ id: `filler-${index}` }));

async function sync(rows: RouterPlusModel[], files: Record<string, string> = { test: FILE }) {
  const root = await mkdtemp(path.join(tmpdir(), "routerplus-sync-"));
  try {
    const modelsDir = path.join(root, "providers", "routerplus", "models");
    await mkdir(modelsDir, { recursive: true });
    await mkdir(path.join(root, "models", "lab"), { recursive: true });
    await writeFile(path.join(root, "models", "lab", "test.toml"), LAB);
    await writeFile(path.join(root, "providers", "routerplus", "provider.toml"), `name = "RouterPlus"
env = ["TM_API_KEY"]
npm = "@ai-sdk/openai-compatible"
opencodeai = "@opencode/ai/providers/openai-compatible"
doc = "https://app.routerplus.com/docs/models"
api = "https://api.routerplus.com/v1"
`);
    for (const [id, text] of Object.entries(files)) await writeFile(path.join(modelsDir, `${id}.toml`), text);
    const provider: SyncProvider<RouterPlusModel> = {
      ...routerplus,
      modelsDir,
      fetchModels: async () => ({ models: [...rows, ...filler] }),
    };
    const result = await syncProvider(provider, { openIssues: false });
    const text = await readFile(path.join(modelsDir, "test.toml"), "utf8").catch(() => undefined);
    return { result, text };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("RouterPlus is registered as an aggregator", () => {
  expect(providers.routerplus).toBe(routerplus);
  expect(groups.aggregators).toContain("routerplus");
});

test("an unchanged row leaves the file byte-identical", async () => {
  const { result, text } = await sync([row()]);
  expect(result.status).toBe("unchanged");
  expect(text).toBe(FILE);
});

test("prices and limits update in place and hand-authored fields stay", async () => {
  const { result, text } = await sync([row({
    context_length: 1_048_576,
    pricing_usd_per_million: { prompt: "0.8", cached_prompt: "0.08", cache_write: "1", completion: "4" },
  })]);
  expect(result.updated).toBe(1);
  expect(text).toStartWith("# Fixture header: the sync keeps it.\n");
  expect(Bun.TOML.parse(text!)).toEqual({
    schema: 2,
    base_model: "lab/test",
    capabilities: {
      reasoning: { supported: true, effort: ["low", "high"] },
      cache: { explicit: { ttl: ["5m"] } },
    },
    limit: { context: 1_048_576 },
    cost: { text: { input: { price: 0.8, cache: { read: 0.08, write: { "5m": 1 } } }, output: { price: 4 } } },
  });
});

test("null limits and a missing price keep the file's values", async () => {
  const { text } = await sync([row({ context_length: null, max_output_tokens: null, pricing_usd_per_million: undefined })]);
  expect(text).toBe(FILE);
});

test("long-context prices stay, and a base price change on them is reported", async () => {
  const same = await sync([row()], { test: TIERED });
  expect(same.text).toBe(TIERED);
  expect(same.result.notices.join("\n")).not.toContain("long-context");

  const { result, text } = await sync(
    [row({ pricing_usd_per_million: { prompt: "2", cached_prompt: "0.10", cache_write: "1.25", completion: "5" } })],
    { test: TIERED },
  );
  const input = (Bun.TOML.parse(text!) as any).cost.text.input;
  expect(input.price).toBe(2);
  expect(input.overrides[0].when).toEqual({ context: { gt: 272_000 } });
  expect(result.notices.join("\n")).toContain("`test` has a new base price");
});

test("a temporarily disabled model is kept and a delisted one is removed", async () => {
  const { result, text } = await sync(
    [row({ enabled: false, pricing_usd_per_million: undefined })],
    { test: FILE, gone: FILE },
  );
  expect(text).toBe(FILE);
  expect(result.deleted).toBe(1);
  expect(result.files.map((file) => path.basename(file.path))).toEqual(["gone.toml"]);
});

test("new chat models are reported, not created; other output types are ignored", async () => {
  const { result } = await sync([row(), row({ id: "new-chat" }), row({ id: "new-image", output_modalities: ["image"], context_length: null })]);
  expect(result.created).toBe(0);
  const notices = result.notices.join("\n");
  expect(notices).toContain("new-chat");
  expect(notices).not.toContain("new-image");
});

test("truncated catalogs, malformed prices and failed requests stop the sync", async () => {
  expect(() => parseRouterPlusModels({ models: [row()] })).toThrow("looks truncated");
  expect(() => parseRouterPlusModels({
    models: [...filler, row({ pricing_usd_per_million: { prompt: "", completion: "5" } })],
  })).toThrow("not a non-negative decimal");
  const failing = (async () => new Response("", { status: 503, statusText: "Unavailable" })) as unknown as typeof fetch;
  expect(fetchRouterPlusModels(failing)).rejects.toThrow("503 Unavailable");
});
