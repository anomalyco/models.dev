import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { groups, providers, syncProvider, type SyncProvider } from "../src/sync/index.js";
import {
  buildEntrimModel,
  entrim,
  fetchEntrimModels,
  parseEntrimModels,
  type EntrimModel,
} from "../src/sync/providers/entrim.js";

const TODAY = "2026-12-18";

// Inline copies of catalog files as of 2026-12-18. The sync deletes shipped Entrim files on their
// retirement dates and rewrites their prices, so the tests must not read the catalog itself.
const PROVIDER_TOML = `name = "Entrim"
env = ["ENTRIM_API_KEY"]
npm = "@ai-sdk/openai-compatible"
opencodeai = "@opencode/ai/providers/openai-compatible"
doc = "https://docs.entrim.ai/model-api/"
api = "https://api.entrim.ai/v1"
`;

const LABS: Record<string, string> = {
  "zhipuai/glm-5.3": `schema = 2
name = "GLM-5.3"
description = "Flagship GLM model for long-horizon coding, agents, and complex project delivery"
family = "glm"
open_weights = true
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
output = 131_072
`,
  "deepseek/deepseek-v4.1-flash-1017": `schema = 2
name = "DeepSeek V4.1 Flash 1017"
description = "October 17 update of DeepSeek V4.1 Flash with improved reasoning, coding, agentic tasks, and visual understanding"
family = "deepseek-flash"
open_weights = true
knowledge = "2025-05"
release_date = "2026-10-17"
license = "MIT"

[modalities]
input = ["text", "image/jpeg", "image/png", "image/gif", "image/webp"]
output = ["text"]

[capabilities]
tools = { supported = true }
reasoning = { supported = true }
temperature = true
top_p = true
top_k = true

[limit]
context = 1_000_000
output = 384_000
`,
  "alibaba/qwen3.8-27b": `schema = 2
name = "Qwen3.8 27B"
description = "Dense 27B vision-language model for coding, agent tasks, and image and video understanding"
family = "qwen"
open_weights = true
release_date = "2026-08-14"

[modalities]
input = ["text", "image/bmp", "image/jpeg", "image/png", "image/tiff", "image/webp", "image/heic", "video/mp4", "video/x-msvideo", "video/x-matroska", "video/quicktime", "video/x-flv", "video/x-ms-wmv"]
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
`,
  "alibaba/qwen3-embedding-8b": `schema = 2
type = "embedding"
name = "Qwen3 Embedding 8B"
description = "Multilingual text embedding model for retrieval, code search, classification, and clustering"
family = "qwen-embedding"
open_weights = true
release_date = "2025-06-05"
license = "Apache-2.0"

[modalities]
input = ["text"]
output = ["embedding"]

[capabilities]
tools = { supported = false }
reasoning = { supported = false }
temperature = false
top_p = false
top_k = false

[limit]
context = 32_768
output = 0
`,
};

const FILE_TEXT: Record<string, string> = {
  "zai-org/GLM-5.3": `# Fixture header: the sync keeps it.
schema = 2
base_model = "zhipuai/glm-5.3"

[capabilities]
tools = { supported = true, strict = true, choice = ["auto", "required"] }
reasoning = { supported = true, default = { type = "effort", value = "max" }, effort = [
  "low",
  "high",
  "max",
] }
structured_output = true
cache = { implicit = true }

[api.chat-completions]
compatibility = { reasoning_field = "reasoning_content" }

[cost.text.input]
price = 0.5
cache = { read = 0.15 }

[cost.text.output]
price = 2
`,
  "deepseek-ai/DeepSeek-V4.1-Flash-1017": `# Fixture header: the sync keeps it.
schema = 2
base_model = "deepseek/deepseek-v4.1-flash-1017"
status = "deprecated"

[capabilities]
tools = { supported = true, strict = true, choice = ["auto", "required"] }
reasoning = { supported = true, default = { type = "effort", value = "high" }, effort = [
  "none",
  "low",
  "high",
  "max",
] }
structured_output = true
cache = { implicit = true }

[api.chat-completions]
compatibility = { reasoning_field = "reasoning_content" }

[cost.text.input]
price = 0.2
cache = { read = 0.005 }

[cost.text.output]
price = 0.6
`,
  "Qwen/Qwen3.8-27B": `# Fixture header: the sync keeps it.
schema = 2
base_model = "alibaba/qwen3.8-27b"
status = "deprecated"

[limit]
output = 65_536

[capabilities]
tools = { supported = true, strict = true, choice = ["auto", "required"] }
reasoning = { supported = true, default = { type = "effort", value = "xhigh" }, effort = [
  "none",
  "low",
  "medium",
  "xhigh",
] }
structured_output = true
cache = { implicit = true }

[api.chat-completions]
compatibility = { reasoning_field = "reasoning_content" }

[cost.text.input]
price = 0.1
cache = { read = 0.04 }

[cost.text.output]
price = 0.4
`,
  "Qwen/Qwen3-Embedding-8B": `# Fixture header: the sync keeps it.
schema = 2
v2_only = true
base_model = "alibaba/qwen3-embedding-8b"

[api.embeddings]
sdk = { opencodeai = "none" }

[cost.text.input]
price = 0.01

[cost.text.output]
price = 0
`,
};

