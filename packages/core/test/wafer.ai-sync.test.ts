import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { groups, providers, syncProvider, syncProviderMatrix, type SyncProvider } from "../src/sync/index.js";
import { rawLabModel } from "../src/sync/providers/openrouter.js";
import {
  buildWaferModel,
  fetchWaferModels,
  parseWaferModels,
  waferAi,
  type WaferModel,
} from "../src/sync/providers/wafer.ai.js";

// Inline provider and lab files, trimmed, with the prices and limits of the list captured below. The sync rewrites
// prices and limits in the catalog, so the tests must not read the catalog itself.
const PROVIDER_TOML = `name = "Wafer"
env = ["WAFER_API_KEY"]
npm = "@ai-sdk/openai-compatible"
opencodeai = "@opencode/ai/providers/openai-compatible"
api = "https://pass.wafer.ai/v1"
doc = "https://docs.wafer.ai/serverless/models"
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
  "moonshotai/kimi-k3.1-pro": `schema = 2
name = "Kimi K3.1 Pro"
description = "Multimodal Kimi model with a 1M-token context window and always-on reasoning, for coding, 3D creation and financial research"
family = "kimi-pro"
open_weights = true
release_date = "2026-10-23"

[modalities]
input = ["text", "image/jpeg", "image/png", "image/gif", "image/webp", "video/mp4"]
output = ["text"]

[capabilities]
tools = { supported = true }
reasoning = { supported = true }
temperature = false
top_p = false
top_k = false

[limit]
context = 1_048_576
output = 1_048_576
`,
  "alibaba/qwen3.8-27b": `schema = 2
name = "Qwen3.8 27B"
description = "Dense 27B vision-language model for coding, agent tasks, and image and video understanding"
family = "qwen"
open_weights = true
release_date = "2026-08-14"

[modalities]
input = ["text", "image/bmp", "image/jpeg", "image/png", "image/webp", "video/mp4"]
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
  "deepseek/deepseek-v4.1-flash": `schema = 2
name = "DeepSeek V4.1 Flash"
description = "DeepSeek V4.1 Flash model for reasoning and agentic coding"
family = "deepseek-flash"
open_weights = true
knowledge = "2025-05"
release_date = "2026-09-10"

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
};

const FILE_TEXT: Record<string, string> = {
  "GLM-5.3": `# Fixture header: the sync keeps it.
schema = 2
base_model = "zhipuai/glm-5.3"

[capabilities]
reasoning = { supported = true, default = { type = "effort", value = "low" }, effort = ["low", "high", "max"] }
structured_output = true
cache = { implicit = true }

[limit]
context = 1_048_576

[api.chat-completions]
compatibility = { reasoning_field = "reasoning_content" }

[cost.text.input]
price = 0.179
cache = { read = 0.178 }

[cost.text.output]
price = 1.4
`,
  "Kimi-K3.1-Pro": `# Fixture header: the sync keeps it.
schema = 2
base_model = "moonshotai/kimi-k3.1-pro"
description = "Fixture description: the sync keeps it."

[modalities]
input = ["text", "image/jpeg", "image/png"]
output = ["text"]

[capabilities]
reasoning = { supported = true, default = { type = "effort", value = "none" }, effort = ["none", "high", "max"] }
structured_output = true
cache = { implicit = true }
temperature = true
top_p = true
top_k = true

[limit]
context = 770_000
output = 131_072

[api.chat-completions]
compatibility = { reasoning_field = "reasoning_content" }

[cost.text.input]
price = 1.8
cache = { read = 0.18 }

[cost.text.output]
price = 9
`,
  "Qwen3.8-27B": `# Fixture header: the sync keeps it.
schema = 2
base_model = "alibaba/qwen3.8-27b"

[modalities]
input = ["text", "image/jpeg", "image/png"]
output = ["text"]

[capabilities]
reasoning = { supported = true, default = { type = "effort", value = "xhigh" }, effort = ["none", "low", "medium", "xhigh"] }
structured_output = true
cache = { implicit = true }

[api.chat-completions]
compatibility = { reasoning_field = "reasoning_content" }

