import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { groups, providers, syncProvider, syncProviderMatrix, type SyncProvider } from "../src/sync/index.js";
import { buildVoightModel, fetchVoightModels, parseVoightModels, voight, type VoightModel } from "../src/sync/providers/voight.js";

const ID = "qwen/qwen3.8-27b";

const PROVIDER_TOML = `name = "Voight"
env = ["VOIGHT_API_KEY"]
npm = "@ai-sdk/openai-compatible"
opencodeai = "@opencode/ai/providers/openai-compatible"
api = "https://gateway.voight.xyz/v1"
doc = "https://docs.voight.xyz/gateway/introduction"
`;

const LAB_TOML = `schema = 2
name = "Qwen3.8 27B"
description = "Dense 27B vision-language model for coding, agent tasks, and image and video understanding"
family = "qwen"
open_weights = true
release_date = "2026-08-14"

[modalities]
input = ["text", "image/jpeg", "image/png", "video/mp4"]
output = ["text"]

[capabilities]
tools = { supported = true }
reasoning = { supported = true }
temperature = true
top_p = true
top_k = true

[limit]
context = 262_144
output = 131_072
`;

const FILE_TOML = `# Fixture header: the sync keeps it.
schema = 2
base_model = "alibaba/qwen3.8-27b"

[modalities]
input = ["text", "image/jpeg", "image/png"]
output = ["text"]

[capabilities]
top_k = false
reasoning = { supported = true }

[limit]
context = 131_072
output = 16_384

[cost.text.input]
price = 0

[cost.text.output]
price = 0
`;

// GET https://gateway.voight.xyz/v1/models on 2026-12-26, trimmed to the fields the sync reads.
function row(overrides: Partial<VoightModel> = {}): VoightModel {
  return {
    id: ID,
    context_length: 131_072,
    max_output_tokens: 16_384,
    pricing: { prompt: "0", completion: "0", request: "0" },
    free_offer: { requires_verification: true, ends_at: "2027-01-01T00:00:01.000Z" },
    ...overrides,
  };
}

const paid = { pricing: { prompt: "0.0000001", completion: "0.000001" }, free_offer: undefined };
const list = (...data: unknown[]) => ({ object: "list", data });

async function inRoot(run: (modelsDir: string, read: () => Promise<string>) => Promise<void>) {
  const root = await mkdtemp(path.join(tmpdir(), "models-dev-voight-"));
  const modelsDir = path.join(root, "providers", "voight", "models");
  const file = path.join(modelsDir, `${ID}.toml`);
  const lab = path.join(root, "models", "alibaba", "qwen3.8-27b.toml");
  try {
    await mkdir(path.dirname(file), { recursive: true });
    await mkdir(path.dirname(lab), { recursive: true });
    await writeFile(path.join(root, "providers", "voight", "provider.toml"), PROVIDER_TOML);
    await writeFile(file, FILE_TOML);
    await writeFile(lab, LAB_TOML);
    await run(modelsDir, () => readFile(file, "utf8"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function voightAt(modelsDir: string, raw: unknown): SyncProvider<any> {
  return {
    ...voight,
    modelsDir,
    async fetchModels() {
      return raw;
    },
  };
}

test("voight is registered for scheduled and aggregator sync runs without creating or deleting files", () => {
  expect(providers.voight).toBe(voight);
  expect(groups.aggregators).toContain("voight");
  expect(syncProviderMatrix().include).toContainEqual({ provider: "voight", name: "Voight" });
  expect(voight).toMatchObject({ skipCreates: true, trackMissingModels: true, deleteMissing: false });
  expect(voight.skippedNotice([])).toEqual([]);
  expect(voight.missingNotice([])).toEqual([]);
});

test("the request sends no key and reports a failed response", async () => {
  const calls: unknown[][] = [];
  const ok = (async (...args: unknown[]) => {
    calls.push(args);
    return Response.json(list(row()));
  }) as unknown as typeof fetch;
  expect(await fetchVoightModels(ok)).toEqual(JSON.parse(JSON.stringify(list(row()))));
  expect(calls).toEqual([["https://gateway.voight.xyz/v1/models"]]);
  const down = (async () => new Response(null, { status: 503, statusText: "Service Unavailable" })) as unknown as typeof fetch;
  await expect(fetchVoightModels(down)).rejects.toThrow("Voight models request failed: 503 Service Unavailable");
});

test("bad lists are rejected, and $0 needs a free offer", () => {
  expect(parseVoightModels(list(row()))).toHaveLength(1);
  expect(parseVoightModels(list(row(paid)))).toHaveLength(1);
  expect(() => parseVoightModels(list())).toThrow("empty");
  expect(() => parseVoightModels(list(row(), row()))).toThrow("Duplicate");
  expect(() => parseVoightModels(list(row({ free_offer: undefined })))).toThrow("listed at $0 without a free offer");
  for (const prompt of ["", "-0.1", "free"]) {
    expect(() => parseVoightModels(list(row({ pricing: { prompt, completion: "0.1" } })))).toThrow();
  }
});

test("per-token prices become exact USD per million and other cost fields stay", () => {
  const authored = { base_model: "alibaba/qwen3.8-27b", cost: { input: 9, output: 9, cache_read: 0.1 } } as any;
  const built = (prompt: string, completion: string) => buildVoightModel(row({ pricing: { prompt, completion } }), authored).cost;
  expect(built("0.0000014", "0.0000044")).toEqual({ input: 1.4, output: 4.4, cache_read: 0.1 });
  expect(built("0.000000056", "0.00000021")).toEqual({ input: 0.056, output: 0.21, cache_read: 0.1 });
});

test("an unchanged catalog leaves the file as it is", async () => {
  await inRoot(async (modelsDir, read) => {
    const result = await syncProvider(voightAt(modelsDir, list(row())));
    expect(result).toMatchObject({ created: 0, updated: 0, deleted: 0, unchanged: 1 });
    expect(await read()).toBe(FILE_TOML);
  });
});

test("the end of a free offer updates the prices and nothing else", async () => {
  await inRoot(async (modelsDir, read) => {
    const result = await syncProvider(voightAt(modelsDir, list(row(paid))));
    expect(result).toMatchObject({ created: 0, updated: 1, deleted: 0 });
    expect(Bun.TOML.parse(await read())).toEqual({
      ...(Bun.TOML.parse(FILE_TOML) as object),
      cost: { text: { input: { price: 0.1 }, output: { price: 1 } } },
    });
    expect(await read()).toStartWith("# Fixture header: the sync keeps it.\n");
  });
});

test("a limit that matches the lab model is inherited", async () => {
  await inRoot(async (modelsDir, read) => {
    await syncProvider(voightAt(modelsDir, list(row({ context_length: 262_144 }))));
    expect((Bun.TOML.parse(await read()) as any).limit).toEqual({ output: 16_384 });
  });
});

test("new models are reported, and a model the catalog leaves out keeps its file", async () => {
  await inRoot(async (modelsDir, read) => {
    const result = await syncProvider(voightAt(modelsDir, list(row({ ...paid, id: "acme/new" }))));
    expect(result).toMatchObject({ created: 0, updated: 0, deleted: 0 });
    expect(result.notices.join(" ")).toContain("`acme/new`");
    expect(result.notices.join(" ")).toContain(`\`${ID}.toml\``);
    expect(await Bun.file(path.join(modelsDir, "acme", "new.toml")).exists()).toBe(false);
    expect(await read()).toBe(FILE_TOML);
  });
});