const FILES = Object.fromEntries(
  Object.entries(FILE_TEXT).map(([id, text]) => [id, { id, text, toml: Bun.TOML.parse(text) as Record<string, any> }]),
);

// GET https://api.entrim.ai/v1/models, trimmed to the fields the sync reads.
const API_LIST = {
  object: "list",
  data: [
    {
      id: "deepseek-ai/DeepSeek-V4.1-Flash-1017-Uncensored",
      object: "model",
      beta: false,
      max_input_tokens: 1_048_576,
      max_output_tokens: 393_216,
      status: "deprecated",
      retires_at: "2026-12-28",
      pricing: { prompt: "0.0000003", completion: "0.000001", input_cache_read: "0.00000001" },
    },
    {
      id: "deepseek-ai/DeepSeek-V4.1-Flash-1017",
      object: "model",
      beta: false,
      max_input_tokens: 1_048_576,
      max_output_tokens: 393_216,
      status: "deprecated",
      retires_at: "2026-12-28",
      pricing: { prompt: "0.0000002", completion: "0.0000006", input_cache_read: "0.000000005" },
    },
    {
      id: "deepseek-ai/DeepSeek-V4.1-Flash-1214-Uncensored",
      object: "model",
      beta: true,
      max_input_tokens: 1_048_576,
      max_output_tokens: 393_216,
      status: "beta",
      pricing: { prompt: "0.0000003", completion: "0.000001", input_cache_read: "0.00000001" },
    },
    {
      id: "deepseek-ai/DeepSeek-V4.1-Flash-1214",
      object: "model",
      beta: true,
      max_input_tokens: 1_048_576,
      max_output_tokens: 393_216,
      status: "beta",
      pricing: { prompt: "0.0000002", completion: "0.0000006", input_cache_read: "0.000000005" },
    },
    {
      id: "zai-org/GLM-5.3-Flash-Uncensored",
      object: "model",
      beta: false,
      max_input_tokens: 1_048_576,
      max_output_tokens: 131_072,
      status: "stable",
      pricing: { prompt: "0.0000002", completion: "0.0000005", input_cache_read: "0.00000002" },
    },
    {
      id: "zai-org/GLM-5.3-Flash",
      object: "model",
      beta: false,
      max_input_tokens: 1_048_576,
      max_output_tokens: 131_072,
      status: "stable",
      pricing: { prompt: "0.0000001", completion: "0.00000035", input_cache_read: "0.0000000175" },
    },
    {
      id: "zai-org/GLM-5.3-Uncensored",
      object: "model",
      beta: false,
      max_input_tokens: 1_048_576,
      max_output_tokens: 131_072,
      status: "stable",
      pricing: { prompt: "0.000001", completion: "0.000002", input_cache_read: "0.00000025" },
    },
    {
      id: "zai-org/GLM-5.3",
      object: "model",
      beta: false,
      max_input_tokens: 1_048_576,
      max_output_tokens: 131_072,
      status: "stable",
      pricing: { prompt: "0.0000005", completion: "0.000002", input_cache_read: "0.00000015" },
    },
    {
      id: "Qwen/Qwen3-Embedding-8B",
      object: "model",
      beta: false,
      max_input_tokens: 32_768,
      status: "stable",
      pricing: { prompt: "0.00000001", completion: "0", input_cache_read: "0" },
    },
    {
      id: "Qwen/Qwen3.8-27B",
      object: "model",
      beta: false,
      max_input_tokens: 262_144,
      max_output_tokens: 65_536,
      status: "deprecated",
      retires_at: "2026-12-21",
      pricing: { prompt: "0.0000001", completion: "0.0000004", input_cache_read: "0.00000004" },
    },
  ],
};