[cost.text.input]
price = 0.06
cache = { read = 0.05 }

[cost.text.output]
price = 1.96
`,
  "DeepSeek-V4.1-Flash": `# Fixture header: the sync keeps it.
schema = 2
base_model = "deepseek/deepseek-v4.1-flash"

[modalities]
input = ["text", "image/jpeg", "image/png"]
output = ["text"]

[capabilities]
reasoning = { supported = true, default = { type = "effort", value = "none" }, effort = ["none", "low", "high", "max"] }
structured_output = true
cache = { implicit = true }

[limit]
context = 1_048_576

[api.chat-completions]
compatibility = { reasoning_field = "reasoning_content" }

[cost.text.input]
price = 0.19
cache = { read = 0.012 }

[cost.text.output]
price = 0.65
`,
};

const FILES = Object.fromEntries(
  Object.entries(FILE_TEXT).map(([id, text]) => [id, { id, text, toml: Bun.TOML.parse(text) as Record<string, any> }]),
);

// GET https://pass.wafer.ai/v1/models on 2026-12-20, trimmed to the fields the sync reads plus the reasoning efforts
// it leaves to the files.
const API_LIST = {
  object: "list",
  data: [
    {
      id: "Ergo",
      object: "model",
      wafer: {
        context_length: 1_048_576,
        max_output_tokens: 131_072,
        pricing: {
          currency: "usd",
          input_cents_per_million: 100,
          output_cents_per_million: 300,
          cache_read_cents_per_million: 3,
        },
      },
    },
    {
      id: "GLM-5.3",
      object: "model",
      wafer: {
        context_length: 1_048_576,
        max_output_tokens: 1_048_576,
        capabilities: { reasoning_effort: { efforts: ["none", "low", "high", "max"], default: "low" } },
        pricing: {
          currency: "usd",
          input_cents_per_million: 18,
          input_microcents_per_million: 17_900_000,
          output_cents_per_million: 140,
          cache_read_cents_per_million: 18,
          cache_read_microcents_per_million: 17_800_000,
        },
      },
    },
    {
      id: "Qwen3.8-27B",
      object: "model",
      wafer: {
        context_length: 262_144,
        max_output_tokens: null,
        capabilities: { reasoning_effort: { efforts: ["none", "low", "medium", "high", "max"], default: "high" } },
        pricing: {
          currency: "usd",
          input_cents_per_million: 6,
          output_cents_per_million: 196,
          cache_read_cents_per_million: 5,
          cache_read_microcents_per_million: 5_000_000,
        },
      },
    },
    {
      id: "Kimi-K3.1-Pro",
      object: "model",
      wafer: {
        context_length: 770_000,
        max_output_tokens: 131_072,
        capabilities: { reasoning_effort: { efforts: ["none", "high", "max"], default: "none" } },
        pricing: {
          currency: "usd",
          input_cents_per_million: 180,
          output_cents_per_million: 900,
          cache_read_cents_per_million: 18,
          cache_read_microcents_per_million: 18_000_000,
        },
      },
    },
    {
      id: "Kimi-K3.1-Pro-US",
      object: "model",
      wafer: {
        context_length: 770_000,
        max_output_tokens: 131_072,
        capabilities: { reasoning_effort: { efforts: ["none", "high", "max"], default: "none" } },
        pricing: {
          currency: "usd",
          input_cents_per_million: 180,
          output_cents_per_million: 810,
          cache_read_cents_per_million: 18,
          cache_read_microcents_per_million: 18_000_000,
        },
      },
    },
    {
      id: "DeepSeek-V4.1-Flash",
      object: "model",
      wafer: {
        context_length: 1_048_576,
        max_output_tokens: null,
        capabilities: {
          reasoning_effort: { efforts: ["none", "minimal", "xlow", "low", "high", "max"], default: "none" },
        },
        pricing: {
          currency: "usd",
          input_cents_per_million: 19,
          output_cents_per_million: 65,
          cache_read_cents_per_million: 1,
          cache_read_microcents_per_million: 1_200_000,
        },
      },
    },
  ],
};

type Pricing = WaferModel["wafer"]["pricing"];

// The DeepSeek-V4.1-Flash-1017 row: the whole-cent fields round 6.6 up to 7 and 0.65 up to 1.
function pricing(overrides: Partial<Pricing> = {}): Pricing {
  return {
    currency: "usd",
    input_cents_per_million: 7,
    input_microcents_per_million: 6_600_000,
    output_cents_per_million: 50,
    cache_read_cents_per_million: 1,
    cache_read_microcents_per_million: 650_000,
    ...overrides,
  };
}

function row(overrides: Partial<WaferModel["wafer"]> = {}, id = "GLM-5.3"): WaferModel {
  return { id, wafer: { context_length: 1_048_576, max_output_tokens: null, pricing: pricing(), ...overrides } };
}

async function inRoot(ids: string[], run: (modelsDir: string) => Promise<void>) {
  const root = await mkdtemp(path.join(tmpdir(), "models-dev-wafer-"));
  const modelsDir = path.join(root, "providers", "wafer.ai", "models");
  await mkdir(modelsDir, { recursive: true });
  try {
    await writeFile(path.join(root, "providers", "wafer.ai", "provider.toml"), PROVIDER_TOML);
    for (const id of ids) {
      const { text, toml } = FILES[id]!;
      await writeFile(path.join(modelsDir, `${id}.toml`), text);
      const base = toml.base_model as string;
      const lab = path.join(root, "models", `${base}.toml`);
      await mkdir(path.dirname(lab), { recursive: true });
      await writeFile(lab, LABS[base]!);
    }
    await run(modelsDir);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function waferAt(modelsDir: string, source: () => unknown): SyncProvider<any> {
  return {
    ...waferAi,
    modelsDir,
    async fetchModels() {
      return source();
    },
  };
}

const read = (modelsDir: string, id: string) => readFile(path.join(modelsDir, `${id}.toml`), "utf8");

test("wafer.ai is registered for scheduled and direct sync runs without creating files", () => {
  expect(providers["wafer.ai"]).toBe(waferAi);
  expect(groups.direct).toContain("wafer.ai");
  expect(syncProviderMatrix().include).toContainEqual({ provider: "wafer.ai", name: "Wafer" });
  expect(waferAi).toMatchObject({ skipCreates: true, trackMissingModels: true, deleteMissing: false });
  expect(waferAi.skippedNotice([])).toEqual([]);
  expect(waferAi.missingNotice([])).toEqual([]);
});

test("parses the public list and rejects empty, duplicate or malformed rows", () => {
  const models = parseWaferModels(API_LIST);
  expect(models.map((model) => model.id)).toEqual(API_LIST.data.map((model) => model.id));

  expect(() => parseWaferModels({ object: "list", data: [] })).toThrow("empty");
  expect(() => parseWaferModels({ object: "list", data: [row(), row()] })).toThrow("Duplicate");
  expect(() => parseWaferModels({ object: "list", data: [{ id: "GLM-5.3" }] })).toThrow();
  for (const bad of [
    { currency: "eur" },
    { input_cents_per_million: 6.6 },
    { output_cents_per_million: -1 },
    { cache_read_microcents_per_million: "650000" },
  ]) {
    expect(() => parseWaferModels({ object: "list", data: [row({ pricing: pricing(bad as any) })] })).toThrow();
  }
  // $0 for both input and output is not a list price. One of the two at $0 still parses.
  const zero = { input_cents_per_million: 0, input_microcents_per_million: 0, output_cents_per_million: 0 };
  expect(() => parseWaferModels({ object: "list", data: [row({ pricing: pricing(zero) })] })).toThrow("listed at $0");
  const paidOutput = pricing({ ...zero, output_cents_per_million: 50 });
  expect(parseWaferModels({ object: "list", data: [row({ pricing: paidOutput })] })).toHaveLength(1);
});

test("fetches the public list without a key and fails on an error status", async () => {
  const calls: unknown[][] = [];
  const ok = (async (...args: unknown[]) => {
    calls.push(args);
    return new Response(JSON.stringify(API_LIST));
  }) as unknown as typeof fetch;
  expect(await fetchWaferModels(ok)).toEqual(API_LIST);
  expect(calls).toEqual([["https://pass.wafer.ai/v1/models"]]);
  const down = (async () => new Response("", { status: 503, statusText: "Service Unavailable" })) as unknown as typeof fetch;
  await expect(fetchWaferModels(down)).rejects.toThrow("Wafer models request failed: 503 Service Unavailable");
});

test("uses the exact microcent rate where the list has one and whole cents otherwise", () => {
  const authored = { base_model: "deepseek/deepseek-v4.1-flash-1017", cost: { input: 99, output: 99, cache_read: 99 } };
  expect(buildWaferModel(row(), authored).cost).toEqual({ input: 0.066, output: 0.5, cache_read: 0.0065 });

  const exactOutput = pricing({ output_cents_per_million: 1, output_microcents_per_million: 950_000 });
  expect(buildWaferModel(row({ pricing: exactOutput }), authored).cost?.output).toBe(0.0095);

  const ergo = parseWaferModels(API_LIST).find((model) => model.id === "Ergo")!;
  expect(buildWaferModel(ergo, authored).cost).toEqual({ input: 1, output: 3, cache_read: 0.03 });
});

test("drops a cache price the list no longer quotes and keeps the other authored cost fields", () => {
  const authored = { base_model: "zhipuai/glm-5.3", cost: { input: 99, output: 99, cache_read: 99, reasoning: 5 } };
  const whole = { currency: "usd" as const, input_cents_per_million: 20, output_cents_per_million: 180 };
  expect(buildWaferModel(row({ pricing: whole }), authored).cost).toEqual({ input: 0.2, output: 1.8, reasoning: 5 });
  const free = { ...whole, cache_read_cents_per_million: 0, cache_read_microcents_per_million: 0 };
  expect(buildWaferModel(row({ pricing: free }), authored).cost).toEqual({ input: 0.2, output: 1.8, reasoning: 5 });
});

test("writes a context and an output cap that differ from the lab's and keeps matching ones inherited", () => {
  const listed = (id: string) => parseWaferModels(API_LIST).find((model) => model.id === id)!;

  const kimi = buildWaferModel(listed("Kimi-K3.1-Pro"), { base_model: "moonshotai/kimi-k3.1-pro" });
  expect(kimi.limit).toEqual({ context: 770_000, output: 131_072 });

  // A window that matches the lab's stays inherited; only the cap is written.
  const capped = row({ context_length: 262_144, max_output_tokens: 120_000 }, "Qwen3.8-27B");
  const qwen = buildWaferModel(capped, { base_model: "alibaba/qwen3.8-27b" });
  expect(qwen.limit).toEqual({ output: 120_000 });

  const unchanged = buildWaferModel(capped, { base_model: "alibaba/qwen3.8-27b", limit: { output: 120_000 } } as any);
  expect(unchanged.limit).toEqual({ output: 120_000 });
});

test("removes a limit the file overrides once the list states the lab model's own limit", () => {
  const limitOf = (lab: string) => rawLabModel(lab)!.limit as { context: number; output: number };

  // The list raised Kimi-K3.1-Pro from 770,000 to the lab's window: the override is redundant, so it leaves the file.
  const kimi = limitOf("moonshotai/kimi-k3.1-pro");
  const raised = row({ context_length: kimi.context, max_output_tokens: null }, "Kimi-K3.1-Pro");
  const overrides = { base_model: "moonshotai/kimi-k3.1-pro", limit: { context: 770_000, output: 131_072 } } as any;
  expect(buildWaferModel(raised, overrides).limit).toBeUndefined();

  // The same for an output cap, and a limit that still differs stays.
  const qwen = limitOf("alibaba/qwen3.8-27b");
  const atLab = row({ context_length: qwen.context, max_output_tokens: qwen.output }, "Qwen3.8-27B");
  const lower = { base_model: "alibaba/qwen3.8-27b", limit: { context: qwen.context - 1, output: qwen.output - 1 } } as any;
  expect(buildWaferModel(atLab, lower).limit).toBeUndefined();
  const below = row({ context_length: qwen.context - 2, max_output_tokens: qwen.output }, "Qwen3.8-27B");
  expect(buildWaferModel(below, lower).limit).toEqual({ context: qwen.context - 2 });
});

test("null or a cap at the context window is no separate output cap, so the lab's output limit applies", () => {
  const inherits = { base_model: "zhipuai/glm-5.3", limit: { context: 1_048_576 } } as any;
  for (const cap of [null, undefined, 1_048_576, 2_000_000]) {
    expect(buildWaferModel(row({ max_output_tokens: cap }), inherits).limit).toEqual({ context: 1_048_576 });
  }

  // A cap the list used to state is dropped from the file once the list states none.
  const capped = { base_model: "zhipuai/glm-5.3-flash", limit: { context: 1_048_576, output: 196_608 } } as any;
  for (const cap of [null, 1_048_576, 2_000_000]) {
    expect(buildWaferModel(row({ max_output_tokens: cap }), capped).limit).toEqual({ context: 1_048_576 });
  }
  const onlyCap = { base_model: "alibaba/qwen3.8-27b", limit: { output: 120_000 } } as any;
  const qwen = row({ context_length: 262_144, max_output_tokens: null }, "Qwen3.8-27B");
  expect(buildWaferModel(qwen, onlyCap).limit).toBeUndefined();

  // A row without the field says nothing about the cap, and a file with no lab model has no limit to fall back on.
  expect(buildWaferModel(row({ max_output_tokens: undefined }), capped).limit).toEqual(capped.limit);
  const standalone = { limit: { context: 1_048_576, output: 196_608 } } as any;
  expect(buildWaferModel(row({ max_output_tokens: null }), standalone).limit).toEqual(standalone.limit);
});

test("zero and negative limits count as missing", () => {
  const authored = { base_model: "zhipuai/glm-5.3", limit: { context: 200_000, output: 64_000 } } as any;
  for (const bad of [0, -1]) {
    const model = row({ context_length: bad, max_output_tokens: bad });
    expect(buildWaferModel(model, authored).limit).toEqual(authored.limit);
    expect(buildWaferModel(model, { base_model: "zhipuai/glm-5.3" }).limit).toBeUndefined();
  }
});

test("every fixture file is a fixed point of the captured list", async () => {
  const ids = Object.keys(FILES);
  await inRoot(ids, async (modelsDir) => {
    // The list's efforts differ from the reviewed controls of GLM-5.3, Qwen3.8-27B and DeepSeek-V4.1-Flash, and name
    // a level the schema has no value for. The sync leaves reasoning controls to the files.
    const catalog = { object: "list", data: API_LIST.data.filter((model) => ids.includes(model.id)) };
    const provider = waferAt(modelsDir, () => catalog);
    for (const result of [await syncProvider(provider), await syncProvider(provider)]) {
      expect(result).toMatchObject({ created: 0, updated: 0, deleted: 0, unchanged: ids.length, notices: [] });
    }
    for (const id of ids) expect(await read(modelsDir, id)).toBe(FILES[id]!.text);
  });
});

test("a price and limit update keeps hand-authored capabilities, modalities, API and headers", async () => {
  const id = "Kimi-K3.1-Pro";
  await inRoot([id], async (modelsDir) => {
    const changed = {
      object: "list",
      data: [
        row(
          {
            context_length: 524_288,
            max_output_tokens: 65_536,
            capabilities: { reasoning_effort: { efforts: ["none", "minimal", "xlow", "low"], default: "low" } },
            pricing: {
              currency: "usd",
              input_cents_per_million: 150,
              output_cents_per_million: 751,
              output_microcents_per_million: 750_500_000,
              cache_read_cents_per_million: 15,
              cache_read_microcents_per_million: 15_250_000,
            },
          },
          id,
        ),
      ],
    };
    const provider = waferAt(modelsDir, () => changed);
    expect(await syncProvider(provider)).toMatchObject({ created: 0, updated: 1, deleted: 0 });
    const text = await read(modelsDir, id);
    expect(text.startsWith("# Fixture header: the sync keeps it.\n")).toBe(true);
    const toml = Bun.TOML.parse(text) as Record<string, any>;
    expect(toml.cost.text.input).toEqual({ price: 1.5, cache: { read: 0.1525 } });
    expect(toml.cost.text.output).toEqual({ price: 7.505 });
    expect(toml.limit).toEqual({ context: 524_288, output: 65_536 });
    expect(toml.capabilities).toEqual(FILES[id]!.toml.capabilities);
    expect(toml.modalities).toEqual(FILES[id]!.toml.modalities);
    expect(toml.api).toEqual(FILES[id]!.toml.api);
    expect(toml.description).toBe(FILES[id]!.toml.description);
    expect(await syncProvider(provider)).toMatchObject({ updated: 0, unchanged: 1 });
  });
});

test("an output cap the list stops stating is removed from the file", async () => {
  const id = "Qwen3.8-27B";
  await inRoot([id], async (modelsDir) => {
    // The file as it stood while the list still gave Qwen3.8-27B a 120,000-token output cap.
    const capped = FILES[id]!.text.replace("[api.chat-completions]", "[limit]\noutput = 120_000\n\n[api.chat-completions]");
    await writeFile(path.join(modelsDir, `${id}.toml`), capped);
    const provider = waferAt(modelsDir, () => ({ object: "list", data: API_LIST.data.filter((model) => model.id === id) }));
    expect(await syncProvider(provider)).toMatchObject({ created: 0, updated: 1, deleted: 0 });
    const text = await read(modelsDir, id);
    expect((Bun.TOML.parse(text) as Record<string, any>).limit).toBeUndefined();
    expect(text).toBe(FILES[id]!.text);
    expect(await syncProvider(provider)).toMatchObject({ updated: 0, unchanged: 1 });
  });
});

test("new remote IDs are reported instead of creating a file", async () => {
  const ids = Object.keys(FILES);
  await inRoot(ids, async (modelsDir) => {
    const result = await syncProvider(waferAt(modelsDir, () => API_LIST));
    expect(result).toMatchObject({ created: 0, updated: 0, deleted: 0, unchanged: ids.length });
    expect(result.notices.join(" ")).toContain("`Ergo`, `Kimi-K3.1-Pro-US`");
    expect(await Bun.file(path.join(modelsDir, "Ergo.toml")).exists()).toBe(false);
    expect(await Bun.file(path.join(modelsDir, "Kimi-K3.1-Pro-US.toml")).exists()).toBe(false);
  });
});

test("a list cut short keeps the files it leaves out and reports them", async () => {
  const ids = Object.keys(FILES);
  await inRoot(ids, async (modelsDir) => {
    const cut = { object: "list", data: API_LIST.data.filter((model) => model.id === "GLM-5.3") };
    const result = await syncProvider(waferAt(modelsDir, () => cut));
    expect(result).toMatchObject({ created: 0, updated: 0, deleted: 0, unchanged: ids.length });
    expect(result.notices.join(" ")).toContain("`Kimi-K3.1-Pro.toml`");
    for (const id of ids) expect(await read(modelsDir, id)).toBe(FILES[id]!.text);
  });
});

test("an empty list, a duplicate or a $0 price fails before changing anything", async () => {
  await inRoot(["GLM-5.3"], async (modelsDir) => {
    await expect(syncProvider(waferAt(modelsDir, () => ({ object: "list", data: [] })))).rejects.toThrow("empty");
    await expect(syncProvider(waferAt(modelsDir, () => ({ object: "list", data: [row(), row()] })))).rejects.toThrow("Duplicate");
    const free = row({ pricing: pricing({ input_cents_per_million: 0, input_microcents_per_million: 0, output_cents_per_million: 0 }) });
    await expect(syncProvider(waferAt(modelsDir, () => ({ object: "list", data: [free] })))).rejects.toThrow("listed at $0");
    expect(await read(modelsDir, "GLM-5.3")).toBe(FILES["GLM-5.3"]!.text);
  });
});