function row(overrides: Partial<EntrimModel> = {}): EntrimModel {
  return {
    id: "zai-org/GLM-5.3",
    max_input_tokens: 1_000_000,
    max_output_tokens: 131_072,
    status: "stable",
    pricing: { prompt: "0.0000005", completion: "0.000002", input_cache_read: "0.00000015" },
    ...overrides,
  };
}

async function inRoot(ids: string[], run: (modelsDir: string) => Promise<void>) {
  const root = await mkdtemp(path.join(tmpdir(), "models-dev-entrim-"));
  const modelsDir = path.join(root, "providers", "entrim", "models");
  await mkdir(modelsDir, { recursive: true });
  try {
    await writeFile(path.join(root, "providers", "entrim", "provider.toml"), PROVIDER_TOML);
    for (const id of ids) {
      const { text, toml } = FILES[id]!;
      const destination = path.join(modelsDir, `${id}.toml`);
      await mkdir(path.dirname(destination), { recursive: true });
      await writeFile(destination, text);
      const base = toml.base_model as string | undefined;
      if (base === undefined) continue;
      const lab = path.join(root, "models", `${base}.toml`);
      await mkdir(path.dirname(lab), { recursive: true });
      await writeFile(lab, LABS[base]!);
    }
    await run(modelsDir);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function entrimAt(modelsDir: string, source: () => unknown, today = TODAY): SyncProvider<any> {
  return {
    ...entrim,
    modelsDir,
    parseModels: (raw) => parseEntrimModels(raw, today),
    async fetchModels() {
      return source();
    },
  };
}

const read = (modelsDir: string, id: string) => readFile(path.join(modelsDir, `${id}.toml`), "utf8");

test("entrim is registered for scheduled and direct sync runs without creating files", () => {
  expect(providers.entrim).toBe(entrim);
  expect(groups.direct).toContain("entrim");
  expect(entrim).toMatchObject({ skipCreates: true, trackMissingModels: true, deleteMissing: false });
  expect(entrim.skippedNotice([])).toEqual([]);
});

test("parses the public list and rejects empty, duplicate or malformed rows", () => {
  const models = parseEntrimModels(API_LIST, TODAY);
  expect(models).toHaveLength(10);
  expect(models.find((model) => model.id === "Qwen/Qwen3.8-27B")?.retired).toBe(false);
  const before = parseEntrimModels(API_LIST, "2026-12-21");
  expect(before.find((model) => model.id === "Qwen/Qwen3.8-27B")?.retired).toBe(true);
  expect(before.find((model) => model.id === "deepseek-ai/DeepSeek-V4.1-Flash-1017")?.retired).toBe(false);

  expect(() => parseEntrimModels({ object: "list", data: [] }, TODAY)).toThrow("empty");
  expect(() => parseEntrimModels({ object: "list", data: [row(), row()] }, TODAY)).toThrow("Duplicate");
  expect(() => parseEntrimModels({ object: "list", data: [row({ pricing: { prompt: "bad", completion: "1" } as any })] }, TODAY)).toThrow();
});

test("fetches the public list without auth and fails on an error status", async () => {
  const calls: unknown[][] = [];
  const ok = (async (...args: unknown[]) => {
    calls.push(args);
    return new Response(JSON.stringify(API_LIST));
  }) as unknown as typeof fetch;
  expect(await fetchEntrimModels(ok)).toEqual(API_LIST);
  expect(calls).toEqual([["https://api.entrim.ai/v1/models"]]);
  const down = (async () => new Response("", { status: 503, statusText: "Service Unavailable" })) as unknown as typeof fetch;
  await expect(fetchEntrimModels(down)).rejects.toThrow("Entrim models request failed: 503 Service Unavailable");
});

test("converts per-token price strings to per-1M prices and drops a zero cache price", () => {
  const built = buildEntrimModel(
    row({
      id: "zai-org/GLM-5.3-Flash",
      max_input_tokens: 1_048_576,
      pricing: { prompt: "0.0000001", completion: "0.00000035", input_cache_read: "0.0000000175" },
    }),
    {
      base_model: "zhipuai/glm-5.3-flash",
      cost: { input: 99, output: 99, cache_read: 99 },
    },
  );
  expect(built.cost).toEqual({ input: 0.1, output: 0.35, cache_read: 0.0175 });

  const embedding = buildEntrimModel(
    row({
      id: "Qwen/Qwen3-Embedding-8B",
      max_input_tokens: 32_768,
      max_output_tokens: undefined,
      pricing: { prompt: "0.00000001", completion: "0", input_cache_read: "0" },
    }),
    { base_model: "alibaba/qwen3-embedding-8b", cost: { input: 0.01, output: 0 } },
  );
  expect(embedding.cost).toEqual({ input: 0.01, output: 0 });
});

test("maps status and keeps the lab's decimal limits when the API renders them in binary", () => {
  const authored: Record<string, any> = { base_model: "deepseek/deepseek-v4.1-flash-1017" };
  const resolved = { ...authored, limit: { context: 1_000_000, output: 384_000 } };
  const deepseek = buildEntrimModel(
    row({
      status: "deprecated",
      retires_at: "2026-12-28",
      max_input_tokens: 1_048_576,
      max_output_tokens: 393_216,
    }),
    authored,
    resolved,
  );
  expect(deepseek.status).toBe("deprecated");
  expect(deepseek.limit).toBeUndefined();

  expect(buildEntrimModel(row({ status: "beta" }), {}).status).toBe("beta");
  expect(buildEntrimModel(row({ status: "alpha" }), {}).status).toBe("alpha");
  expect(buildEntrimModel(row({ status: "stable" }), { status: "beta" }).status).toBeUndefined();
  expect(buildEntrimModel(row({ status: "stable", retires_at: "2026-12-28" }), {}).status).toBeUndefined();
  expect(buildEntrimModel(row({ status: "beta", retires_at: "2026-12-28" }), {}).status).toBe("beta");

  const qwen = buildEntrimModel(
    row({ id: "Qwen/Qwen3.8-27B", max_input_tokens: 262_144, max_output_tokens: 65_536 }),
    { base_model: "alibaba/qwen3.8-27b", limit: { output: 65_536 } } as any,
    { base_model: "alibaba/qwen3.8-27b", limit: { context: 262_144, output: 65_536 } },
  );
  expect(qwen.limit).toEqual({ output: 65_536 });
});

test("every fixture file is a fixed point of the captured API list", async () => {
  const ids = Object.keys(FILES);
  await inRoot(ids, async (modelsDir) => {
    const catalog = { object: "list", data: API_LIST.data.filter((model) => ids.includes(model.id)) };
    const provider = entrimAt(modelsDir, () => catalog);
    for (const result of [await syncProvider(provider), await syncProvider(provider)]) {
      expect(result).toMatchObject({ created: 0, updated: 0, deleted: 0, unchanged: ids.length, notices: [] });
    }
    for (const id of ids) expect(await read(modelsDir, id)).toBe(FILES[id]!.text);
  });
});

test("a price, status and limit update keeps hand-authored capabilities, cache, API and headers", async () => {
  const id = "zai-org/GLM-5.3";
  await inRoot([id], async (modelsDir) => {
    const changed = {
      object: "list",
      data: [
        row({
          status: "beta",
          max_input_tokens: 500_000,
          max_output_tokens: 65_536,
          pricing: { prompt: "0.000001", completion: "0.000004", input_cache_read: "0.0000003" },
        }),
      ],
    };
    const provider = entrimAt(modelsDir, () => changed);
    expect(await syncProvider(provider)).toMatchObject({ created: 0, updated: 1, deleted: 0 });
    const text = await read(modelsDir, id);
    expect(text.startsWith("# Fixture header: the sync keeps it.\n")).toBe(true);
    const toml = Bun.TOML.parse(text) as Record<string, any>;
    expect(toml.status).toBe("beta");
    expect(toml.cost.text.input).toEqual({ price: 1, cache: { read: 0.3 } });
    expect(toml.cost.text.output.price).toBe(4);
    expect(toml.limit).toEqual({ context: 500_000, output: 65_536 });
    expect(toml.capabilities).toEqual(FILES[id]!.toml.capabilities);
    expect(toml.api).toEqual(FILES[id]!.toml.api);
    expect(await syncProvider(provider)).toMatchObject({ updated: 0, unchanged: 1 });
  });
});

test("new remote IDs open a missing-model report instead of creating a file", async () => {
  await inRoot(["zai-org/GLM-5.3"], async (modelsDir) => {
    const catalog = { object: "list", data: [...API_LIST.data, row({ id: "zai-org/GLM-6", status: "stable" })] };
    const result = await syncProvider(entrimAt(modelsDir, () => catalog));
    expect(result).toMatchObject({ created: 0, updated: 0, deleted: 0, unchanged: 1 });
    expect(result.notices.join(" ")).toContain("`zai-org/GLM-6`");
    expect(await Bun.file(path.join(modelsDir, "zai-org/GLM-6.toml")).exists()).toBe(false);
  });
});

test("a model is removed once its retirement date arrives", async () => {
  const qwen = "Qwen/Qwen3.8-27B";
  const catalog = { object: "list", data: [API_LIST.data.at(-1)!] };
  const retired = parseEntrimModels(catalog, "2026-12-21");
  expect(entrim.sourceID(retired[0]!)).toBeUndefined();
  expect(entrim.retiredIDs(retired)).toEqual([qwen]);

  await inRoot([qwen], async (modelsDir) => {
    const before = entrimAt(modelsDir, () => catalog, "2026-12-20");
    expect(await syncProvider(before)).toMatchObject({ updated: 0, deleted: 0, unchanged: 1 });
    const onDate = entrimAt(modelsDir, () => catalog, "2026-12-21");
    expect(await syncProvider(onDate)).toMatchObject({ created: 0, updated: 0, deleted: 1, files: [
      { status: "deleted", path: path.join(modelsDir, `${qwen}.toml`) },
    ] });
  });
});

test("a list cut short keeps the files it leaves out and reports them", async () => {
  const ids = Object.keys(FILES);
  await inRoot(ids, async (modelsDir) => {
    const result = await syncProvider(entrimAt(modelsDir, () => ({ object: "list", data: [API_LIST.data.at(-1)!] })));
    expect(result).toMatchObject({ created: 0, updated: 0, deleted: 0, unchanged: ids.length });
    expect(result.notices.join(" ")).toContain("`zai-org/GLM-5.3.toml`");
    for (const id of ids) expect(await read(modelsDir, id)).toBe(FILES[id]!.text);
  });
});

test("zero and negative limits count as missing", async () => {
  const id = "zai-org/GLM-5.3";
  const authored = { base_model: "zhipuai/glm-5.3", limit: { context: 200_000, output: 64_000 } } as any;
  for (const bad of [0, -1]) {
    const model = row({ max_input_tokens: bad, max_output_tokens: bad });
    expect(buildEntrimModel(model, authored).limit).toEqual(authored.limit);
    expect(buildEntrimModel(model, { base_model: "zhipuai/glm-5.3" }).limit).toBeUndefined();
    await inRoot([id], async (modelsDir) => {
      const provider = entrimAt(modelsDir, () => ({ object: "list", data: [model] }));
      expect(await syncProvider(provider)).toMatchObject({ updated: 0, deleted: 0, unchanged: 1 });
      expect(await read(modelsDir, id)).toBe(FILES[id]!.text);
    });
  }
});

test("an empty or duplicate list fails before deleting anything", async () => {
  await inRoot(["zai-org/GLM-5.3"], async (modelsDir) => {
    await expect(syncProvider(entrimAt(modelsDir, () => ({ object: "list", data: [] })))).rejects.toThrow("empty");
    await expect(syncProvider(entrimAt(modelsDir, () => ({ object: "list", data: [row(), row()] })))).rejects.toThrow("Duplicate");
    expect(await read(modelsDir, "zai-org/GLM-5.3")).toBe(FILES["zai-org/GLM-5.3"]!.text);
  });
});
